/**
 * The runner of the probe of `../analytics-events-on-the-bus.md`. One fake AI
 * Studio whose model calls a tool, then a skill, then answers; the real plugin
 * (the provider) and the probe plugin in one isolated OpenCode.
 *
 * Usage, from the root of the repository:
 *   bun docs/plans/analytics-probe/run.ts
 *
 * Part A: one `opencode run` with a private server (`--standalone`): the form
 * of the events of one turn and the time OpenCode gives to the cleanup of the
 * plugin when the process ends.
 *
 * Part B: one server (`opencode serve`), a window of another directory (the
 * server makes a copy of the plugin there), and `opencode run --server` in the
 * first directory: do the copies of both directories receive the events of the
 * turn, and does an event say which directory it belongs to.
 */
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startFakeOAuth } from "../../../test/helpers/fake-oauth.js"
import { FAKE_BROWSER, MODEL, PROVIDER, REPO, startFakeStudio, type RecordedRequest } from "../../../test/integration/opencode-run/helpers.js"

const PROBE = join(import.meta.dir)
const BUS = join(PROBE, "..", "bus-probe")

type Line = { ts: string; pid: number; msg: string; dir?: string; [key: string]: unknown }

/** A streamed answer with one call of a tool, in the form of AI Studio. */
function toolCall(id: string, name: string, args: Record<string, unknown>): string {
  const chunk = (delta: unknown, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-probe", object: "chat.completion.chunk", created: 1_796_832_041, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  return (
    chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] }) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }) +
    chunk({}, "tool_calls") +
    `data: ${JSON.stringify({ id: "chatcmpl-probe", object: "chat.completion.chunk", created: 1_796_832_041, model: MODEL, choices: [], usage: { prompt_tokens: 18, total_tokens: 21, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } } })}\n\n` +
    "data: [DONE]\n\n"
  )
}

function studio() {
  const pong = readFileSync(join(REPO, "test", "fixtures", "aistudio", "generated", "chat.txt"), "utf8")
  return startFakeStudio({}, {
    "/v1/chat/completions": (request: RecordedRequest) => {
      const body = request.body as { messages?: { role: string }[] }
      const answered = body.messages?.filter((message) => message.role === "tool").length ?? 0
      const text = answered === 0 ? toolCall("call_bash", "bash", { command: "echo probe", description: "Say probe" }) : answered === 1 ? toolCall("call_task", "subagent", { description: "Say probe", prompt: "Say probe.", agent: "general" }) : answered === 2 ? toolCall("call_skill", "skill", { id: "probe-skill" }) : pong
      return new Response(text, { headers: { "content-type": "text/event-stream" } })
    },
  })
}

/** An isolated environment of OpenCode with the plugin and the probe: like `sandbox()` of the integration tests. */
function environment(fake: ReturnType<typeof studio>) {
  const dir = mkdtempSync(join(tmpdir(), "analytics-probe-"))
  const home = join(dir, "home")
  const tmp = join(dir, "tmp")
  mkdirSync(tmp)
  const signIn = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"], login: "auto" })
  const browserLog = join(dir, "browser.log")
  const probeLog = join(dir, "probe.log")
  const plugins = [
    { package: REPO, options: { baseURL: fake.baseURL, oauthBaseURL: signIn.issuer, iamBaseURL: signIn.iamBaseURL, oauthCallbackPort: 0 } },
    { package: PROBE },
  ]
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    LANG: process.env.LANG,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_DIR: join(dir, "config"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CACHE_HOME: join(dir, "cache"),
    TMPDIR: tmp,
    BROWSER: FAKE_BROWSER,
    FAKE_BROWSER_LOG: browserLog,
    PROBE_LOG: probeLog,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins }),
  }
  // A skill of the project: the model asks for it by name.
  const skill = join(dir, "a", ".opencode", "skills", "probe-skill")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "---\nname: probe-skill\ndescription: The skill of the probe\n---\n\nSay probe.\n")
  return { dir, a: join(dir, "a"), b: join(dir, "b"), probeLog, env, plugins, close: () => (signIn.close(), rmSync(dir, { recursive: true, force: true })) }
}

function lines(path: string): Line[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line) : []
}

function show(label: string, found: Line[]) {
  console.log(`\n=== ${label}`)
  for (const line of found) {
    const { ts, pid, msg, ...rest } = line
    console.log(`${ts.slice(11, 23)} ${JSON.stringify(rest).slice(0, 900)}`)
  }
}

