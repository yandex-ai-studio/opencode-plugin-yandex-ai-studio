// The protocol of the OAuth sign-in (`src/oauth.ts`) against the fake sign-in server and the fake API of IAM
// (`test/helpers/fake-oauth.ts`). The fake checks the proof of DPoP with the public key of the header and
// the challenge of PKCE against the verifier, so the cryptography here is the real one.
import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import type { JsonWebKey } from "node:crypto"
import type { Logger } from "../../src/log.js"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ANY_CALLBACK_PORT,
  callbackUri,
  CALLBACK_PATH,
  createOAuthClient,
  createPkce,
  DEFAULT_CALLBACK_PORT,
  DEFAULT_IAM_BASE_URL,
  DEFAULT_OAUTH_ISSUER,
  DpopKey,
  DpopKeyError,
  loadOrCreateDpopKey,
  OAuthCallbackError,
  OAuthError,
  readCallback,
  resolveOAuthEndpoints,
} from "../../src/oauth.js"
import { CALLBACK_URI, startFakeOAuth, type FakeOAuth } from "../helpers/fake-oauth.js"

/** The log of the plugin as the tests see it: every line with its fields. */
interface Line {
  level: string
  message: string
  fields: Record<string, unknown>
}
/** A log that keeps its lines, to look for secrets in them. */
function makeLog() {
  const lines: Line[] = []
  const add = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push({ level, message, fields: fields ?? {} })
  }
  return { lines, logger: { debug: add("debug"), warn: add("warn") } }
}

