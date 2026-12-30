/**
 * Helpers of the `opencode run` tests: a fake AI Studio, a fake sign-in
 * server, an isolated OpenCode environment, and a way to start the real
 * `opencode`.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startFakeOAuth } from "../../helpers/fake-oauth.js"

export const REPO = join(import.meta.dir, "..", "..", "..")
/** The stand-in for the program that opens a browser (started through the environment variable `BROWSER`). */
export const FAKE_BROWSER = join(REPO, "test", "helpers", "fake-browser.mjs")
export const FOLDER = "b1gfixtures000000000"
export const MODEL = `gpt://${FOLDER}/aliceai-llm-flash/latest`
export const PROVIDER = "yandex-ai-studio"

const FIXTURES = join(REPO, "test", "fixtures", "aistudio", "generated")

export function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8")
}

const CLOUD_FIXTURES = join(REPO, "test", "fixtures", "yandex-cloud")
/** A recorded or hand-written answer of the API of Yandex Cloud (see the README next to the files). */
function cloudFixtureText(name: string): string {
  return readFileSync(join(CLOUD_FIXTURES, name), "utf8")
}
/** The id of the service of Resource Manager in the document of the endpoints. */
const RESOURCE_MANAGER = "resource-manager"
/** The cloud of the fixtures of Yandex Cloud: the same id as in `subscriptions.json` of AI Studio. */
export const CLOUD = "yc.fixtures.cloud"

// ---- fake AI Studio ----

export interface RecordedRequest {
  /** Milliseconds since the fake server started. */
  readonly at: number
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly body: unknown
}

export interface ScriptedAnswer {
  readonly status: number
  readonly body?: string
  /** Limits the answer to matching requests; absent means every request. */
  readonly when?: (request: RecordedRequest) => boolean
}

/**
 * Answers with the recorded AI Studio responses and, on the same port, with
 * the fixtures of the API of Yandex Cloud (`cloudEndpoint`).
 *
 * - `script`: answers for the first requests to a path (for example one 429).
 * - `answers`: a permanent replacement of the answer of a path; an answer that
 *   takes its time is a promise of it.
 */
