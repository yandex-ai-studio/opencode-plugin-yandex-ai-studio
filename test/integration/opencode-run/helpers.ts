/**
 * Helpers of the `opencode run` tests: a fake AI Studio on 127.0.0.1, an
 * isolated OpenCode environment, and a way to start the real `opencode`.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const REPO = join(import.meta.dir, "..", "..", "..")
export const FAKE_YC = join(REPO, "test", "helpers", "fake-yc.mjs")
/** The stand-in for the program that opens a browser (started through the environment variable `BROWSER`). */
export const FAKE_BROWSER = join(REPO, "test", "helpers", "fake-browser.mjs")
export const TOKEN = "t0ken-from-yc-0123456789-abcdef"
export const FOLDER = "b1gfixtures000000000"
export const MODEL = `gpt://${FOLDER}/aliceai-llm-flash/latest`
export const PROVIDER = "yandex-ai-studio"

const FIXTURES = join(REPO, "test", "fixtures", "aistudio", "generated")

export function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8")
}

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
 * Answers with the recorded AI Studio responses.
 *
 * - `script`: answers for the first requests to a path (for example one 429).
 * - `answers`: a permanent replacement of the answer of a path.
 */
export function startFakeStudio(
  script: Record<string, ScriptedAnswer[]> = {},
  answers: Record<string, (request: RecordedRequest) => Response> = {},
) {
  const requests: RecordedRequest[] = []
  const left: Record<string, number> = {}
  for (const [path, answers] of Object.entries(script)) left[path] = answers.length
  const sse = fixtureText("chat.txt")
  const started = performance.now()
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
  return {
    baseURL: `http://127.0.0.1:${server.port}/v1`,
    requests,
    close: () => server.stop(true),
  }
}

// ---- OpenCode environment ----

/** True when the tests can start: the real `opencode` is installed and `yc` can be faked. */
export const CAN_RUN: boolean =
  process.platform === "linux" &&
  spawnSync("opencode", ["--version"], { stdio: "ignore" }).error === undefined &&
  existsSync(FAKE_YC)

/**
 * A directory with its own OpenCode configuration and data, so the tests never
 * touch the user's setup, plus the plugin options pointing at the fakes.
 */
export function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "yandex-ai-studio-run-"))
  const home = join(dir, "home")
  const env = cleanEnv()
  let options: Record<string, unknown> = {}
  const context = {
    dir,
    /** Plugin options: the fake API and the fake `yc`, plus whatever the test adds. */
    setOptions(extra: Record<string, unknown>) {
      options = { ycBin: FAKE_YC, ...extra }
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
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [{ package: REPO, options }] }),
        ...extra,
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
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
