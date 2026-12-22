/**
 * The fake sign-in server and the fake IAM API (test/helpers/fake-oauth.ts):
 * they answer the way the real servers answered the manual check, and they
 * refuse what the real servers refuse. The client here is the smallest one
 * that speaks the protocol: PKCE and the header DPoP with a key of P-256.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign as signBytes, type JsonWebKey } from "node:crypto"
import { CALLBACK_URI, CLIENT_ID, SCOPE, startFakeOAuth, type FakeOAuth, type OAuthRequest } from "../helpers/fake-oauth.js"

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url")
/** A coordinate as 32 bytes, with leading zeros kept. */
const coordinate = (value: string): string => b64url(Buffer.concat([Buffer.alloc(32 - Buffer.from(value, "base64url").length), Buffer.from(value, "base64url")]))

/** The client: the key of DPoP, the verifier of PKCE and the proofs. */
function client() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const exported = publicKey.export({ format: "jwk" }) as JsonWebKey
  const jwk = { crv: "P-256", kty: "EC", x: coordinate(exported.x!), y: coordinate(exported.y!) }
  const key = createPrivateKey({ key: privateKey.export({ format: "jwk" }), format: "jwk" })
  const verifier = b64url(randomBytes(32))
  return {
    verifier,
    challenge: b64url(createHash("sha256").update(verifier).digest()),
    jkt: b64url(createHash("sha512").update(JSON.stringify(jwk)).digest()),
    proof: (htu: string, changes: { header?: object; claims?: object } = {}) => {
      const header = b64url(Buffer.from(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk, ...changes.header })))
      const payload = b64url(
        Buffer.from(JSON.stringify({ iat: Math.floor(Date.now() / 1000), jti: b64url(randomBytes(16)), htm: "POST", htu, ...changes.claims })),
      )
      const input = `${header}.${payload}`
      return `${input}.${b64url(signBytes("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }))}`
    },
  }
}

interface Tokens {
  access_token: string
  refresh_token?: string
  id_token: string
  token_type: string
  expires_in: number
  scope: string
}

/** The address of the sign-in the way the plugin builds it. */
function authorizeAddress(oauth: FakeOAuth, key: ReturnType<typeof client>, extra: Record<string, string> = {}): URL {
  return new URL(
    `${oauth.issuer}/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: CALLBACK_URI,
      code_challenge: key.challenge,
      code_challenge_method: "S256",
      state: "the-state-of-this-sign-in",
      scope: SCOPE,
      prompt: "select_account",
      access_type: "offline",
      dpop_jkt: key.jkt,
      ...extra,
    })}`,
  )
}

