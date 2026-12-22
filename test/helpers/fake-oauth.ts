/**
 * A fake of the two Yandex Cloud servers that the OAuth sign-in of the plugin
 * talks to. Both live on one address on 127.0.0.1:
 *
 * - the sign-in server (the real one is `auth.yandex.cloud`): `oauth/authorize`,
 *   `oauth/token`, `oauth/revoke`;
 * - the IAM API (the real one is `iam.api.cloud.yandex.net`), under `/iam/v1`:
 *   `refreshTokens:revoke` and `tokens:revoke`.
 *
 * The answers are those of the real servers as the manual check of
 * 22 December 2026 saw them. Where the real answer was never seen, the fake
 * answers the way RFC 6749 and RFC 9449 describe it, and the place says
 * "not seen live".
 *
 * Nothing here opens a browser. The address of the sign-in is answered:
 * - at once with a redirect to the plugin (`login: "auto"`, the default), for tests;
 * - with a page to choose an account (`login: "page"`), for the demonstration
 *   copy, where the browser of the person opens this address.
 *
 * Any name signs in as one of two accounts:
 * - `with-refresh@example.com`: the server issues a refresh token;
 * - `without-refresh@example.com`: no refresh token, so the sign-in is
 *   repeated every time the access token ends.
 *
 * The tokens of the fake have the shape of the real ones (`t1.…`, `rt1.…`)
 * and nothing else: they are random and open nothing.
 */
import { createHash, createPublicKey, randomBytes, randomUUID, verify as verifyBytes } from "node:crypto"

/** The client the plugin signs in as, the same as `yc-codex`. */
export const CLIENT_ID = "yc.oauth.ai-agents"
/** The address of return registered for the client. The real server accepts this one only. */
export const CALLBACK_URI = "http://localhost:1455/auth/callback"
/** The rights the plugin asks for. */
export const SCOPE = "openid profile email offline_access"

interface Account {
  readonly name: string
  readonly sub: string
  /** Whether the organization of the account issues refresh tokens. */
  readonly refresh: boolean
}

export const ACCOUNTS: Record<string, Account> = {
  "with-refresh@example.com": { name: "Robin Fresh", sub: "aje1withrefresh00000000", refresh: true },
  "without-refresh@example.com": { name: "Noor Refresh", sub: "aje0withoutrefresh000000", refresh: false },
}
export const DEFAULT_ACCOUNT = "with-refresh@example.com"

/** A request the fake received. The names of the headers are lower-case. */
export interface OAuthRequest {
  /** Milliseconds since the fake started. */
  readonly at: number
  readonly method: string
  readonly path: string
  /** The parameters of the address. */
  readonly query: Record<string, string>
  readonly headers: Record<string, string>
  /** The form or the JSON of the request. */
  readonly body: Record<string, unknown> | undefined
}

export interface FakeOAuthOptions {
  /** How the browser signs in: by itself (`auto`, the default) or on a page (`page`). */
  readonly login?: "auto" | "page"
  /** The account of `login: "auto"`. */
  readonly account?: string
  /**
   * Addresses of return registered for the client besides `CALLBACK_URI`; tests
   * add the address of their listener. A `*` in the place of the port stands
   * for any port, for a listener that asks the system for a free one.
   */
  readonly redirectUris?: readonly string[]
  /** The lifetime of an access token in seconds; the real server answers 43199. */
  readonly expiresIn?: number
  /** How long a revocation takes to reach the services. The SLA of the real one is 15 seconds; the check saw it at once. */
  readonly revokeDelayMs?: number
  /** Answers replacing the usual ones, by path; they are checked first. A function that gives nothing leaves the usual answer. */
  readonly answers?: Record<string, (request: OAuthRequest) => Response | undefined>
}

