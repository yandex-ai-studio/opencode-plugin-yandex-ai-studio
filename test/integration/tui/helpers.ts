/**
 * Helpers of the TUI tests: the real `opencode` interface in a pseudoterminal.
 *
 * The same isolated environment and the same fakes as the `opencode run` tests
 * (see `../opencode-run/helpers.ts`), but `opencode` is started with a
 * terminal instead of pipes. Everything it draws goes to a terminal emulator,
 * so the tests read the screen the way a person would.
 */
import { spawnSync } from "node:child_process"
import { Terminal } from "@xterm/headless"
import { spawn } from "bun-pty"

export const COLS = 140
export const ROWS = 40

/** True when the tests can start: the real `opencode` is installed. Checked on Linux only, like the `opencode run` tests. */
export const CAN_RUN: boolean =
  process.platform === "linux" && spawnSync("opencode", ["--version"], { stdio: "ignore" }).error === undefined

/** The size of the terminal of a test; the defaults are `COLS` and `ROWS`. */
export interface Size {
  cols?: number
  rows?: number
}

export interface Tui {
  /** Sends keystrokes to the interface. */
  write(data: string): void
  /** The non-empty lines of the screen, top to bottom, without trailing spaces. */
  lines(): string[]
  /** Every row of the screen, top to bottom, the empty ones too, without trailing spaces. */
  rows(): string[]
  /** Changes the size of the terminal, as resizing the window of the terminal does. */
  resize(size: Size): void
  /** The texts the interface has put into the clipboard, in order. */
  copied(): string[]
  /** Resolves with the lines of the screen once one of them contains `text`. */
  waitFor(text: string, timeoutMs?: number): Promise<string[]>
  /**
   * Types a slash command and submits it. The first Enter accepts the
   * autocomplete suggestion, the second one submits the prompt.
   */
  runCommand(name: string, description: string): Promise<void>
  /** Quits the interface with Ctrl+C, then makes sure the process is gone. */
  close(): Promise<void>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The variables that name the display of the desktop. Without them the
 * interface cannot reach the clipboard of the system, so a test that copies
 * never changes what the person at this machine has in the clipboard.
 */
const DISPLAY_VARIABLES = ["DISPLAY", "WAYLAND_DISPLAY"]

export function startTui(env: NodeJS.ProcessEnv, cwd: string, size: Size = {}): Tui {
  const cols = size.cols ?? COLS
  const rows = size.rows ?? ROWS
  const term = spawn("opencode", ["--standalone"], {
    name: "xterm-256color",
    cols,
    rows,
    cwd,
    env: Object.fromEntries(
      Object.entries(env).filter(([key, value]) => value !== undefined && !DISPLAY_VARIABLES.includes(key)),
    ) as Record<string, string>,
  })
  const screen = new Terminal({ cols, rows, allowProposedApi: true })
  // The interface copies to the clipboard of the system through the terminal (OSC 52).
  const clipboard: string[] = []
  screen.parser.registerOscHandler(52, (data) => {
    const encoded = data.slice(data.indexOf(";") + 1)
    if (encoded !== "") clipboard.push(Buffer.from(encoded, "base64").toString("utf8"))
    return true
  })
  const exited = new Promise<void>((resolve) => term.onExit(() => resolve()))
  term.onData((data) => screen.write(data))

  const everyRow = () =>
    Array.from({ length: screen.rows }, (_, y) => screen.buffer.active.getLine(y)!.translateToString().trimEnd())
  const lines = () => everyRow().filter((line) => line.trim() !== "")

  return {
    write: (data) => term.write(data),
    lines,
    rows: everyRow,
    copied: () => clipboard,
    resize: (to) => {
      const next = { cols: to.cols ?? screen.cols, rows: to.rows ?? screen.rows }
      term.resize(next.cols, next.rows)
      screen.resize(next.cols, next.rows)
    },
    async waitFor(text, timeoutMs = 20_000) {
      const limit = Date.now() + timeoutMs
      while (Date.now() < limit) {
        if (lines().some((line) => line.includes(text))) return lines()
        await sleep(100)
      }
      throw new Error(`"${text}" did not appear on the screen within ${timeoutMs} ms:\n${lines().join("\n")}`)
    },
    async runCommand(name, description) {
      term.write(name)
      await this.waitFor(description)
      await sleep(300)
      term.write("\r")
      await sleep(500)
      term.write("\r")
      // The command runs once the prompt is cleared.
      const limit = Date.now() + 10_000
      while (Date.now() < limit) {
        if (!lines().some((line) => line.trimEnd().endsWith(`  ${name}`))) return
        await sleep(100)
      }
      throw new Error(`"${name}" was not submitted:\n${lines().join("\n")}`)
    },
    async close() {
      for (let attempt = 0; attempt < 2; attempt++) {
        term.write("\x03")
        await sleep(300)
      }
      await Promise.race([exited, sleep(3000)])
      try {
        term.kill()
      } catch {
        // Already gone.
      }
    },
  }
}