export function startFakeStudio(
  script: Record<string, ScriptedAnswer[]> = {},
  answers: Record<string, (request: RecordedRequest) => Response | Promise<Response>> = {},
) {
  const requests: RecordedRequest[] = []
  const left: Record<string, number> = {}
  for (const [path, answers] of Object.entries(script)) left[path] = answers.length
  const sse = fixtureText("chat.txt")
  const started = performance.now()
  /** Where Resource Manager is for the plugin: this server; known once the server listens. */
  let cloudEndpoint = ""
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
      const text = request.method === "POST" ? await request.text() : undefined
      requests.push({ at: Math.round(performance.now() - started), method: request.method, path, headers, body: text === undefined || text === "" ? undefined : JSON.parse(text) })

      if (answers[path] !== undefined) return answers[path](requests.at(-1)!)
      const scripted = script[path]
      if (scripted !== undefined && left[path]! > 0 && scripted[left[path]! - 1]!.when?.(requests.at(-1)!) !== false) {
        const answer = scripted[--left[path]!]!
        return new Response(answer.body ?? "", { status: answer.status })
      }
      if (request.method === "POST" && path === "/v1/chat/completions") {
        const body = JSON.parse(text ?? "{}") as { stream?: boolean; model?: string }
        // The model answers "pong"; streamed exactly the way AI Studio does it.
        if (body.stream !== false) return new Response(sse, { headers: { "content-type": "text/event-stream" } })
        return Response.json({
          id: "chatcmpl-fixtures00000000000000000000",
          object: "chat.completion",
          created: 1_796_831_984,
          model: body.model ?? MODEL,
          choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 18, total_tokens: 21, completion_tokens: 3 },
        })
      }
      // The API of Yandex Cloud: the document of the endpoints, and Resource
      // Manager, which the plugin asks for the names of the folder and of its
      // cloud. A test scripts or replaces an answer by the same path.
      if (request.method === "GET" && path === "/endpoints") {
        // The real document names a service by `host:port`; here Resource Manager is this server.
        const { endpoints } = JSON.parse(cloudFixtureText("endpoints.json")) as { endpoints: { id: string; address: string }[] }
        return Response.json({
          endpoints: endpoints.map((entry) => (entry.id === RESOURCE_MANAGER ? { ...entry, address: cloudEndpoint } : entry)),
        })
      }
      const resource = /^\/resource-manager\/v1\/(folders|clouds)\/([^/]+)$/.exec(path)
      if (resource !== null && request.method === "GET") {
        // Like the real API: without the IAM token there is no answer (seen live: 401 with this body).
        if (!/^Bearer \S+$/.test(headers.authorization ?? "")) {
          return Response.json({ code: 16, message: "Authorization header is missing" }, { status: 401 })
        }
        const [, kind, id] = resource
        // The fixtures describe one folder and one cloud (`not seen live`: what the real API answers to another id).
        const known = kind === "folders" ? FOLDER : CLOUD
        if (id !== known) return new Response("not found", { status: 404 })
        return new Response(cloudFixtureText(kind === "folders" ? "folder.json" : "cloud.json"), { headers: { "content-type": "application/json" } })
      }
      // The handle of the analytics of the plugin (`src/analytics.ts`): like the real one, it answers how many events it took (`not seen live`: the body of the real answer).
      if (request.method === "POST" && path === "/v1/codex/analytics-events/events") {
        const body = JSON.parse(text ?? "{}") as { events?: unknown[] }
        return Response.json({ accepted: body.events?.length ?? 0 })
      }
      const files: Record<string, string> = {
        "/v1/subscriptions": "subscriptions.json",
        "/v1/models-codex": "models-codex.json",
        "/v1/api/codex/usage": "usage.json",
      }
      const file = files[path]
      if (file !== undefined && request.method === "GET") {
        return new Response(fixtureText(file), { headers: { "content-type": "application/json" } })
      }
      return new Response(`unexpected ${request.method} ${path}`, { status: 404 })
    },
  })
  // The API of Yandex Cloud is this server too: the plugin is given it by the option `yandexCloudEndpoint`.
  cloudEndpoint = `http://127.0.0.1:${server.port}`
  return {
    baseURL: `http://127.0.0.1:${server.port}/v1`,
    cloudEndpoint,
    requests,
    close: () => server.stop(true),
  }
}

// ---- OpenCode environment ----

/** True when the tests can start: the real `opencode` is installed and the stand-in for the browser is there. */
export const CAN_RUN: boolean =
  process.platform === "linux" &&
  spawnSync("opencode", ["--version"], { stdio: "ignore" }).error === undefined &&
  existsSync(FAKE_BROWSER)

/**
 * A directory with its own OpenCode configuration and data, so the tests never
 * touch the user's setup, plus the plugin options pointing at the fakes: a
 * fake sign-in server (`signIn`) is started for the sandbox and the browser
 * is the stand-in (`FAKE_BROWSER`), which signs in at once unless the test
 * tells it otherwise through the variables `FAKE_BROWSER*`. `login` is the
 * login page of the fake sign-in server (see `startFakeOAuth`). With
 * `package` the plugin is configured as that package — installed into the
 * cache of OpenCode by `installPlugin` — and not as this repository.
 */