export interface FakeOAuth {
  /** The address to use as the sign-in server: the address of the sign-in is `${issuer}/oauth/authorize`, the tokens come from `${issuer}/oauth/token`. */
  readonly issuer: string
  /** The address to use as the IAM API. */
  readonly iamBaseURL: string
  readonly requests: readonly OAuthRequest[]
  /** True while the services accept this access token. */
  accepts(token: string | null | undefined): boolean
  /** The account an access or a refresh token of the fake was issued to. */
  accountOf(token: string): string | undefined
  /**
   * Signs in the way the browser does: opens the address of the sign-in,
   * chooses the account (on the page) and gives the address the browser is
   * redirected to, with the code and the state.
   */
  signIn(address: string | URL, account?: string): Promise<URL>
  /** Cancels the sign-in the way the browser can; gives the address the browser is redirected to. */
  deny(address: string | URL): Promise<URL>
  close(): void
}

interface Session {
  readonly redirectUri: string
  readonly state: string
  readonly codeChallenge: string
  /** The thumbprint of the key of DPoP the sign-in is bound to. */
  readonly jkt: string
  readonly expiresAt: number
  account?: string
}

interface Code {
  readonly session: Session
  used: boolean
  readonly expiresAt: number
}

interface AccessToken {
  readonly account: Account
  /** The end of the token, in seconds since the epoch. */
  readonly exp: number
  /** The moment the services stop accepting the token; absent while they accept it. */
  revokedAt?: number
}

interface RefreshToken {
  readonly id: string
  readonly account: Account
  readonly jkt: string
  /** The moment the server stops accepting the token; absent while it is accepted. */
  revokedAt?: number
}

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url")
const challengeOf = (verifier: string): string => b64url(createHash("sha256").update(verifier).digest())
const isThumbprint = (value: string): boolean => /^[A-Za-z0-9_-]{86}$/.test(value)
/** The refusal of the sign-in server: 400 and the name of the error in JSON. */
const refusal = (name: string, extra: Record<string, unknown> = {}): Response =>
  new Response(JSON.stringify({ error: name, ...extra }), { status: 400, headers: { "content-type": "application/json" } })
/** The answer of the real server when its own part fails; seen live. */
const problem = (path: string, status: number, title: string): Response =>
  Response.json({ title, status, instance: path, "request-id": randomUUID() }, { status })
/** The answer of the IAM API to a request without a token it accepts; not seen live. */
const UNAUTHENTICATED = (): Response =>
  Response.json({ code: 16, message: "The token is missing or is not accepted.", status: "UNAUTHENTICATED" }, { status: 401 })
/** The answer of the IAM API to a token it does not know; not seen live. */
const INVALID_ARGUMENT = (message: string): Response =>
  Response.json({ code: 3, message, status: "INVALID_ARGUMENT" }, { status: 400 })

/** The thumbprint of the key of DPoP: SHA-512 of the public JWK, the way `yc-codex` computes it. */
function thumbprint(jwk: Record<string, string>): string {
  const { crv, kty, x, y } = jwk
  return b64url(createHash("sha512").update(JSON.stringify({ crv, kty, x, y })).digest())
}

/**
 * Checks the proof of DPoP the way RFC 9449 describes it and gives the
 * thumbprint of its key. Which of these checks the real server makes was not
 * seen live; without the header at all it answers 401 (seen live).
 */
