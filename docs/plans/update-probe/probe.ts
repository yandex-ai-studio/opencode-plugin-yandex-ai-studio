/**
 * The live stand of ../update-check.md: the real OpenCode with the plugin
 * installed as a package from the fake registry, the way a user has it.
 * It shows what the code reading of OpenCode 2.5.1 suggested:
 *
 * 1. OpenCode marks the plugin `outdated` in its list after its own check,
 *    and announces the change with the event `plugin.updated`;
 * 2. the plugin's subscription to the event reads the fresh list;
 * 3. `plugin.update` installs the newer version, and both parts of the plugin
 *    are loaded anew from it.
 *
 * Usage, from the root of the repository (without the network, like the tests):
 *   sh test/helpers/netns.sh bun docs/plans/update-probe/probe.ts
 *
 * The stand touches nothing of the OpenCode of this machine: its own data,
 * cache and configuration are made in a temporary directory (`sandbox`).
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { PLUGIN_PACKAGE, startFakeRegistry } from "../../../test/helpers/fake-registry.js"
import { FOLDER, sandbox, startFakeStudio } from "../../../test/integration/opencode-run/helpers.js"

const OLD = "0.0.1-probe"
const NEW = "0.0.2-probe"
const PASSWORD = "probe"

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (address === null || typeof address === "string") throw new Error("no port")
  return address.port
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const registry = await startFakeRegistry([OLD, NEW], OLD)
const box = sandbox({ package: PLUGIN_PACKAGE })
// The stand is not about the sign-in: the fake AI Studio answers the plugin at once (the folder is given), so a copy
// of the plugin finishes its `setup()` right after it is loaded — also the copy the update loads.
const studio = startFakeStudio()
box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
let child: ChildProcess | undefined
let serverOutput = ""
try {
  const installed = await box.installPlugin(registry)
  console.log(`[stand] opencode plugin add: ${installed.stdout.trim()}`)
  // From now on the registry names the newer version as the latest.
  registry.publish(NEW)
  const project = join(box.dir, "project")
  mkdirSync(project)
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env: box.env({ OPENCODE_PASSWORD: PASSWORD, npm_config_registry: registry.baseURL, OPENCODE_LOG_LEVEL: "DEBUG" }),
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()))
  child.stderr?.on("data", (chunk: Buffer) => (serverOutput += chunk.toString()))
  const headers = { Authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" }
  const query = `?location[directory]=${encodeURIComponent(project)}`
  const started = Date.now()

  const pluginLog = join(box.dir, "data", "opencode", "log", "opencode-yandex-ai-studio.log")
  const pluginLines = () => (existsSync(pluginLog) ? readFileSync(pluginLog, "utf8").split("\n").filter(Boolean) : ["(no log yet)"])
  const show = (what: string) => {
    console.log(`\n[stand] --- ${what} (t+${((Date.now() - started) / 1000).toFixed(1)}s) ---`)
    for (const line of pluginLines()) console.log(`  plugin: ${line}`)
    console.log(`  registry asked: ${registry.requests().join(", ")}`)
  }
  const inventory = async (what: string) => {
    const response = await fetch(`${base}/api/plugin${query}`, { headers })
    const body = (await response.json()) as { data?: { id?: string; source: unknown; state: unknown }[] } | { message?: string }
    console.log(`\n[stand] --- ${what}: HTTP ${response.status} (t+${((Date.now() - started) / 1000).toFixed(1)}s) ---`)
    for (const entry of (body.data ?? []).filter((entry) => entry.id === "yandex-ai-studio")) console.log(`  ${entry.id} ${JSON.stringify(entry.source)} ${JSON.stringify(entry.state)}`)
    if (body.data === undefined) console.log(`  ${JSON.stringify(body)}`)
  }

  // The server answers once the directory is loaded; the plugin comes into the list a moment later, when it is activated.
  let ready = false
  for (let i = 0; i < 100 && !ready; i++) {
    try {
      const response = await fetch(`${base}/api/plugin${query}`, { headers })
      const body = (await response.json()) as { data?: { id?: string }[] }
      ready = response.status === 200 && (body.data ?? []).some((entry) => entry.id === "yandex-ai-studio")
    } catch {
      // not listening yet
    }
    if (!ready) await sleep(200)
  }
  if (!ready) throw new Error(`the server did not list the plugin:\n${serverOutput}`)
  await inventory("the list of the plugins right after the server answered")
  show("the log of the plugin right after the server answered")
  await sleep(4000)
  await inventory("the list of the plugins four seconds later (after the check of OpenCode)")
  show("the log of the plugin four seconds later")

  const check = await fetch(`${base}/api/plugin/check${query}`, { method: "POST", headers, body: "{}" })
  const checked = (await check.json()) as { data?: { id?: string; source: { outdated?: boolean; version?: string } }[] }
  console.log(`\n[stand] plugin.check: HTTP ${check.status}`)
  for (const entry of checked.data ?? []) console.log(`  ${entry.id} ${JSON.stringify(entry.source)}`)

  const update = await fetch(`${base}/api/plugin/update${query}`, { method: "POST", headers, body: JSON.stringify({ targets: [PLUGIN_PACKAGE] }) })
  console.log(`\n[stand] plugin.update: HTTP ${update.status} ${update.status === 204 ? "" : await update.text()}`)
  await sleep(5000)
  await inventory("the list of the plugins five seconds after plugin.update")
  show("the log of the plugin five seconds after plugin.update")
  // What the cache of OpenCode holds after the update, and what the server itself said of its plugins.
  const npmCache = join(box.dir, "cache", "opencode", "npm")
  for (const key of existsSync(npmCache) ? readdirSync(npmCache) : []) {
    const generations = readdirSync(join(npmCache, key)).filter((name) => /^\d+$/.test(name)).sort()
    for (const generation of generations) {
      const manifest = join(npmCache, key, generation, "node_modules", PLUGIN_PACKAGE, "package.json")
      const version = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version : "?"
      console.log(`[stand] cache ${key}/${generation}: ${version}`)
    }
  }
  const logs = join(box.dir, "data", "opencode", "log")
  for (const file of existsSync(logs) ? readdirSync(logs) : []) {
    if (file === "opencode-yandex-ai-studio.log") continue
    for (const line of readFileSync(join(logs, file), "utf8").split("\n")) {
      if (/plugin|npm/i.test(line) && !/opencode\.(provider|tool|prompt|config|websearch)\./.test(line)) console.log(`  server: ${line.slice(0, 300)}`)
    }
  }
} finally {
  child?.kill("SIGKILL")
  await registry.close()
  studio.close()
  box.cleanup()
}
console.log(`\n[stand] done; the server said:\n${serverOutput.split("\n").slice(-5).join("\n")}`)
