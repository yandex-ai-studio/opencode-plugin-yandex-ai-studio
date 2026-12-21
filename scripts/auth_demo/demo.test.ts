// Checks of the demonstration copy, started by hand (they run the real
// OpenCode and take about a minute):
//   node_modules/.bin/bun test scripts/auth_demo/demo.test.ts
//
// - every mode is started in a pseudoterminal and the status line is read;
// - the command `demo.sh` itself is started the way a person starts it, and
//   Ctrl+C is sent as the key of the terminal.
import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Terminal } from "@xterm/headless"
import { spawn } from "bun-pty"
import { type Mode, prepare } from "./demo.ts"
import { REPO } from "../../test/integration/opencode-run/helpers.ts"
import { type Tui, startTui } from "../../test/integration/tui/helpers.ts"

const COLS = 140
const ROWS = 40

describe.skipIf(process.platform !== "linux")("the demonstration copy", () => {
  let demo: ReturnType<typeof prepare>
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
      demo = prepare(mode as Mode)
      tui = startTui(demo.env, demo.project)
      await tui.waitFor(text)
      await Bun.sleep(500)
      expect(tui.lines().some((line) => absent.test(line))).toBe(false)
    }, 60_000)
  }

  test("signed-out: YC[SIGN IN] in the status line, and no longer YC[AUTH…]", async () => {
    demo = prepare("signed-out")
    tui = startTui(demo.env, demo.project)
    await tui.waitFor("YC[SIGN IN]", 40_000)
    expect(tui.lines().some((text) => text.includes("YC[AUTH…]"))).toBe(false)
  }, 90_000)
})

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
    t = startCommand(["sh", join(REPO, "scripts", "auth_demo", "demo.sh"), "failed"])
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
