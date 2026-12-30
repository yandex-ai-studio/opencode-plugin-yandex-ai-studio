// Checks of the demonstration copy, started by hand (they run the real
// OpenCode and take about a minute):
//   node_modules/.bin/bun test scripts/demo/demo.test.ts
//
// - every mode is started in a pseudoterminal and the status line is read;
// - the command `demo.sh` itself is started the way a person starts it, and
//   Ctrl+C is sent as the key of the terminal.
import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Terminal } from "@xterm/headless"
import { spawn } from "bun-pty"
import { DESKTOP_VARIABLES, MODES, type Mode, prepare } from "./demo.ts"
import { REPO } from "../../test/integration/opencode-run/helpers.ts"
import { ANALYTICS_DESCRIPTION, ANALYTICS_TITLE, type Tui, USAGE_DESCRIPTION, gone, startTui } from "../../test/integration/tui/helpers.ts"

const COLS = 140
const ROWS = 40

/** The modes that are states of the sign-in: their status line and the window of the sign-in are checked here, not the window of `/yc-debug`. */
const SIGN_IN_MODES: Mode[] = ["failed", "signed-out", "valid", "no-folder"]

describe.skipIf(process.platform !== "linux")("the demonstration copy", () => {
  let demo: Awaited<ReturnType<typeof prepare>>
  let tui: Tui | undefined

  afterEach(async () => {
    await tui?.close()
    demo?.dispose()
  }, 60_000)

  for (const [mode, text, absent] of [
    ["failed", "YC[ERROR]", /YC\[SIGN IN\]|YC\[\d+%\/\d+%\]/],
    ["valid", "YC[29%/35%]", /YC\[ERROR\]|YC\[SIGN IN\]/],
  ] as const) {
    test(`${mode}: ${text} in the status line`, async () => {
      demo = await prepare(mode as Mode)
      tui = startTui(demo.env, demo.project)
      await tui.waitFor(text)
      await Bun.sleep(500)
      expect(tui.lines().some((line) => absent.test(line))).toBe(false)
    }, 60_000)
  }

  test("signed-out: the window of the sign-in speaks of the browser; when the sign-in is not completed in time, YC[SIGN IN] is in the status line", async () => {
    demo = await prepare("signed-out")
    tui = startTui(demo.env, demo.project)
    const window = await tui.waitFor("Yandex AI Studio: sign-in", 40_000)
    expect(window.some((text) => text.includes("A browser is open for you to sign in to Yandex AI"))).toBe(true)
    // The plugin gives up after 5 seconds: the window stays with the reason, and the indicator asks to sign in.
    await tui.waitFor("The sign-in did not happen.", 40_000)
    await tui.waitFor("YC[SIGN IN]", 40_000)
    expect(tui.lines().some((text) => text.includes("YC[AUTH…]"))).toBe(false)
  }, 90_000)

  test("quiet: signed in with a newer version in npm, and the home screen shows nothing of the plugin; the windows say what is switched off", async () => {
    demo = await prepare("quiet")
    tui = startTui(demo.env, demo.project)
    await tui.waitFor("ctrl+p commands", 40_000)
    // Nothing of the sign-in is on the screen to wait for: it is waited for in the log of the plugin.
    await tui.waitForPluginLog(/token refreshed/, 40_000)
    // The toast of the sign-in lives three seconds; neither the quota nor the hint of the update takes its place.
    await gone(tui, "Signed in to Yandex AI Studio")
    await Bun.sleep(3_000)
    expect(tui.lines().some((text) => text.includes("YC["))).toBe(false)
    expect(tui.lines().some((text) => text.includes("has an update"))).toBe(false)
    // The model of the prompt input is the one OpenCode chose: the name of the provider of the plugin is on the screen nowhere.
    expect(tui.lines().some((text) => text.includes("Yandex AI Studio"))).toBe(false)

    // The windows of the quota and of the analytics say why they have nothing to show.
    await tui.runCommand("/yc-usage", USAGE_DESCRIPTION)
    await tui.waitFor("the quota is switched off", 40_000)
    await closeWindow(tui, "Yandex AI Studio: usage")
    await tui.runCommand("/yc-analytics", ANALYTICS_DESCRIPTION)
    await tui.waitFor(/State\s+off: the option analytics/, 40_000)
    await closeWindow(tui, ANALYTICS_TITLE)
    expect(tui.lines().some((text) => text.includes("YC["))).toBe(false)
  }, 180_000)

  test("no-folder: the sign-in ends because the account has no folder; the window of the sign-in stays with the reason, and YC[SIGN IN] is in the status line", async () => {
    demo = await prepare("no-folder")
    tui = startTui(demo.env, demo.project)
    // There is no token without a folder: the sign-in ends, and the window does not go away by itself.
    await tui.waitFor("The account has no subscription with", 40_000)
    await tui.waitFor("Set", 40_000)
    await tui.waitFor("YC[SIGN IN]", 40_000)
    expect(tui.lines().some((text) => text.includes("YC[29%/35%]"))).toBe(false)
  }, 90_000)
})

