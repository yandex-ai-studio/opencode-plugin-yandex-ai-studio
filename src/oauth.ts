/**
 * The protocol of the OAuth sign-in of Yandex Cloud, the way `yc-codex` signs
 * in (`codex-rs/login/src` at 7e37dd47ff) and the way the manual check of
 * 22 December 2026 saw the servers answer.
 *
 * There is no life of the sign-in here: no listener, no browser, no storage
 * and no retries. This module only knows how to build the address of the
 * sign-in, to prove the key, to exchange the code, to refresh and to revoke.
 * What to do with it, and when, is decided by the source of the token that
 * uses this module.
 *
 * Nothing here may write a secret to the log: the refresh token, the code,
 * the verifier of PKCE, the `state` and the private key are never written.
 */
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign as signBytes, type JsonWebKey } from "node:crypto"
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import type { Logger } from "./log.js"
import { ApiHttpError, request } from "./models.js"

/** The client the plugin signs in as, the same as `yc-codex`. */
export const OAUTH_CLIENT_ID = "yc.oauth.ai-agents"
/** The rights the plugin asks for; `offline_access` is what makes a refresh token be issued. */
export const OAUTH_SCOPE = "openid profile email offline_access"
/** The sign-in server. */
export const DEFAULT_OAUTH_ISSUER = "https://auth.yandex.cloud"
/** The API of IAM, with the version in the address. */
export const DEFAULT_IAM_BASE_URL = "https://iam.api.cloud.yandex.net/iam/v1"
/**
 * The port of the listener of the plugin. The real sign-in server has this
 * one address of return registered for the client and refuses any other.
 */
export const DEFAULT_CALLBACK_PORT = 1455
/** The port that asks the system for any free port: for tests and the demonstration copy. */
export const ANY_CALLBACK_PORT = 0
/** The path of the address of return. */
export const CALLBACK_PATH = "/auth/callback"
/** How long one request to the servers of the sign-in may take. */
const REQUEST_TIMEOUT_MS = 30_000

export interface OAuthEndpoints {
  /** The sign-in server (`oauth/authorize` and `oauth/token` live under it). */
  readonly issuer: string
  /** The API of IAM (`refreshTokens:revoke` and `tokens:revoke` live under it). */
  readonly iamBaseURL: string
  /** The port of the listener on 127.0.0.1; `ANY_CALLBACK_PORT` asks for any free one. */
  readonly callbackPort: number
}

/**
 * The endpoints from the values of the options. Without them the real
 * servers and the usual port are taken. A value that cannot be used makes an
 * error that names the field.
 */
export function resolveOAuthEndpoints(options: { issuer?: unknown; iamBaseURL?: unknown; callbackPort?: unknown }): OAuthEndpoints {
  const issuer = options.issuer === undefined ? DEFAULT_OAUTH_ISSUER : httpAddress("issuer", options.issuer)
  const iamBaseURL = options.iamBaseURL === undefined ? DEFAULT_IAM_BASE_URL : httpAddress("iamBaseURL", options.iamBaseURL)
  const port = options.callbackPort === undefined ? DEFAULT_CALLBACK_PORT : options.callbackPort
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Yandex AI Studio: the option for the port of the OAuth sign-in must be a whole number from 0 to 65535; got ${JSON.stringify(port)}.`)
  }
  return { issuer, iamBaseURL, callbackPort: port }
}

function httpAddress(name: string, value: unknown): string {
  let url: URL
  try {
    if (typeof value !== "string" || value.trim() === "") throw new Error("not a string")
    url = new URL(value)
  } catch {
    throw new Error(`Yandex AI Studio: the option ${name} of the OAuth sign-in must be an address; got ${JSON.stringify(value)}.`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Yandex AI Studio: the option ${name} of the OAuth sign-in must start with http:// or https://; got ${JSON.stringify(value)}.`)
  }
  return url.href.replace(/\/+$/, "")
}

/** The address of return for a port: the browser is sent back here after the sign-in. */
export function callbackUri(port: number): string {
  return `http://localhost:${port}${CALLBACK_PATH}`
}

/** The pair of PKCE (RFC 7636): the verifier stays in the plugin, the challenge goes to the server. */
export interface Pkce {
  readonly verifier: string
  readonly challenge: string
}