export function sandbox(setup: { login?: "auto" | "page"; package?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "yandex-ai-studio-run-"))
  const home = join(dir, "home")
  // The temporary directory of the OpenCode of this sandbox; the lock of the token refresh is made in it.
  const tmp = join(dir, "tmp")
  mkdirSync(tmp)
  const env = cleanEnv()
  // The sign-in server and the API of IAM (see `test/helpers/fake-oauth.ts`).
  const signIn = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"], login: setup.login })
  // Every start of the stand-in for the browser is a line here.
  const browserLog = join(dir, "browser.log")
  let options: Record<string, unknown> = {}
  let config: Record<string, unknown> = {}
  // Where `opencode plugin add` writes the package it installed: the global configuration of OpenCode (seen live on 2.5.1).
  const globalConfig = join(dir, "config", "opencode.json")
  const context = {
    dir,
    signIn,
    browserLog,
    /** How many times the plugin asked for the browser. */
    browserOpens: () => (existsSync(browserLog) ? readFileSync(browserLog, "utf8").split("\n").filter(Boolean).length : 0),
    /** Plugin options: the fake sign-in server, plus whatever the test adds. */
    setOptions(extra: Record<string, unknown>) {
      options = {
        oauthBaseURL: signIn.issuer,
        iamBaseURL: signIn.iamBaseURL,
        // The system chooses the port: the real one (1455) may be taken on the machine that runs the tests.
        oauthCallbackPort: 0,
        ...extra,
      }
    },
    /**
     * Settings of OpenCode itself for the test, next to the plugin: for
     * example `model`, the model new sessions start on.
     */
    setConfig(extra: Record<string, unknown>) {
      config = { ...config, ...extra }
    },
    /** Environment variables for the `opencode` child process. */
    env(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
      return {
        ...env,
        HOME: home,
        // Nothing of OpenCode itself may reach the network: only the fakes do.
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_CONFIG_DIR: join(dir, "config"),
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_DATA_HOME: join(dir, "data"),
        XDG_STATE_HOME: join(dir, "state"),
        XDG_CACHE_HOME: join(dir, "cache"),
        // The lock of the token refresh lies in the temporary directory of the process (`refreshLockPath`
        // in `src/token.ts`). A directory of its own gives this OpenCode a lock of its own: a test neither
        // waits for another test when they run side by side, nor for the windows of OpenCode of the person
        // at the machine, and holds no lock of theirs.
        TMPDIR: tmp,
        // The browser of the plugin is the stand-in of the tests: the real one is never opened.
        BROWSER: FAKE_BROWSER,
        FAKE_BROWSER_LOG: browserLog,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, plugins: [{ package: setup.package ?? REPO, options }] }),
        ...extra,
      }
    },
    /**
     * Installs the plugin of this sandbox as a package, the way `opencode
     * plugin add` does, from the registry named: OpenCode keeps the package
     * in the cache of this sandbox and finds it there at every start. The
     * command also writes the package into the global configuration; that
     * entry is removed, so the plugin stays configured one way only — through
     * the environment of this sandbox, with its options. Needs `package` in
     * the setup of the sandbox. The environment of the command is given the
     * registry (`npm_config_registry`): OpenCode reads the settings of npm
     * with the environment of its process.
     */
    async installPlugin(registry: { readonly baseURL: string }) {
      if (setup.package === undefined) throw new Error("installPlugin needs the package of the sandbox")
      const had = existsSync(globalConfig)
      // `this.env`: the method of the sandbox, not the constant of the cleaned environment of the outer scope.
      const result = await runOpenCode(
        ["plugin", "add", setup.package],
        this.env({ npm_config_registry: registry.baseURL, OPENCODE_CONFIG_CONTENT: "{}" }),
        dir,
      )
      if (!had) rmSync(globalConfig, { force: true })
      if (result.code !== 0) throw new Error(`opencode plugin add ended with ${result.code}: ${result.stderr || result.stdout}`)
      return result
    },
    cleanup: () => {
      signIn.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  return context
}

/** Only the variables OpenCode needs to start: no credentials of this machine reach it. */
function cleanEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "SHELL", "TMPDIR"]
  return Object.fromEntries(keep.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]))
}

// ---- running OpenCode ----

export interface RunResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  /** Seconds the run took. */
  readonly seconds: number
}

/** Runs the `opencode` from PATH with the given arguments. */
export async function runOpenCode(args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 120_000): Promise<RunResult> {
  const started = Date.now()
  // Its own process group, so a hung run can be stopped with all its children.
  const child = spawn("opencode", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")))
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")))
  const code = await Promise.race([
    new Promise<number | null>((resolve) => child.on("close", resolve)),
    new Promise<null>((resolve) =>
      setTimeout(() => {
        killTree(child)
        resolve(null)
      }, timeoutMs),
    ),
  ])
  return { code, stdout, stderr, seconds: (Date.now() - started) / 1000 }
}

function killTree(child: ChildProcess): void {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"])
    else process.kill(-child.pid!, "SIGKILL")
  } catch {
    child.kill("SIGKILL")
  }
}