/** The modes that differ in what the window of `/yc-debug` shows, with the lines each one must have. */
const DEBUG_LINES: [Mode, RegExp[]][] = [
  ["valid", [/Refresh token\s+present/, /Folder name\s+fixtures-folder/]],
  // The names of the folder and of its cloud come from the fake Yandex Cloud.
  ["subscriptions", [/Folder source\s+from the subscription/]],
  ["quota-limit", [/Windows\s+5h 100% · 7d 92%/]],
  ["no-models", [/Total\s+1: 1 from the options, 0 from the API/]],
  // The line is long, and on the terminal of the copy it wraps: the names are looked for one by one.
  [
    "old-config",
    [
      /Ignored\s+options this version does not read:/,
      ...["modelPrefixes", "modelsEndpoint", "usageEndpoint", "authMethod", "profile", "ycBin"].map((name) => new RegExp(`\\b${name}\\b`)),
    ],
  ],
  // The plugin installed as a package: the version OpenCode installed, and the newer version its check found.
  ["update", [/Version\s+0\.0\.1-demo/, /Package\s+opencode-yandex-ai-studio 0\.0\.1-demo/, /Update\s+a newer version is in npm: run \/yc-update/]],
  // The least disturbing configuration: the switches as the options are shown, the quota that is not asked for, and the
  // update that is not looked for, although the registry has a newer version.
  [
    "quiet",
    [
      /analytics\s+false/,
      /updateCheck\s+false/,
      /autologin\s+false/,
      /quota\s+false/,
      /Quota\s+not fetched: the quota is switched off/,
      /defaultModel\s+false/,
      /Default model\s+the model of new sessions is switched off/,
      /Update\s+not looked for: the option updateCheck is off/,
    ],
  ],
]

describe.skipIf(process.platform !== "linux")("the window of /yc-debug in the demonstration copy", () => {
  let demo: Awaited<ReturnType<typeof prepare>>
  let tui: Tui | undefined

  afterEach(async () => {
    await tui?.close()
    demo?.dispose()
  }, 60_000)

  // The list of the modes of the command is kept whole: a mode without a line here is not checked.
  test("every mode that is not a state of the sign-in has its line in the window of /yc-debug", () => {
    const checked = new Set(DEBUG_LINES.map(([mode]) => mode))
    for (const mode of Object.keys(MODES) as Mode[]) {
      if (!SIGN_IN_MODES.includes(mode)) expect(checked.has(mode)).toBe(true)
    }
  })

  for (const [mode, lines] of DEBUG_LINES) {
    test(`${mode}: ${lines.map(String).join(" and ")} in the window of /yc-debug`, async () => {
      demo = await prepare(mode)
      // The section of the plugin itself stands near the end of the window: the terminal is tall enough for it.
      tui = startTui(demo.env, demo.project, ["update", "quiet"].includes(mode) ? { cols: COLS, rows: 60 } : {})
      await tui.waitFor("ctrl+p commands")
      // The folder and the quota are asked for after the start; the window shows them once they came.
      await Bun.sleep(2_000)
      await tui.runCommand("/yc-debug", "Options, token, models and quota")
      await tui.waitFor("Yandex AI Studio: debug")
      for (const line of lines) expect(tui.lines().some((text) => line.test(text))).toBe(true)
    }, 90_000)
  }

  test("update: the newer version is hinted on the home screen alone, and /yc-update installs it", async () => {
    demo = await prepare("update")
    tui = startTui(demo.env, demo.project, { cols: COLS, rows: 60 })
    // The hint is the bottom line of the home screen, once OpenCode's own check found the newer version.
    await tui.waitFor("Yandex AI Studio plugin 0.0.1-demo has an update. Run /yc-update", 40_000)
    // The command: OpenCode installs the newer version and loads the plugin anew from it. The hint goes away as
    // soon as OpenCode starts the install, so the reload is waited for in the log of the plugin, not on the screen.
    await tui.runCommand("/yc-update", "Update the Yandex AI Studio plugin")
    await tui.waitFor("Updating the Yandex AI Studio plugin 0.0.1-demo", 40_000)
    await tui.waitForPluginLog(/plugin loaded.*\bversion=0\.0\.2-demo\b/, 60_000)
    // The server part tells of the reload before the interface part has drawn the screen anew (seen once in three
    // runs of the suite): the screen is waited for, not read at once.
    await gone(tui, "has an update")
    expect(tui.lines().some((text) => text.includes("has an update"))).toBe(false)
    // The plugin runs the newer version now.
    await tui.runCommand("/yc-debug", "Options, token, models and quota")
    await tui.waitFor(/Version\s+0\.0\.2-demo/, 40_000)
    expect(tui.lines().some((text) => /Update\s+none reported by OpenCode/.test(text))).toBe(true)
  }, 120_000)
})