export function createPkce(): Pkce {
  const verifier = b64url(randomBytes(32))
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) }
}

/**
 * The answer of the browser on the address of return. `error` is the name
 * the server refused with (`access_denied` when the user cancelled).
 */
export type CallbackAnswer = { readonly code: string } | { readonly error: string; readonly description?: string }

/** The browser came back, but not with the answer the plugin waits for. */
export class OAuthCallbackError extends Error {
  constructor(
    /** `state` when the answer is not to this sign-in, otherwise `no code`. */
    readonly reason: "state" | "no code",
  ) {
    super(
      reason === "state"
        ? "Yandex AI Studio: the browser came back from the sign-in with an answer to another sign-in. Start the sign-in again (the /yc-auth command)."
        : "Yandex AI Studio: the browser came back from the sign-in without the code. Start the sign-in again (the /yc-auth command).",
    )
    this.name = "OAuthCallbackError"
  }
}

/** Reads the parameters of the address of return; the `state` must be the one this sign-in started with. */
export function readCallback(params: URLSearchParams, state: string): CallbackAnswer {
  const returned = params.get("state")
  if (returned !== state) throw new OAuthCallbackError("state")
  const error = params.get("error")
  if (error !== null) return { error, ...(params.get("error_description") === null ? {} : { description: params.get("error_description")! }) }
  const code = params.get("code")
  if (code === null || code === "") throw new OAuthCallbackError("no code")
  return { code }
}

// ---- the key of DPoP ----

interface EcPrivateJwk extends JsonWebKey {
  readonly crv: "P-256"
  readonly kty: "EC"
  readonly x: string
  readonly y: string
  readonly d: string
}

const b64url = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url")
/** A coordinate as 32 bytes, with leading zeros kept, as the key and its thumbprint need. */
const coordinate = (value: string): string => {
  const bytes = Buffer.from(value, "base64url")
  return b64url(Buffer.concat([Buffer.alloc(32 - bytes.length), bytes]))
}
const isPrivateJwk = (value: unknown): value is EcPrivateJwk => {
  if (typeof value !== "object" || value === null) return false
  const jwk = value as Record<string, unknown>
  return (
    jwk.kty === "EC" &&
    jwk.crv === "P-256" &&
    typeof jwk.x === "string" &&
    typeof jwk.y === "string" &&
    typeof jwk.d === "string"
  )
}

/** The file of the key cannot be read, or what it holds is not a key. */
export class DpopKeyError extends Error {
  /** The path of the file. */
  readonly file: string
  /** What happened, without the advice to the user. */
  readonly detail: string
  constructor(file: string, detail: string) {
    super(`Yandex AI Studio: the key of the OAuth sign-in cannot be used (${detail}): ${file}. Delete the file and sign in again (the /yc-auth command).`)
    this.name = "DpopKeyError"
    this.file = file
    this.detail = detail
  }
}

/**
 * The key of DPoP (RFC 9449): one pair for the plugin, kept in a file, that
 * signs every request for a token. The sign-in is bound to the same key: a
 * token asked with another key is refused.
 *
 * The private key is private: the object has no field that holds it, so that
 * writing the object to the log shows nothing.
 */
export class DpopKey {
  /** `dpop_jkt`: SHA-512 of the public JWK, the way `yc-codex` computes it. */
  readonly thumbprint: string
  readonly #secret: EcPrivateJwk