const dir = mkdtempSync(join(tmpdir(), "opencode-yandex-ai-studio-oauth-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A signed-in client: the fake, the key and the listener's address of return on the usual port. */
async function signedIn(options: { page?: boolean } = {}) {
  const fake = startFakeOAuth(options.page ? { login: "page" } : {})
  const { key } = await loadOrCreateDpopKey(join(dir, `key-${crypto.randomUUID()}.json`))
  const log = makeLog()
  const client = createOAuthClient({
    endpoints: { issuer: fake.issuer, iamBaseURL: fake.iamBaseURL, callbackPort: DEFAULT_CALLBACK_PORT },
    key,
    log: log.logger as Pick<Logger, "debug" | "warn">,
  })
  /** Signs in through the fake the way the browser does and exchanges the code. */
  async function signIn(account?: string) {
    const pkce = createPkce()
    const state = crypto.randomUUID()
    const redirectUri = callbackUri(DEFAULT_CALLBACK_PORT)
    const back = await fake.signIn(client.authorizeUrl({ redirectUri, challenge: pkce.challenge, state }), account)
    const answer = readCallback(back.searchParams, state)
    if ("error" in answer) throw new Error(`the fake refused the sign-in: ${answer.error}`)
    const tokens = await client.exchangeCode({ code: answer.code, redirectUri, verifier: pkce.verifier })
    return { ...tokens, ...pkce, state, code: answer.code }
  }
  return { fake, key, log, client, signIn }
}

describe("the endpoints from the options", () => {
  test("without options the real servers and the usual port are taken", () => {
    expect(resolveOAuthEndpoints({})).toEqual({
      issuer: "https://auth.yandex.cloud",
      iamBaseURL: "https://iam.api.cloud.yandex.net/iam/v1",
      callbackPort: 1455,
    })
    expect(DEFAULT_CALLBACK_PORT).toBe(1455)
    expect(DEFAULT_OAUTH_ISSUER).toBe("https://auth.yandex.cloud")
    expect(DEFAULT_IAM_BASE_URL).toBe("https://iam.api.cloud.yandex.net/iam/v1")
  })

  test("the values are used, and the port can ask for any free one", () => {
    expect(resolveOAuthEndpoints({ issuer: "http://127.0.0.1:9000/", iamBaseURL: "http://127.0.0.1:9000/iam/v1", callbackPort: ANY_CALLBACK_PORT })).toEqual({
      issuer: "http://127.0.0.1:9000",
      iamBaseURL: "http://127.0.0.1:9000/iam/v1",
      callbackPort: 0,
    })
  })

  test("a value that cannot be used is an error that names the field", () => {
    const bad = (options: Parameters<typeof resolveOAuthEndpoints>[0]): string => {
      try {
        resolveOAuthEndpoints(options)
        return "no error"
      } catch (err) {
        return (err as Error).message
      }
    }
    expect(bad({ callbackPort: 70_000 })).toMatch(/port.*0 to 65535.*70000/)
    expect(bad({ callbackPort: 1455.5 })).toMatch(/port/)
    expect(bad({ callbackPort: "1455" })).toMatch(/port/)
    expect(bad({ callbackPort: -1 })).toMatch(/port/)
    expect(bad({ issuer: "auth.yandex.cloud" })).toMatch(/issuer.*must be an address/)
    expect(bad({ issuer: "ftp://auth.yandex.cloud" })).toMatch(/issuer.*http:\/\/ or https:\/\//)
    expect(bad({ issuer: "" })).toMatch(/issuer/)
    expect(bad({ iamBaseURL: 42 })).toMatch(/iamBaseURL/)
  })
})

describe("the key of DPoP", () => {
  test("the thumbprint is SHA-512 of the public JWK, 86 characters, and the key shows no secret", () => {
    const key = DpopKey.generate()
    expect(key.thumbprint).toMatch(/^[A-Za-z0-9_-]{86}$/)
    const jwk = JSON.parse(key.toJson()) as JsonWebKey
    expect(Object.keys(jwk).sort()).toEqual(["crv", "d", "kty", "x", "y"])
    expect(Buffer.from(jwk.x!, "base64url")).toHaveLength(32)
    expect(Buffer.from(jwk.y!, "base64url")).toHaveLength(32)
    // The key as a value: nothing of the private part.
    expect(JSON.stringify(key)).not.toContain(jwk.d!)
    expect(`${key}`).not.toContain(jwk.d!)
  })

  test("the proof is a JWT of ES256 with the public key in its header; each proof is new", () => {
    const key = DpopKey.generate()
    const htu = "http://127.0.0.1:9000/oauth/token"
    const proof = key.proof(htu)
    const [header, payload, signature] = proof.split(".")
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "ES256",
      jwk: { crv: "P-256", kty: "EC", x: expect.any(String), y: expect.any(String) },
      typ: "dpop+jwt",
    })
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString())
    expect(claims.htm).toBe("POST")
    expect(claims.htu).toBe(htu)
    expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(5)
    // The signature in the form P1363: 64 bytes.
    expect(Buffer.from(signature, "base64url")).toHaveLength(64)
    expect(key.proof(htu).split(".")[2]).not.toBe(signature)
    // The proof holds no private part: the signature is the only thing made with it.
    expect(proof.includes(JSON.parse(key.toJson()).d)).toBe(false)
  })

  test("what is not a private key of P-256 is refused", () => {
    expect(() => new DpopKey({ kty: "EC", crv: "P-256", x: "a", y: "b" })).toThrow(DpopKeyError)
    expect(() => new DpopKey("not a key")).toThrow(DpopKeyError)
    expect(() => new DpopKey({ kty: "RSA", n: "a", e: "b", d: "c" })).toThrow(DpopKeyError)
    const good = JSON.parse(DpopKey.generate().toJson())
    expect(() => new DpopKey({ ...good, d: "not base64url at all!!" })).toThrow(DpopKeyError)
  })

  test("the first time a key is made and saved readable by the owner only; the next time the same key is loaded", async () => {
    const file = join(dir, "made", "dpop.key")
    const first = await loadOrCreateDpopKey(file)
    const second = await loadOrCreateDpopKey(file)
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.key.thumbprint).toBe(first.key.thumbprint)
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(first.key.toJson()))
    // On POSIX the file is readable by the owner only.
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  test("a damaged file is an error and is never replaced: the file stays as it was", async () => {
    const file = join(dir, "damaged.json")
    writeFileSync(file, "not a key at all")
    const err = (await loadOrCreateDpopKey(file).catch((e: unknown) => e)) as DpopKeyError
    expect(err).toBeInstanceOf(DpopKeyError)
    expect(err.file).toBe(file)
    expect(readFileSync(file, "utf8")).toBe("not a key at all")
    writeFileSync(file, "{}")
    await expect(loadOrCreateDpopKey(file)).rejects.toThrow(/curve P-256/)
    writeFileSync(file, "")
    await expect(loadOrCreateDpopKey(file)).rejects.toThrow(DpopKeyError)
    expect(readFileSync(file, "utf8")).toBe("")
  })

  test.skipIf(process.platform === "win32")("the key is not read through a symbolic link", async () => {
    const real = join(dir, "real.json")
    const { key } = await loadOrCreateDpopKey(real)
    const link = join(dir, "link.json")
    symlinkSync(real, link)
    const err = (await loadOrCreateDpopKey(link).catch((e: unknown) => e)) as DpopKeyError
    expect(err).toBeInstanceOf(DpopKeyError)
    expect(err.detail).toContain("symbolic link")
    expect(key.thumbprint).toHaveLength(86)
  })

  test.skipIf(process.platform === "win32")("a file with wider rights stays as it is: the key is only read", async () => {
    const file = join(dir, "wide.json")
    const { key } = await loadOrCreateDpopKey(file)
    chmodSync(file, 0o644)
    const again = await loadOrCreateDpopKey(file)
    expect(again.key.thumbprint).toBe(key.thumbprint)
    expect(statSync(file).mode & 0o777).toBe(0o644)
  })
})