/** Esc closes a window of the plugin: its title goes off the screen. */
async function closeWindow(screen: Tui, title: string) {
  screen.write("\x1b")
  for (let i = 0; i < 30 && screen.lines().some((text) => text.includes(title)); i++) await Bun.sleep(100)
  expect(screen.lines().some((text) => text.includes(title))).toBe(false)
}

/** The command of the demonstration copy in a pseudoterminal, with the screen read as text. */
function startCommand(command: string[]) {
  const term = spawn(command[0]!, command.slice(1), { name: "xterm-256color", cols: COLS, rows: ROWS })
  const screen = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
  term.onData((data: Buffer) => screen.write(data))
  const lines = () =>
    Array.from({ length: ROWS }, (_, y) => screen.buffer.active.getLine(y)!.translateToString().trimEnd()).filter(
      (line) => line.trim() !== "",
    )
  const exited = new Promise<void>((resolve) => term.onExit(() => resolve()))
  return { term, lines, exited }
}

describe.skipIf(process.platform !== "linux")("the demonstration command", () => {
  let t: ReturnType<typeof startCommand> | undefined

  afterEach(async () => {
    t?.term.kill()
    await Bun.sleep(300)
  }, 60_000)

  test("demo.sh failed: YC[ERROR] on the screen, and Ctrl+C removes the temporary directory", async () => {
    const directories = () => Array.from(new Bun.Glob("/tmp/yandex-ai-studio-run-*").scanSync("."))
    const before = new Set(directories())
    t = startCommand(["sh", join(REPO, "scripts", "demo", "demo.sh"), "failed"])
    let shown = false
    for (let i = 0; i < 150 && !shown; i++) {
      await Bun.sleep(200)
      shown = t.lines().some((line) => line.includes("YC[ERROR]"))
    }
    expect(shown).toBe(true)
    // The sentence of the advice is a line of the plugin's own at the bottom of the home screen.
    expect(t.lines().some((line) => line.includes("Yandex AI Studio could not get a token. Run /yc-auth to try again."))).toBe(true)
    // The copy starts without the background service: that one belongs to the OpenCode you work in.
    expect(t.lines().some((line) => /already in use|Server process exited/.test(line))).toBe(false)

    // Ctrl+C as a key of the terminal.
    t.term.write("\x03")
    await Promise.race([
      t.exited,
      Bun.sleep(20_000).then(() => {
        throw new Error("the demonstration copy did not exit after Ctrl+C")
      }),
    ])
    await Bun.sleep(1_000)
    const created = directories().filter((dir) => !before.has(dir))
    expect(created).toEqual([])
  }, 90_000)
})

describe("the browser of the desktop in the demonstration copy", () => {
  test("with DEMO_BROWSER the variables of the graphical session reach the copy; without it they do not", async () => {
    // The mode is read when demo.ts is loaded, so the variable is set for a process of its own.
    // It starts no OpenCode and no browser: only the environment is looked at.
    const probe = [
      'const demo = await import("./demo.ts")',
      'const prepared = await demo.prepare("valid")',
      "prepared.dispose()",
      'process.stdout.write(JSON.stringify({ browser: prepared.env.BROWSER, hasDisplay: "DISPLAY" in prepared.env, hasDataHome: "XDG_DATA_HOME" in prepared.env }))',
    ].join("\n")
    const run = (extra: Record<string, string>) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => DESKTOP_VARIABLES.includes(name)))
      const out = Bun.spawnSync(["sh", "-c", `exec "$1" -e "$2"`, "sh", join(REPO, "node_modules", ".bin", "bun"), probe], {
        cwd: join(REPO, "scripts", "demo"),
        env: { ...env, ...extra },
      })
      return JSON.parse(out.stdout.toString().trim())
    }
    // A display that is surely not on this machine: the copy must pass it through as it is.
    const withDisplay = run({ DEMO_BROWSER: "/usr/bin/xdg-open", DISPLAY: ":4242" })
    expect(withDisplay).toEqual({ browser: "/usr/bin/xdg-open", hasDisplay: true, hasDataHome: true })

    // Without DEMO_BROWSER the browser is the stand-in and the display is not passed: the tests must not reach the desktop.
    const without = run({ DISPLAY: ":4242" })
    expect(without.browser.endsWith("fake-browser.mjs")).toBe(true)
    expect(without.hasDisplay).toBe(false)
  }, 30_000)
})