function checkProof(proof: string | undefined, tokenURL: string, seen: Set<string>): string | { jkt: string } {
  if (proof === undefined) return "missing"
  const parts = proof.split(".")
  if (parts.length !== 3) return "malformed"
  const [header, payload, signature] = parts as [string, string, string]
  let h: Record<string, unknown>
  let p: Record<string, unknown>
  try {
    h = JSON.parse(Buffer.from(header, "base64url").toString("utf8"))
    p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
  } catch {
    return "malformed"
  }
  if (h.typ !== "dpop+jwt" || h.alg !== "ES256") return "wrong header"
  const jwk = h.jwk
  if (typeof jwk !== "object" || jwk === null) return "no key"
  const key = jwk as Record<string, unknown>
  if (key.kty !== "EC" || key.crv !== "P-256" || typeof key.x !== "string" || typeof key.y !== "string") return "no key"
  let valid = false
  try {
    valid = verifyBytes(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      { key: createPublicKey({ key, format: "jwk" }), dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    )
  } catch {
    return "signature"
  }
  if (!valid) return "signature"
  if (p.htm !== "POST" || p.htu !== tokenURL) return "wrong request"
  if (typeof p.iat !== "number" || Math.abs(Date.now() / 1000 - p.iat) > 300) return "issued far from now"
  if (typeof p.jti !== "string" || seen.has(p.jti)) return "replayed"
  seen.add(p.jti)
  return { jkt: thumbprint(key as Record<string, string>) }
}

/** The page of the fake sign-in server, where the real one asks for the account. */
function signInPage(session: string): Response {
  const form = (account: string, text: string): string =>
    `<form method="post" action="/oauth/sign-in"><input type="hidden" name="session" value="${session}">` +
    `<button name="account" value="${account}">${text}</button></form>`
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Yandex Cloud: the fake sign-in server</title></head>` +
    `<body style="font-family: sans-serif; margin: 3em auto; max-width: 36em; line-height: 1.5"><h2>Yandex Cloud</h2>` +
    `<p>This is the fake sign-in server of the tests of the OpenCode plugin. Choose the account to sign in as:</p>` +
    `<ul style="list-style: none; padding: 0">` +
    Object.entries(ACCOUNTS)
      .map(
        ([email, account]) =>
          `<li style="margin: 1em 0">${form(email, `Sign in as ${email}`)}<br><small>${account.name}. ` +
          (account.refresh ? "A refresh token is issued: one sign-in is enough." : "No refresh token: the sign-in is repeated every 12 hours.") +
          `</small></li>`,
      )
      .join("") +
    `</ul>${form("", "Cancel")}</body></html>`
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
}

/** Whether the address of return is registered; an asterisk in the place of the port covers any port on `localhost`. */
function registered(redirectUris: ReadonlySet<string>, redirectUri: string): boolean {
  if (redirectUris.has(redirectUri)) return true
  const anyPort = /^(https?:\/\/localhost):\d+(\/.*)$/.exec(redirectUri)
  return anyPort !== null && redirectUris.has(`${anyPort[1]}:*${anyPort[2]}`)
}

export function startFakeOAuth(options: FakeOAuthOptions = {}): FakeOAuth {
  const redirectUris = new Set([CALLBACK_URI, ...(options.redirectUris ?? [])])
  const expiresIn = options.expiresIn ?? 43_199
  const revokeDelayMs = options.revokeDelayMs ?? 0
  const login = options.login ?? "auto"
  const requests: OAuthRequest[] = []
  const started = performance.now()
  const sessions = new Map<string, Session>()
  const codes = new Map<string, Code>()
  const access = new Map<string, AccessToken>()
  const refresh = new Map<string, RefreshToken>()
  const seenProofs = new Set<string>()
  /** The lifetime of a pending sign-in and of a code; not seen live. */
  const TEN_MINUTES = 10 * 60_000
  /** The id of an operation of the IAM API: the form of the answer seen live. */
  const operationId = (): string => `ajen${randomBytes(9).toString("hex")}`
  const emailOf = (account: Account): string => Object.entries(ACCOUNTS).find(([, value]) => value === account)![0]

  let origin = ""
  let tokenURL = ""

  /** The address of return with the answer; `state` goes back the way it came. */
  function back(redirectUri: string, state: string | undefined, params: Record<string, string>): Response {
    const target = new URL(redirectUri)
    for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value)
    if (state !== undefined) target.searchParams.set("state", state)
    return new Response(null, { status: 302, headers: { location: target.href } })
  }

  function accepts(token: string | null | undefined): boolean {
    if (!token) return false
    const record = access.get(token)
    const now = Date.now()
    return record !== undefined && record.exp * 1000 > now && (record.revokedAt === undefined || record.revokedAt > now)
  }

  function accountOf(token: string): string | undefined {
    const account = access.get(token)?.account ?? refresh.get(token)?.account
    return account === undefined ? undefined : emailOf(account)
  }

  // ---- oauth/authorize: the address the browser opens ----

  function authorize(record: OAuthRequest): Response {
    const query = record.query
    const redirectUri = query.redirect_uri
    if (redirectUri === undefined || !/^https?:\/\/\S+$/.test(redirectUri)) {
      return refusal("invalid_request", { error_description: "The address of return is missing." })
    }
    // Seen live: another port of the address of return is refused with this text.
    if (!registered(redirectUris, redirectUri)) {
      return back(redirectUri, query.state, {
        error: "invalid_request",
        error_description: `Invalid redirect: ${redirectUri} does not match one of the registered values.`,
      })
    }
    // The rest is refused the way RFC 6749 asks; not seen live. The name of the
    // error for a damaged thumbprint was seen on 11 December.
    const checks: [boolean, string, string][] = [
      [query.response_type !== "code", "invalid_request", "response_type must be code"],
      [query.client_id !== CLIENT_ID, "invalid_request", "unknown client"],
      [query.code_challenge_method !== "S256", "invalid_request", "code_challenge_method must be S256"],
      [!query.code_challenge, "invalid_request", "code_challenge is missing"],
      [!query.state, "invalid_request", "state is missing"],
      [!isThumbprint(query.dpop_jkt ?? ""), "invalid_dpop_proof", "dpop_jkt is not the thumbprint of a key"],
    ]
    const refused = checks.find(([failed]) => failed)
    if (refused) return back(redirectUri, query.state, { error: refused[1], error_description: refused[2] })
    const key = randomUUID()
    sessions.set(key, { redirectUri, state: query.state!, codeChallenge: query.code_challenge!, jkt: query.dpop_jkt!, expiresAt: Date.now() + TEN_MINUTES })
    return login === "auto" ? grant(key, options.account ?? DEFAULT_ACCOUNT) : signInPage(key)
  }

  /** The sign-in of the account is done: the browser goes back to the plugin with a code. */
  function grant(key: string, email: string): Response {
    const session = sessions.get(key)
    sessions.delete(key)
    if (session === undefined || session.expiresAt < Date.now()) {
      return new Response("The sign-in has timed out. Start it again.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } })
    }
    session.account = email
    const code = b64url(randomBytes(32))
    codes.set(code, { session, used: false, expiresAt: Date.now() + TEN_MINUTES })
    return back(session.redirectUri, session.state, { code })
  }

  /** The choice made on the page of the fake: its forms post here. */
  function choose(record: OAuthRequest): Response {
    const key = typeof record.body?.session === "string" ? record.body.session : ""
    const account = typeof record.body?.account === "string" ? record.body.account : ""
    const session = sessions.get(key)
    if (session === undefined) return new Response("The sign-in is not known. Start it again.", { status: 400 })
    // An empty account is the sign-in cancelled; it ends like a completed one.
    if (account === "") {
      sessions.delete(key)
      return back(session.redirectUri, session.state, { error: "access_denied", error_description: "The sign-in was cancelled." })
    }
    if (account in ACCOUNTS) return grant(key, account)
    return new Response("This account is not known to the fake.", { status: 400 })
  }

  // ---- oauth/token ----

  function newRefresh(account: Account, jkt: string): { token: string; record: RefreshToken } {
    const token = `rt1.${b64url(randomBytes(352))}`
    const record: RefreshToken = { id: randomUUID(), account, jkt }
    refresh.set(token, record)
    return { token, record }
  }

  /** Issues the tokens of an account; a refresh token comes when the account gets one, or else the one given is returned as it is (seen live). */
  function issued(account: Account, jkt: string, existing?: { token: string; record: RefreshToken }): Response {
    const now = Math.floor(Date.now() / 1000)
    const accessToken = `t1.${b64url(Buffer.from(JSON.stringify({ sub: account.sub, exp: now + expiresIn })))}.${b64url(randomBytes(64))}`
    access.set(accessToken, { account, exp: now + expiresIn })
    // The id token carries the data of the account and nothing about the cloud (seen live).
    const idToken = `eyJhbGciOiJSUzI1NiJ9.${b64url(
      Buffer.from(
        JSON.stringify({
          iss: origin,
          sub: account.sub,
          name: account.name,
          email: emailOf(account),
          aud: CLIENT_ID,
          azp: CLIENT_ID,
          iat: now,
          auth_time: now,
          exp: now + 43_200,
          jti: randomUUID(),
        }),
      ),
    )}.${b64url(randomBytes(32))}`
    const issuedRefresh = existing ?? (account.refresh ? newRefresh(account, jkt) : undefined)
    return Response.json({
      access_token: accessToken,
      ...(issuedRefresh === undefined ? {} : { refresh_token: issuedRefresh.token }),
      scope: SCOPE,
      id_token: idToken,
      token_type: "Bearer",
      expires_in: expiresIn,
    })
  }

  /** The exchange of the code of the sign-in. A wrong request is refused with `invalid_grant` (RFC 6749); not seen live. */
  function exchange(form: Record<string, unknown>, jkt: string): Response {
    const code = typeof form.code === "string" ? codes.get(form.code) : undefined
    const valid =
      code !== undefined &&
      !code.used &&
      code.expiresAt > Date.now() &&
      form.client_id === CLIENT_ID &&
      form.redirect_uri === code.session.redirectUri &&
      typeof form.code_verifier === "string" &&
      challengeOf(form.code_verifier) === code.session.codeChallenge &&
      jkt === code.session.jkt
    if (code === undefined || !valid) return refusal("invalid_grant")
    code.used = true
    return issued(ACCOUNTS[code.session.account!]!, jkt)
  }

  /** The refresh. Seen live after a revocation: the answer is 400 `invalid_token`, and a working refresh gives the same refresh token back. */
  function refreshed(form: Record<string, unknown>, jkt: string): Response {
    const token = typeof form.refresh_token === "string" ? form.refresh_token : undefined
    const record = token === undefined ? undefined : refresh.get(token)
    // That the key of DPoP must be the one of the sign-in comes from RFC 9449; not seen live.
    if (record === undefined || token === undefined || record.revokedAt !== undefined || record.jkt !== jkt) return refusal("invalid_token")
    return issued(record.account, jkt, { token, record })
  }

  function token(record: OAuthRequest): Response {
    // Seen live: with the header `Authorization` the server fails with 500; without the header `DPoP` it answers 401.
    if (record.headers.authorization !== undefined) return problem("/oauth/token", 500, "Internal Server Error")
    const proof = checkProof(record.headers.dpop, tokenURL, seenProofs)
    if (proof === "missing") return problem("/oauth/token", 401, "Unauthorized")
    if (typeof proof === "string") return refusal("invalid_dpop_proof")
    const form = record.body ?? {}
    if (form.grant_type === "authorization_code") return exchange(form, proof.jkt)
    if (form.grant_type === "refresh_token") return refreshed(form, proof.jkt)
    // The name is among those `yc-codex` knows; not seen live.
    return refusal("unsupported_grant_type")
  }

  /** Seen live: this address does not work for the client, whatever the body is. */
  function revoke(record: OAuthRequest): Response {
    if (record.headers.authorization === undefined) return problem("/oauth/revoke", 401, "Unauthorized")
    if (record.body?.client_id !== undefined && !(record.headers["content-type"] ?? "").startsWith("application/json")) {
      return problem("/oauth/revoke", 500, "Internal Server Error")
    }
    return refusal("invalid_request")
  }

  // ---- the IAM API ----

  /** The access token of `Authorization: Bearer …`, when the services accept it. */
  function authenticated(record: OAuthRequest): AccessToken | undefined {
    const header = record.headers.authorization
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined
    return token !== undefined && accepts(token) ? access.get(token) : undefined
  }
  /** The moment the revocation reaches the services. */
  const revokeAt = (target: { revokedAt?: number }): void => {
    target.revokedAt = Date.now() + revokeDelayMs
  }

  /** The revocation of a refresh token: the IAM API answers with an operation it finishes later (the form seen live). */
  function revokeRefresh(record: OAuthRequest): Response {
    const auth = authenticated(record)
    if (auth === undefined) return UNAUTHENTICATED()
    const body = record.body ?? {}
    let ids: string[]
    if (typeof body.refreshToken === "string") {
      const found = refresh.get(body.refreshToken)
      if (found === undefined) return INVALID_ARGUMENT("The refresh token is not known.")
      ids = [found.id]
      revokeAt(found)
    } else if (Object.keys(body).length === 0) {
      // The documentation of Yandex Cloud: without the token, every refresh token of the user is revoked.
      const own = [...refresh.values()].filter((item) => item.account === auth.account)
      for (const item of own) revokeAt(item)
      ids = own.map((item) => item.id)
    } else {
      return INVALID_ARGUMENT("The name of the field of the token is not known.")
    }
    const now = new Date().toISOString()
    return Response.json({
      id: operationId(),
      description: "Revoke refresh token",
      createdAt: now,
      createdBy: auth.account.sub,
      modifiedAt: now,
      done: revokeDelayMs <= 0,
      metadata: {
        "@type": "type.googleapis.com/yandex.cloud.iam.v1.RevokeRefreshTokenMetadata",
        subjectId: auth.account.sub,
        refreshTokenIds: ids,
      },
    })
  }

  /** The revocation of an access token (seen live). */
  function revokeToken(record: OAuthRequest): Response {
    const auth = authenticated(record)
    if (auth === undefined) return UNAUTHENTICATED()
    const found = typeof record.body?.iamToken === "string" ? access.get(record.body.iamToken) : undefined
    if (found === undefined) return INVALID_ARGUMENT("The token is not known.")
    revokeAt(found)
    return Response.json({ subjectId: found.account.sub })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname
      const headers: Record<string, string> = {}
      request.headers.forEach((value, name) => {
        headers[name] = value
      })
      const text = request.method === "POST" ? await request.text() : ""
      let body: Record<string, unknown> | undefined
      if (text !== "") {
        if ((headers["content-type"] ?? "").startsWith("application/json")) {
          try {
            const parsed: unknown = JSON.parse(text)
            body = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
          } catch {
            body = {}
          }
        } else {
          body = Object.fromEntries(new URLSearchParams(text))
        }
      }
      const record: OAuthRequest = {
        at: Math.round(performance.now() - started),
        method: request.method,
        path,
        query: Object.fromEntries(url.searchParams),
        headers,
        body,
      }
      requests.push(record)
      const replaced = options.answers?.[path]?.(record)
      if (replaced !== undefined) return replaced
      if (request.method === "GET" && path === "/oauth/authorize") return authorize(record)
      if (request.method === "POST" && path === "/oauth/sign-in") return choose(record)
      if (request.method === "POST" && path === "/oauth/token") return token(record)
      if (request.method === "POST" && path === "/oauth/revoke") return revoke(record)
      if (request.method === "POST" && path === "/iam/v1/refreshTokens:revoke") return revokeRefresh(record)
      if (request.method === "POST" && path === "/iam/v1/tokens:revoke") return revokeToken(record)
      return new Response(`unexpected ${request.method} ${path}`, { status: 404 })
    },
  })
  origin = `http://127.0.0.1:${server.port}`
  tokenURL = `${origin}/oauth/token`

  /** Follows the page of the fake the way the browser does when a button is pressed. */
  async function chooseOnPage(address: string | URL, account: string): Promise<URL> {
    const first = await fetch(address, { redirect: "manual" })
    if (first.status === 302) return new URL(first.headers.get("location")!)
    const html = await first.text()
    const session = /name="session" value="([^"]+)"/.exec(html)?.[1]
    if (first.status !== 200 || session === undefined) throw new Error(`the fake sign-in server answered ${first.status} instead of its page`)
    const chosen = await fetch(`${origin}/oauth/sign-in`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ session, account }),
    })
    if (chosen.status !== 302) throw new Error(`the choice of the account answered ${chosen.status}`)
    return new URL(chosen.headers.get("location")!)
  }

  return {
    issuer: origin,
    iamBaseURL: `${origin}/iam/v1`,
    requests,
    accepts,
    accountOf,
    signIn: (address, account = options.account ?? DEFAULT_ACCOUNT) => chooseOnPage(address, account),
    deny: (address) => chooseOnPage(address, ""),
    close: () => server.stop(true),
  }
}