  constructor(jwk: unknown) {
    if (!isPrivateJwk(jwk)) throw new DpopKeyError("memory", "what was given is not a private key of the curve P-256")
    try {
      const normalized: EcPrivateJwk = { crv: "P-256", kty: "EC", x: coordinate(jwk.x), y: coordinate(jwk.y), d: jwk.d }
      createPrivateKey({ key: normalized, format: "jwk" })
      this.#secret = normalized
    } catch {
      throw new DpopKeyError("memory", "what was given is not a private key of the curve P-256")
    }
    this.thumbprint = b64url(createHash("sha512").update(publicJwk(this.#secret)).digest())
  }

  /** A new key, not saved anywhere. */
  static generate(): DpopKey {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
    return new DpopKey(privateKey.export({ format: "jwk" }))
  }

  /** The `DPoP` header for a request: `htu` is the full address, `htm` the method. */
  proof(htu: string, htm = "POST"): string {
    const header = b64url(`{"alg":"ES256","jwk":${publicJwk(this.#secret)},"typ":"dpop+jwt"}`)
    const payload = b64url(
      `{"htm":${JSON.stringify(htm)},"htu":${JSON.stringify(htu)},"iat":${Math.floor(Date.now() / 1000)},"jti":${JSON.stringify(b64url(randomBytes(16)))}}`,
    )
    const input = `${header}.${payload}`
    const signature = signBytes("sha256", Buffer.from(input), {
      key: createPrivateKey({ key: this.#secret, format: "jwk" }),
      dsaEncoding: "ieee-p1363",
    })
    return `${input}.${b64url(signature)}`
  }

  /** The key as its file keeps it. */
  toJson(): string {
    return JSON.stringify(this.#secret)
  }
}

/** The public JWK with its names in lexicographic order, as the thumbprint needs. */
function publicJwk(jwk: EcPrivateJwk): string {
  return `{"crv":"P-256","kty":"EC","x":${JSON.stringify(jwk.x)},"y":${JSON.stringify(jwk.y)}}`
}

/**
 * The key of its file: undefined when there is no file, an error when the
 * file cannot be read as a key. Nothing is made and nothing is written.
 */
export async function loadDpopKey(file: string): Promise<DpopKey | undefined> {
  return readKey(file)
}

/**
 * Loads the key from its file, or makes one and saves it there (readable by
 * the owner only). An existing file is never replaced: a file that is not a
 * key is an error, so that nothing of the user is overwritten.
 */
export async function loadOrCreateDpopKey(file: string): Promise<{ key: DpopKey; created: boolean }> {
  const existing = await readKey(file)
  if (existing !== undefined) return { key: existing, created: false }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const made = DpopKey.generate()
  try {
    await writeFile(file, `${made.toJson()}\n`, { mode: 0o600, flag: "wx" })
  } catch (err) {
    // Another instance of the plugin made the key at the same moment: its key is taken.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new DpopKeyError(file, (err as Error).message)
  }
  const stored = await readKey(file)
  if (stored === undefined) throw new DpopKeyError(file, "the file vanished right after it was written")
  return { key: stored, created: true }
}

async function readKey(file: string): Promise<DpopKey | undefined> {
  const info = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined
    throw new DpopKeyError(file, err.message)
  })
  if (info === undefined) return undefined
  // Not through a symbolic link: it could point the plugin at a file of someone else.
  if (info.isSymbolicLink()) throw new DpopKeyError(file, "the file is a symbolic link")
  try {
    const text = (await readFile(file, "utf8")).trim()
    if (text === "") throw new Error("the file is empty")
    return new DpopKey(JSON.parse(text))
  } catch (err) {
    throw new DpopKeyError(file, err instanceof DpopKeyError ? err.detail : (err as Error).message)
  }
}

// ---- the servers ----

/** A server of the sign-in refused, or answered with what cannot be used. */
export class OAuthError extends ApiHttpError {
  constructor(
    message: string,
    status: number,
    /** The name the server refused with (`invalid_grant`, `invalid_token`, …); absent when the server named nothing. */
    readonly code: string | undefined,
  ) {
    super(message, status)
    this.name = "OAuthError"
  }
}

/** The tokens the server gives; a refresh token comes only when the account gets one. */
export interface OAuthTokens {
  readonly accessToken: string
  readonly refreshToken?: string
  /** The lifetime of the access token in seconds. */
  readonly expiresIn: number
}

export interface OAuthClientOptions {
  readonly endpoints: OAuthEndpoints
  readonly key: DpopKey
  /** The log of the plugin; secrets never reach it. Rejections of a server are warnings. */
  readonly log?: Pick<Logger, "debug" | "warn">
  readonly timeoutMs?: number
}

export interface OAuthClient {
  /** The address the browser opens to sign in. The verifier and the state are made by the caller (`createPkce`). */
  authorizeUrl(input: { redirectUri: string; challenge: string; state: string }): string
  /** Exchanges the code of the sign-in for the tokens; the verifier is the one the challenge was made from. */
  exchangeCode(input: { code: string; redirectUri: string; verifier: string }): Promise<OAuthTokens>
  /** Asks for new access tokens with the refresh token. */
  refresh(refreshToken: string): Promise<OAuthTokens>
  /** Revokes the refresh token through the API of IAM; the access token is what authorizes the request. */
  revokeRefreshToken(accessToken: string, refreshToken: string): Promise<void>
  /** Revokes the access token through the API of IAM, with itself. */
  revokeAccessToken(accessToken: string): Promise<void>
}

export function createOAuthClient(options: OAuthClientOptions): OAuthClient {
  const { issuer, iamBaseURL } = options.endpoints
  const key = options.key
  const log = options.log
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const tokenURL = new URL("oauth/token", `${issuer}/`).href

  /** The refusal of a server: the status and the name, never the body (it may hold a token). */
  async function refusal(res: Response, endpoint: string): Promise<OAuthError> {
    const body = (await res.json().catch(() => undefined)) as { error?: unknown } | undefined
    const code = typeof body?.error === "string" ? body.error : undefined
    return new OAuthError(`Yandex AI Studio: ${endpoint} answered ${res.status}${code === undefined ? "" : ` (${code})`}.`, res.status, code)
  }

  /** One request for tokens: a form, with the proof of the key and without `Authorization` (the server fails with 500 when both are sent). */
  async function tokens(grant: "authorization_code" | "refresh_token", form: Record<string, string>): Promise<OAuthTokens> {
    const res = await request(
      log,
      tokenURL,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", dpop: key.proof(tokenURL) },
        body: new URLSearchParams(form).toString(),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      },
      "oauth",
    )
    if (!res.ok) throw await refusal(res, tokenURL)
    const body = (await res.json().catch(() => undefined)) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown } | undefined
    const accessToken = body?.access_token
    const expiresIn = body?.expires_in
    if (typeof accessToken !== "string" || accessToken === "" || typeof expiresIn !== "number") {
      throw new OAuthError(`Yandex AI Studio: ${tokenURL} answered ${res.status} without an access token.`, res.status, undefined)
    }
    const refreshToken = typeof body?.refresh_token === "string" && body.refresh_token !== "" ? body.refresh_token : undefined
    log?.debug("oauth tokens received", { grant, expiresIn, hasRefreshToken: refreshToken !== undefined })
    return refreshToken === undefined ? { accessToken, expiresIn } : { accessToken, refreshToken, expiresIn }
  }

  /** One request to the API of IAM: JSON, authorized by the access token. */
  async function iam(name: string, body: Record<string, string>, accessToken: string): Promise<void> {
    const endpoint = `${iamBaseURL}/${name}`
    const res = await request(
      log,
      endpoint,
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      },
      "oauth",
    )
    if (!res.ok) throw await refusal(res, endpoint)
  }

  return {
    authorizeUrl({ redirectUri, challenge, state }) {
      // The way `yc-codex` asks: the key is named by its thumbprint, so that the sign-in is bound to it.
      const url = new URL("oauth/authorize", `${issuer}/`)
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: OAUTH_CLIENT_ID,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        scope: OAUTH_SCOPE,
        prompt: "select_account",
        access_type: "offline",
        dpop_jkt: key.thumbprint,
      }).toString()
      // The address alone: its parameters hold the state and the challenge.
      log?.debug("oauth authorize url built", { endpoint: `${url.origin}${url.pathname}` })
      return url.href
    },
    exchangeCode({ code, redirectUri, verifier }) {
      return tokens("authorization_code", { grant_type: "authorization_code", client_id: OAUTH_CLIENT_ID, code, redirect_uri: redirectUri, code_verifier: verifier })
    },
    refresh(refreshToken) {
      return tokens("refresh_token", { grant_type: "refresh_token", client_id: OAUTH_CLIENT_ID, refresh_token: refreshToken })
    },
    revokeRefreshToken(accessToken, refreshToken) {
      // The token itself is in the body: without it the API revokes every refresh token of the user.
      return iam("refreshTokens:revoke", { refreshToken }, accessToken)
    },
    revokeAccessToken(accessToken) {
      return iam("tokens:revoke", { iamToken: accessToken }, accessToken)
    },
  }
}