describe("the sign-in against the fake servers", () => {
  test("the whole way: the address of the sign-in, the code, the tokens", async () => {
    const { fake, client, signIn, log, key } = await signedIn()
    let tokens: Awaited<ReturnType<typeof signIn>>
    try {
      tokens = await signIn()
      // The access token is accepted by the services, and it is the one of the fake.
      expect(fake.accepts(tokens.accessToken)).toBe(true)
      expect(fake.accountOf(tokens.accessToken)).toBe("with-refresh@example.com")
      expect(typeof tokens.refreshToken).toBe("string")
      expect(tokens.expiresIn).toBe(43_199)

      // The address the browser opened: the challenge is of the verifier, the key is named by its thumbprint.
      const authorize = fake.requests[0]
      expect(authorize.method).toBe("GET")
      expect(authorize.path).toBe("/oauth/authorize")
      expect(authorize.query).toMatchObject({
        response_type: "code",
        client_id: "yc.oauth.ai-agents",
        redirect_uri: CALLBACK_URI,
        code_challenge_method: "S256",
        scope: "openid profile email offline_access",
        dpop_jkt: key.thumbprint,
        state: tokens.state,
      })
      expect(authorize.query.code_challenge).toBe(tokens.challenge)

      // The exchange: a form with the verifier, and the proof of the key.
      const exchange = fake.requests[1]
      expect(exchange.path).toBe("/oauth/token")
      expect(exchange.body).toEqual({
        grant_type: "authorization_code",
        client_id: "yc.oauth.ai-agents",
        redirect_uri: CALLBACK_URI,
        code: expect.any(String),
        code_verifier: tokens.verifier,
      })
      expect(exchange.headers.authorization).toBeUndefined()
      expect(exchange.headers.dpop.split(".")).toHaveLength(3)
    } finally {
      fake.close()
    }

    // The log describes the requests without a secret.
    const text = JSON.stringify(log.lines)
    expect(log.lines.map((line) => line.message)).toEqual([
      "oauth authorize url built",
      "oauth request answered",
      "oauth tokens received",
    ])
    for (const secret of [tokens.accessToken, tokens.refreshToken!, tokens.verifier, tokens.state, tokens.code]) expect(text).not.toContain(secret)
    expect(log.lines[0].fields).toEqual({ endpoint: `${fake.issuer}/oauth/authorize` })
    expect(log.lines[1].fields).toEqual({ endpoint: `${fake.issuer}/oauth/token`, status: 200, tookMs: expect.any(Number) })
    expect(log.lines[2].fields).toEqual({ grant: "authorization_code", expiresIn: 43_199, hasRefreshToken: true })
  })

  test("an account without a refresh token gets none", async () => {
    const { fake, signIn } = await signedIn({ page: true })
    try {
      const tokens = await signIn("without-refresh@example.com")
      expect(tokens.refreshToken).toBeUndefined()
      expect(fake.accountOf(tokens.accessToken)).toBe("without-refresh@example.com")
    } finally {
      fake.close()
    }
  })

  test("another key than the one the sign-in was bound to is refused with invalid_grant", async () => {
    const { fake, client, key } = await signedIn()
    try {
      const pkce = createPkce()
      const state = crypto.randomUUID()
      const address = client.authorizeUrl({ redirectUri: callbackUri(DEFAULT_CALLBACK_PORT), challenge: pkce.challenge, state })
      const back = await fake.signIn(address)
      const code = (readCallback(back.searchParams, state) as { code: string }).code
      const other = createOAuthClient({
        endpoints: { issuer: fake.issuer, iamBaseURL: fake.iamBaseURL, callbackPort: DEFAULT_CALLBACK_PORT },
        key: DpopKey.generate(),
      })
      const err = (await other
        .exchangeCode({ code, redirectUri: callbackUri(DEFAULT_CALLBACK_PORT), verifier: pkce.verifier })
        .catch((e: unknown) => e)) as OAuthError
      expect(err).toBeInstanceOf(OAuthError)
      expect(err.status).toBe(400)
      expect(err.code).toBe("invalid_grant")
      // With its own key the same code is still good: nothing was used up by the refusal.
      const tokens = await client.exchangeCode({ code, redirectUri: callbackUri(DEFAULT_CALLBACK_PORT), verifier: pkce.verifier })
      expect(fake.accepts(tokens.accessToken)).toBe(true)
    } finally {
      fake.close()
    }
  })

  test("the refresh gives a new access token and the same refresh token; the old access token keeps working", async () => {
    const { fake, client, signIn } = await signedIn()
    try {
      const first = await signIn()
      const second = await client.refresh(first.refreshToken!)
      expect(second.refreshToken).toBe(first.refreshToken)
      expect(second.accessToken).not.toBe(first.accessToken)
      expect(fake.accepts(second.accessToken)).toBe(true)
      expect(fake.accepts(first.accessToken)).toBe(true)
      const request = fake.requests.at(-1)!
      expect(request.path).toBe("/oauth/token")
      expect(request.body).toEqual({ grant_type: "refresh_token", client_id: "yc.oauth.ai-agents", refresh_token: first.refreshToken })
      expect(request.headers.authorization).toBeUndefined()
      expect(request.headers.dpop).toBeDefined()
    } finally {
      fake.close()
    }
  })

  test("the revocation: the refresh token first, then the access token; after it both are dead", async () => {
    const { fake, client, signIn } = await signedIn()
    try {
      const tokens = await signIn()
      await client.revokeRefreshToken(tokens.accessToken, tokens.refreshToken!)
      await client.revokeAccessToken(tokens.accessToken)
      expect(fake.accepts(tokens.accessToken)).toBe(false)
      const [revokeRefresh, revokeAccess] = fake.requests.slice(-2)
      const err = (await client.refresh(tokens.refreshToken!).catch((e: unknown) => e)) as OAuthError
      expect(err).toBeInstanceOf(OAuthError)
      expect(err.status).toBe(400)
      expect(err.code).toBe("invalid_token")

      expect(revokeRefresh!.path).toBe("/iam/v1/refreshTokens:revoke")
      expect(revokeRefresh!.body).toEqual({ refreshToken: tokens.refreshToken })
      expect(revokeRefresh!.headers.authorization).toBe(`Bearer ${tokens.accessToken}`)
      expect(revokeAccess!.path).toBe("/iam/v1/tokens:revoke")
      expect(revokeAccess!.body).toEqual({ iamToken: tokens.accessToken })
      expect(revokeAccess!.headers.authorization).toBe(`Bearer ${tokens.accessToken}`)
    } finally {
      fake.close()
    }
  })

  test("the refusal of a server is one error with its status and the name it refused with", async () => {
    const { fake, client, log } = await signedIn()
    try {
      const refused = (await client.refresh("rt1.unknown-token-of-no-account").catch((e: unknown) => e)) as OAuthError
      expect(refused).toBeInstanceOf(OAuthError)
      expect(refused.status).toBe(400)
      expect(refused.code).toBe("invalid_token")
      // The message carries the address, the status and the name, and nothing of the body.
      expect(refused.message).toBe(`Yandex AI Studio: ${fake.issuer}/oauth/token answered 400 (invalid_token).`)
      // A server in trouble: the status, and no name.
      const busy = startFakeOAuth({
        answers: { "/oauth/token": () => new Response("busy", { status: 503 }) },
      })
      try {
        const trouble = createOAuthClient({ endpoints: { issuer: busy.issuer, iamBaseURL: busy.iamBaseURL, callbackPort: 0 }, key: DpopKey.generate() })
        const err = (await trouble.refresh("rt1.anything").catch((e: unknown) => e)) as OAuthError
        expect(err.status).toBe(503)
        expect(err.code).toBeUndefined()
        expect(err.message).not.toContain("busy")
      } finally {
        busy.close()
      }
    } finally {
      fake.close()
    }
    expect(log.lines.map((line) => [line.level, line.message])).toContainEqual(["warn", "oauth request rejected"])
  })

  test("a server that does not answer is not a refusal: the error of the network is thrown as it is", async () => {
    const { fake, key, log } = await signedIn()
    const endpoints = { issuer: fake.issuer, iamBaseURL: fake.iamBaseURL, callbackPort: 0 }
    fake.close()
    const client = createOAuthClient({ endpoints, key, log: log.logger as Pick<Logger, "debug" | "warn">, timeoutMs: 2_000 })
    const err = (await client.refresh("rt1.anything").catch((e: unknown) => e)) as Error
    expect(err).not.toBeInstanceOf(OAuthError)
    expect(log.lines.map((line) => [line.level, line.message])).toContainEqual(["warn", "oauth request did not complete"])
  })

  test("the answer of an unused path is refused by the fake, so a wrong address is seen at once", async () => {
    const { fake, key } = await signedIn()
    try {
      const client = createOAuthClient({ endpoints: { issuer: `${fake.issuer}/other`, iamBaseURL: fake.iamBaseURL, callbackPort: 0 }, key })
      const err = (await client.refresh("rt1.anything").catch((e: unknown) => e)) as OAuthError
      expect(err.status).toBe(404)
      expect(err.code).toBeUndefined()
    } finally {
      fake.close()
    }
  })
})