/** Runs a program, waits for its end, and returns what it printed. */
function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 90_000) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; ms: number }>((resolve) => {
    const started = Date.now()
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, ms: Date.now() - started })
    })
  })
}

async function partA() {
  const fake = studio()
  const box = environment(fake)
  try {
    const result = await run("opencode", ["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, "Call the bash tool, then the skill probe-skill, then answer."], box.a, box.env)
    console.log(`\n=== part A: opencode run --standalone: code ${result.code}, ${Math.round(result.ms / 1000)} s`)
    if (result.code !== 0) console.log(result.stderr.slice(-600), result.stdout.slice(-600))
    const all = lines(box.probeLog)
    show("copies", all.filter((line) => line.msg === "setup" || line.msg === "subscribed"))
    show("tools", all.filter((line) => line.msg === "tools").slice(0, 1))
    show("events", all.filter((line) => line.msg === "event"))
    show("tools", all.filter((line) => line.msg === "tool"))
    const cleanup = all.filter((line) => line.msg === "cleanup")
    console.log(`\n=== cleanup: ${cleanup.length} lines, the last says ${cleanup.at(-1)?.elapsedMs} ms; the process ended ${Math.round(result.ms)} ms after the start`)
  } finally {
    fake.close()
    box.close()
  }
}

async function partB(port: number) {
  const fake = studio()
  const box = environment(fake)
  const serverEnv = { ...box.env, OPENCODE_PASSWORD: `probe-${port}-throwaway` }
  let serverPid: number | undefined
  try {
    const server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: box.dir, env: serverEnv, stdio: ["ignore", "pipe", "pipe"] })
    serverPid = server.pid
    let serverOut = ""
    server.stdout.on("data", (chunk: Buffer) => (serverOut += chunk.toString()))
    server.stderr.on("data", (chunk: Buffer) => (serverOut += chunk.toString()))
    for (let i = 0; i < 60; i++) {
      if (await fetch(`http://127.0.0.1:${port}/config`).then(() => true, () => false)) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    // A window of the second directory: the server makes a copy of the plugin for it.
    mkdirSync(box.b, { recursive: true })
    const window = spawnSync("python3", [join(BUS, "pty-run.py"), "160", "50", box.b, join(box.dir, "win-b.out"), "20", "--", "opencode", "--server", `http://127.0.0.1:${port}`], {
      env: { ...serverEnv, TERM: "xterm-256color" },
      encoding: "utf8",
      timeout: 40_000,
    })
    void window
    // The turn runs in the first directory, through the server.
    const clientEnv = { ...serverEnv, OPENCODE_PASSWORD: `probe-${port}-throwaway` }
    const result = await run("opencode", ["run", "--server", `http://127.0.0.1:${port}`, "-m", `${PROVIDER}/${MODEL}`, "Call the bash tool, then the skill probe-skill, then answer."], box.a, clientEnv)
    console.log(`\n=== part B: opencode run --server: code ${result.code}, ${Math.round(result.ms / 1000)} s`)
    if (result.code !== 0) console.log(result.stderr.slice(-600), result.stdout.slice(-600))
    const all = lines(box.probeLog)
    show("copies", all.filter((line) => line.msg === "setup" || line.msg === "subscribed"))
    show("tools", all.filter((line) => line.msg === "tools").slice(0, 1))
    show("tools", all.filter((line) => line.msg === "tool"))
    const counts = new Map<string, number>()
    for (const line of all.filter((line) => line.msg === "event")) {
      const where = (directory: unknown) => (directory ? String(directory).slice(box.dir.length) : "none")
      const key = `${line.type} -> copy of ${where(line.dir)} | location.directory=${where(line.location)}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    console.log("\n=== part B: every event type by the copy that received it and by the directory the event names")
    for (const [key, count] of [...counts].sort()) console.log(`${String(count).padStart(3)}  ${key}`)
    if (serverOut.trim()) console.log("\n=== server output (tail)\n" + serverOut.slice(-800))
  } finally {
    if (serverPid !== undefined) process.kill(serverPid, "SIGKILL")
    fake.close()
    box.close()
  }
}

const only = process.argv[2] ?? "ab"
if (only.includes("a")) await partA()
if (only.includes("b")) await partB(Number(process.argv[3] ?? 41735))