async function tokenRequest(oauth: FakeOAuth, form: Record<string, string>, headers: Record<string, string>): Promise<Tokens> {
  const response = await fetch(`${oauth.issuer}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form),
  })
  return (await response.json()) as Tokens
}

/** The whole sign-in with the exchange of the code. */
async function signIn(oauth: FakeOAuth, key: ReturnType<typeof client>, account?: string): Promise<Tokens> {
  const back = await oauth.signIn(authorizeAddress(oauth, key), account)
  expect(back.origin + back.pathname).toBe("http://localhost:1455/auth/callback")
  expect(back.searchParams.get("state")).toBe("the-state-of-this-sign-in")
  return tokenRequest(
    oauth,
    {
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code: back.searchParams.get("code")!,
      redirect_uri: CALLBACK_URI,
      code_verifier: key.verifier,
    },
    { dpop: key.proof(`${oauth.issuer}/oauth/token`) },
  )
}

const post = async (path: string, body: unknown, headers: Record<string, string>) =>
  fetch(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })

describe("the fake of the sign-in server and of the IAM API", () => {
  let oauth: FakeOAuth
  afterEach(() => oauth.close())

  describe("the address of the sign-in", () => {
    test("the address of return with another port is refused with the text the real server answers", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const address = authorizeAddress(oauth, key, { redirect_uri: "http://localhost:14556/auth/callback" })
      // Without `redirect: "manual"` the test would follow the redirect to the plugin's listener, which is not here.
      const response = await fetch(address, { redirect: "manual" })
      const location = new URL(response.headers.get("location")!)
      expect(response.status).toBe(302)
      expect(`${location.origin}${location.pathname}`).toBe("http://localhost:14556/auth/callback")
      expect(location.searchParams.get("error")).toBe("invalid_request")
      expect(location.searchParams.get("error_description")).toBe("Invalid redirect: http://localhost:14556/auth/callback does not match one of the registered values.")
      expect(location.searchParams.get("state")).toBe("the-state-of-this-sign-in")
    })

    test("an address the fake is told of is accepted, so the listener of a test can use a free port", async () => {
      oauth = startFakeOAuth({ redirectUris: ["http://127.0.0.1:39145/auth/callback"] })
      const back = await oauth.signIn(authorizeAddress(oauth, client(), { redirect_uri: "http://127.0.0.1:39145/auth/callback" }))
      expect(`${back.origin}${back.pathname}`).toBe("http://127.0.0.1:39145/auth/callback")
      expect(back.searchParams.get("code")).toBeString()
    })

    test("a damaged request is refused with the name of its error; a damaged thumbprint is `invalid_dpop_proof`", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const errors = async (extra: Record<string, string>): Promise<string | null> => {
        const response = await fetch(authorizeAddress(oauth, key, extra), { redirect: "manual" })
        return new URL(response.headers.get("location")!).searchParams.get("error")
      }
      expect(await errors({ dpop_jkt: "too-short" })).toBe("invalid_dpop_proof")
      expect(await errors({ client_id: "another.client" })).toBe("invalid_request")
      expect(await errors({ response_type: "token" })).toBe("invalid_request")
      expect(await errors({ code_challenge_method: "plain" })).toBe("invalid_request")
    })

    test("without the address of return the answer is a refusal, not a redirect", async () => {
      oauth = startFakeOAuth()
      const address = authorizeAddress(oauth, client())
      address.searchParams.delete("redirect_uri")
      const response = await fetch(address, { redirect: "manual" })
      expect(response.status).toBe(400)
      expect(((await response.json()) as { error: string }).error).toBe("invalid_request")
    })
  })

  describe("the exchange of the code", () => {
    test("the account with a refresh token: the tokens have the shape of the real ones", async () => {
      oauth = startFakeOAuth()
      const tokens = await signIn(oauth, client())
      expect(tokens.access_token.startsWith("t1.")).toBe(true)
      expect(tokens.access_token.split(".")).toHaveLength(3)
      expect(tokens.refresh_token?.startsWith("rt1.")).toBe(true)
      expect(tokens.token_type).toBe("Bearer")
      expect(tokens.expires_in).toBe(43_199)
      expect(tokens.scope).toBe(SCOPE)
      expect(oauth.accepts(tokens.access_token)).toBe(true)
      expect(oauth.accountOf(tokens.access_token)).toBe("with-refresh@example.com")
      expect(oauth.accountOf(tokens.refresh_token!)).toBe("with-refresh@example.com")
      // The id token carries the data of the account only.
      const claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1]!, "base64url").toString("utf8"))
      expect(claims.email).toBe("with-refresh@example.com")
      expect(claims.aud).toBe(CLIENT_ID)
    })

    test("the account without a refresh token gets none, and there is nothing to refresh with", async () => {
      oauth = startFakeOAuth({ account: "without-refresh@example.com" })
      const key = client()
      const tokens = await signIn(oauth, key)
      expect(tokens.refresh_token).toBeUndefined()
      expect("refresh_token" in tokens).toBe(false)
      expect(oauth.accountOf(tokens.access_token)).toBe("without-refresh@example.com")
      const response = await fetch(`${oauth.issuer}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", dpop: key.proof(`${oauth.issuer}/oauth/token`) },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: tokens.access_token }),
      })
      expect(response.status).toBe(400)
      expect(((await response.json()) as { error: string }).error).toBe("invalid_token")
    })

    test("without the header DPoP the server answers 401, and with Authorization it fails with 500 (seen live)", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const back = await oauth.signIn(authorizeAddress(oauth, key))
      const form = {
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        code: back.searchParams.get("code")!,
        redirect_uri: CALLBACK_URI,
        code_verifier: key.verifier,
      }
      const dpop = key.proof(`${oauth.issuer}/oauth/token`)
      const without = await fetch(`${oauth.issuer}/oauth/token`, { method: "POST", body: new URLSearchParams(form), headers: { "content-type": "application/x-www-form-urlencoded" } })
      expect(without.status).toBe(401)
      expect(((await without.json()) as { title: string; instance: string }).instance).toBe("/oauth/token")
      // The code is not spent by a refused request.
      const withAuthorization = await fetch(`${oauth.issuer}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams(form),
        headers: { "content-type": "application/x-www-form-urlencoded", dpop, authorization: `Bearer ${"t1.some-other-token"}` },
      })
      expect(withAuthorization.status).toBe(500)
      const right = await tokenRequest(oauth, form, { dpop })
      expect(right.access_token).toBeString()
    })

    test("the verifier, the address of return and the key of DPoP must be the ones of the sign-in; a code is used once", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const other = client()
      const back = await oauth.signIn(authorizeAddress(oauth, key))
      const form = {
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        code: back.searchParams.get("code")!,
        redirect_uri: CALLBACK_URI,
        code_verifier: key.verifier,
      }
      const htu = `${oauth.issuer}/oauth/token`
      const refused = async (changed: Record<string, string>, proof: string): Promise<unknown> => {
        const response = await fetch(`${oauth.issuer}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", dpop: proof },
          body: new URLSearchParams({ ...form, ...changed }),
        })
        return response.json()
      }
      expect(await refused({ code_verifier: other.verifier }, key.proof(htu))).toEqual({ error: "invalid_grant" })
      expect(await refused({}, other.proof(htu))).toEqual({ error: "invalid_grant" })
      expect(await refused({ redirect_uri: "http://localhost:1455/another/path" }, key.proof(htu))).toEqual({ error: "invalid_grant" })
      expect((await tokenRequest(oauth, form, { dpop: key.proof(htu) })).access_token).toBeString()
      // The same code again.
      expect(await refused({}, key.proof(htu))).toEqual({ error: "invalid_grant" })
    })

    test("a proof that is not right is refused as `invalid_dpop_proof` (by RFC 9449; not seen live)", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const htu = `${oauth.issuer}/oauth/token`
      const status = async (proof: string): Promise<unknown> => {
        const response = await fetch(`${oauth.issuer}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", dpop: proof },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt1.anything" }),
        })
        return response.json()
      }
      expect(await status("not-a-proof")).toEqual({ error: "invalid_dpop_proof" })
      expect(await status(key.proof("http://127.0.0.1:1/another/address"))).toEqual({ error: "invalid_dpop_proof" })
      expect(await status(key.proof(htu, { header: { alg: "RS256" } }))).toEqual({ error: "invalid_dpop_proof" })
      // Signed with another key than the one in the header.
      const forged = key.proof(htu).split(".")
      forged[2] = otherSignature()
      expect(await status(forged.join("."))).toEqual({ error: "invalid_dpop_proof" })
      // Sent twice.
      const once = key.proof(htu)
      expect(await status(once)).not.toEqual({ error: "invalid_dpop_proof" })
      expect(await status(once)).toEqual({ error: "invalid_dpop_proof" })
    })
  })

  describe("the refresh", () => {
    test("the server gives a new access token and the same refresh token (seen live)", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const first = await signIn(oauth, key)
      const htu = `${oauth.issuer}/oauth/token`
      const second = await tokenRequest(oauth, { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: first.refresh_token! }, { dpop: key.proof(htu) })
      expect(second.access_token).not.toBe(first.access_token)
      expect(second.refresh_token).toBe(first.refresh_token)
      expect(second.id_token).toBeString()
      expect(oauth.accepts(second.access_token)).toBe(true)
      // The old access token is not withdrawn by the refresh.
      expect(oauth.accepts(first.access_token)).toBe(true)
    })

    test("without the header DPoP the refresh gets 401 (seen live)", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const first = await signIn(oauth, key)
      const response = await fetch(`${oauth.issuer}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: first.refresh_token! }),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      })
      expect(response.status).toBe(401)
      // The refresh token is not damaged by the refused request.
      const again = await tokenRequest(oauth, { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: first.refresh_token! }, { dpop: key.proof(`${oauth.issuer}/oauth/token`) })
      expect(again.refresh_token).toBe(first.refresh_token)
    })

    test("a refresh token of another key of DPoP is refused (by RFC 9449; not seen live)", async () => {
      oauth = startFakeOAuth()
      const first = await signIn(oauth, client())
      const response = await fetch(`${oauth.issuer}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: first.refresh_token! }),
        headers: { "content-type": "application/x-www-form-urlencoded", dpop: client().proof(`${oauth.issuer}/oauth/token`) },
      })
      expect(response.status).toBe(400)
    })
  })

  describe("the revocation through the IAM API", () => {
    test("the refresh token: an operation is the answer, and the refresh is refused from then on (seen live)", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const tokens = await signIn(oauth, key)
      const response = await post(`${oauth.iamBaseURL}/refreshTokens:revoke`, { refreshToken: tokens.refresh_token }, { authorization: `Bearer ${tokens.access_token}` })
      const operation = (await response.json()) as { done: boolean; metadata: { refreshTokenIds: string[] } }
      expect(response.status).toBe(200)
      expect(operation.done).toBe(true)
      expect(operation.metadata.refreshTokenIds).toHaveLength(1)
      const after = await fetch(`${oauth.issuer}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: tokens.refresh_token! }),
        headers: { "content-type": "application/x-www-form-urlencoded", dpop: key.proof(`${oauth.issuer}/oauth/token`) },
      })
      expect(await after.json()).toEqual({ error: "invalid_token" })
      // The access token still works: the refresh token goes first.
      expect(oauth.accepts(tokens.access_token)).toBe(true)
    })

    test("the access token: the answer names the subject, and the services stop accepting the token (seen live)", async () => {
      oauth = startFakeOAuth()
      const tokens = await signIn(oauth, client())
      expect(oauth.accepts(tokens.access_token)).toBe(true)
      const response = await post(`${oauth.iamBaseURL}/tokens:revoke`, { iamToken: tokens.access_token }, { authorization: `Bearer ${tokens.access_token}` })
      expect(await response.json()).toEqual({ subjectId: "aje1withrefresh00000000" })
      expect(oauth.accepts(tokens.access_token)).toBe(false)
    })

    test("the revocation reaches the services after the delay the test asks for", async () => {
      oauth = startFakeOAuth({ revokeDelayMs: 300 })
      const tokens = await signIn(oauth, client())
      await post(`${oauth.iamBaseURL}/tokens:revoke`, { iamToken: tokens.access_token }, { authorization: `Bearer ${tokens.access_token}` })
      expect(oauth.accepts(tokens.access_token)).toBe(true)
      await Bun.sleep(450)
      expect(oauth.accepts(tokens.access_token)).toBe(false)
    })

    test("without a token it accepts, the IAM API refuses; a token it does not know is refused too", async () => {
      oauth = startFakeOAuth()
      const tokens = await signIn(oauth, client())
      const none = await post(`${oauth.iamBaseURL}/refreshTokens:revoke`, { refreshToken: tokens.refresh_token }, {})
      expect(none.status).toBe(401)
      const strange = await post(`${oauth.iamBaseURL}/refreshTokens:revoke`, { refreshToken: "rt1.not-issued" }, { authorization: `Bearer ${tokens.access_token}` })
      expect(strange.status).toBe(400)
      // The access token revoked, nothing authorizes a revocation any more.
      await post(`${oauth.iamBaseURL}/tokens:revoke`, { iamToken: tokens.access_token }, { authorization: `Bearer ${tokens.access_token}` })
      const late = await post(`${oauth.iamBaseURL}/refreshTokens:revoke`, { refreshToken: tokens.refresh_token }, { authorization: `Bearer ${tokens.access_token}` })
      expect(late.status).toBe(401)
    })

    test("without the token in the body every refresh token of the account is revoked, as the documentation says", async () => {
      oauth = startFakeOAuth()
      const key = client()
      const first = await signIn(oauth, key)
      const second = await signIn(oauth, key)
      const response = await post(`${oauth.iamBaseURL}/refreshTokens:revoke`, {}, { authorization: `Bearer ${first.access_token}` })
      const operation = (await response.json()) as { metadata: { refreshTokenIds: string[] } }
      expect(operation.metadata.refreshTokenIds).toHaveLength(2)
      const htu = `${oauth.issuer}/oauth/token`
      for (const refreshToken of [first.refresh_token!, second.refresh_token!]) {
        const refused: unknown = await tokenRequest(oauth, { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: refreshToken }, { dpop: key.proof(htu) })
        expect(refused).toEqual({ error: "invalid_token" })
      }
    })
  })

  describe("oauth/revoke and the rest", () => {
    test("the address of revocation of the sign-in server does not work for the client (seen live)", async () => {
      oauth = startFakeOAuth()
      const none = await fetch(`${oauth.issuer}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: "rt1.anything" }) })
      expect(none.status).toBe(401)
      const json = await post(`${oauth.issuer}/oauth/revoke`, { token: "rt1.anything" }, { authorization: "Bearer t1.anything" })
      expect(json.status).toBe(400)
      expect(await json.json()).toEqual({ error: "invalid_request" })
      const form = await fetch(`${oauth.issuer}/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Bearer t1.anything" },
        body: new URLSearchParams({ token: "rt1.anything", client_id: CLIENT_ID }),
      })
      expect(form.status).toBe(500)
    })

    test("every request is recorded: the parameters, the headers and the form", async () => {
      oauth = startFakeOAuth()
      await signIn(oauth, client())
      const [authorize, token] = oauth.requests as OAuthRequest[]
      expect(authorize.method).toBe("GET")
      expect(authorize.path).toBe("/oauth/authorize")
      expect(authorize.query.client_id).toBe(CLIENT_ID)
      expect(authorize.query.access_type).toBe("offline")
      expect(token.path).toBe("/oauth/token")
      expect(token.headers.dpop).toBeString()
      expect(token.body?.grant_type).toBe("authorization_code")
      expect(oauth.requests).toHaveLength(2)
    })

    test("an answer of a path can be replaced, the way the fake AI Studio allows it", async () => {
      oauth = startFakeOAuth({ answers: { "/oauth/token": () => new Response("the server is away", { status: 503 }) } })
      const response = await fetch(`${oauth.issuer}/oauth/token`, { method: "POST", body: "" })
      expect(response.status).toBe(503)
    })

    test("a path the real servers do not have is not answered", async () => {
      oauth = startFakeOAuth()
      expect((await fetch(`${oauth.issuer}/oauth/unknown`)).status).toBe(404)
    })
  })

  describe("the page for the demonstration copy", () => {
    test("the address is a page with the accounts; the choice goes back to the plugin with a code", async () => {
      oauth = startFakeOAuth({ login: "page" })
      const address = authorizeAddress(oauth, client())
      const page = await fetch(address)
      const html = await page.text()
      expect(page.status).toBe(200)
      expect(html).toContain("Sign in as with-refresh@example.com")
      expect(html).toContain("Sign in as without-refresh@example.com")
      expect(html).toContain("Cancel")
      const back = await oauth.signIn(address, "without-refresh@example.com")
      expect(back.searchParams.get("code")).toBeString()
      expect(back.searchParams.has("error")).toBe(false)
    })

    test("the cancelled sign-in goes back with `access_denied`, and its choice cannot be made twice", async () => {
      oauth = startFakeOAuth({ login: "page" })
      const address = authorizeAddress(oauth, client())
      const back = await oauth.deny(address)
      expect(back.searchParams.get("error")).toBe("access_denied")
      expect(back.searchParams.get("state")).toBe("the-state-of-this-sign-in")
      // The page of the cancelled sign-in is gone; opening the address again starts a new sign-in.
      const page = await (await fetch(address)).text()
      const session = /name="session" value="([^"]+)"/.exec(page)![1]!
      const first = await fetch(`${oauth.issuer}/oauth/sign-in`, { method: "POST", redirect: "manual", body: new URLSearchParams({ session, account: "" }) })
      expect(first.status).toBe(302)
      const again = await fetch(`${oauth.issuer}/oauth/sign-in`, { method: "POST", redirect: "manual", body: new URLSearchParams({ session, account: "" }) })
      expect(again.status).toBe(400)
      // The account of the choice must be one the fake knows.
      const other = await (await fetch(address)).text()
      const stranger = /name="session" value="([^"]+)"/.exec(other)![1]!
      const unknown = await fetch(`${oauth.issuer}/oauth/sign-in`, { method: "POST", redirect: "manual", body: new URLSearchParams({ session: stranger, account: "stranger@example.com" }) })
      expect(unknown.status).toBe(400)
    })
  })
})

/** A signature made with another key, of the shape the server expects. */
function otherSignature(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return b64url(signBytes("sha256", Buffer.from("anything"), { key: privateKey, dsaEncoding: "ieee-p1363" }))
}