describe("the answer of the browser on the address of return", () => {
  const state = "x-state-of-this-sign-in-4815"
  test("the code comes with the state of this sign-in", () => {
    expect(readCallback(new URLSearchParams(`code=c0de&state=${state}`), state)).toEqual({ code: "c0de" })
  })

  const elsewhere = "x-state-of-another-sign-in-2608"
  test("another state is refused, whatever else the address says", () => {
    for (const query of [`code=c0de&state=${elsewhere}`, "code=c0de", `error=access_denied&state=${elsewhere}`, ""]) {
      expect(() => readCallback(new URLSearchParams(query), state)).toThrow(OAuthCallbackError)
    }
    try {
      readCallback(new URLSearchParams(`code=c0de&state=${elsewhere}`), state)
    } catch (err) {
      expect((err as OAuthCallbackError).reason).toBe("state")
      // The state of the other sign-in is a secret too: it is not quoted.
      expect((err as Error).message).not.toContain(elsewhere)
    }
  })

  test("the sign-in refused or cancelled by the server is an answer, not an error", () => {
    expect(readCallback(new URLSearchParams(`error=access_denied&error_description=The+sign-in+was+cancelled.&state=${state}`), state)).toEqual({
      error: "access_denied",
      description: "The sign-in was cancelled.",
    })
    expect(() => readCallback(new URLSearchParams(`state=${state}`), state)).toThrow(OAuthCallbackError)
  })

  test("the fake refuses the sign-in the way the browser can, and the plugin reads it", async () => {
    const fake = startFakeOAuth({ login: "page" })
    try {
      const { key } = await loadOrCreateDpopKey(join(dir, `key-${crypto.randomUUID()}.json`))
      const client = createOAuthClient({
        endpoints: { issuer: fake.issuer, iamBaseURL: fake.iamBaseURL, callbackPort: DEFAULT_CALLBACK_PORT },
        key,
      })
      const pkce = createPkce()
      const back = await fake.deny(client.authorizeUrl({ redirectUri: callbackUri(DEFAULT_CALLBACK_PORT), challenge: pkce.challenge, state }))
      expect(back.origin + back.pathname).toBe(`http://localhost:${DEFAULT_CALLBACK_PORT}${CALLBACK_PATH}`)
      expect(readCallback(back.searchParams, state)).toMatchObject({ error: "access_denied" })
    } finally {
      fake.close()
    }
  })
})
