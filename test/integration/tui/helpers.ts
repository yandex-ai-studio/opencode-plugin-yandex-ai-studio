/**
 * Helpers of the TUI tests: the real `opencode` interface in a pseudoterminal.
 *
 * The same isolated environment and the same fakes as the `opencode run` tests
 * (see `../opencode-run/helpers.ts`), but `opencode` is started with a
 * terminal instead of pipes. Everything it draws goes to a terminal emulator,
 * so the tests read the screen the way a person would.
 *
 * The tests are files by scenario and run side by side, a process per file.
 * Every test has an environment of its own (see `fixture`), so a file must
 * not depend on another one. What the files share is here: the fixture every
 * file makes for its tests and the ways to drive the interface.
 */
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { join } from "node:path"
import { Terminal } from "@xterm/headless"
import { spawn } from "bun-pty"
import { FOLDER, sandbox, startFakeStudio, type RecordedRequest, type ScriptedAnswer } from "../opencode-run/helpers.js"
import { LOG_FILE_NAME, logDirectory } from "../../../src/log.js"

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
  /** Resolves with the lines of the screen once one of them contains `text` or matches it. */
  waitFor(text: string | RegExp, timeoutMs?: number): Promise<string[]>
  /**
   * Resolves with the lines of the log of the server part of the plugin once one of them contains `text` or matches it.
   * The screen does not tell everything the server part did — that the plugin was loaded anew from another version, for one.
   */
  waitForPluginLog(text: string | RegExp, timeoutMs?: number): Promise<string[]>
  /**
   * Types a slash command and submits it. The autocomplete of the interface
   * must show the command first: that is how the test knows the plugin is
   * loaded (`/yc-usage` and `/yc-debug` are commands of the interface part,
   * `/yc-signout` of the server part). The name is then completed with a
   * typed space, which closes the autocomplete, and Enter submits it (seen
   * live in OpenCode 2.5.1). Enter is pressed again when the name stays in
   * the prompt: on a slow runner the interface may lose one (seen in CI on
   * OpenCode 2.7.0). What `beforeSubmit` does is done once the name is typed
   * and the autocomplete shows the command, before the space.
   */
  runCommand(name: string, description: string, beforeSubmit?: () => Promise<void>): Promise<void>
  /** Quits the interface with Ctrl+C, then makes sure the process is gone. */
  close(): Promise<void>
  /**
   * Stops the process of OpenCode at once, without a keystroke: as when it
   * was closed with a window of the plugin open. Ctrl+C would close the
   * window first, and the plugin would learn that the user closed it.
   */
  kill(): Promise<void>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/**
 * The silence on the screen after which `runCommand` presses Enter again: the
 * interface answers within a frame, so a screen that stayed the same this
 * long means the Enter was lost. Three times what a frame takes on a slow
 * runner, as every limit of the tests of the interface.
 */
const ENTER_REPEAT_MS = 1_500

/**
 * The variables that name the display of the desktop. Without them the
 * interface cannot reach the clipboard of the system, so a test that copies
 * never changes what the person at this machine has in the clipboard.
 */
const DISPLAY_VARIABLES = ["DISPLAY", "WAYLAND_DISPLAY"]

/** How many lines of the log of the plugin the message of a failure of the screen tells. */
const PLUGIN_LOG_TAIL = 80
/** A line of the log of the plugin is cut to this length in the message of a failure. */
const PLUGIN_LOG_LINE = 400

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
  /**
   * The end of the log of the server part of the plugin of this interface.
   * The screen alone does not say what came of a command: whether the server
   * part was asked, what it asked for and what it was answered. The lines
   * are read when the test has failed, for the file is gone with the sandbox.
   */
  const pluginLogTail = () => {
    const file = join(logDirectory(env), LOG_FILE_NAME)
    let all: string[]
    try {
      all = readFileSync(file, "utf8").split("\n")
    } catch {
      return `The plugin wrote no log yet (${file}).`
    }
    while (all.at(-1) === "") all.pop()
    const tail = all.slice(-PLUGIN_LOG_TAIL).map((line) => (line.length > PLUGIN_LOG_LINE ? `${line.slice(0, PLUGIN_LOG_LINE)}…` : line))
    return `The last ${tail.length} of ${all.length} lines of the plugin log (${file}):\n${tail.join("\n")}`
  }

    const pluginLog = () => {
      try {
        return readFileSync(join(logDirectory(env), LOG_FILE_NAME), "utf8").split("\n")
      } catch {
        return []
      }
    }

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
    async waitFor(text, timeoutMs = 60_000) {
      const limit = Date.now() + timeoutMs
      // A regular expression tells a line apart from other lines of the screen that hold the same words.
      const shown = (line: string) => (typeof text === "string" ? line.includes(text) : text.test(line))
      while (Date.now() < limit) {
        if (lines().some(shown)) return lines()
        await sleep(100)
      }
      throw new Error(`"${text}" did not appear on the screen within ${timeoutMs} ms:\n${lines().join("\n")}\n${pluginLogTail()}`)
    },
    async waitForPluginLog(text, timeoutMs = 120_000) {
      // What the server part did is in its log before it reaches the screen, and some of it never does: that the
      // plugin was loaded anew from another version, for one. The file is read again and again until a line says so.
      const limit = Date.now() + timeoutMs
      const said = (line: string) => (typeof text === "string" ? line.includes(text) : text.test(line))
      while (Date.now() < limit) {
        const all = pluginLog()
        if (all.some(said)) return all
        await sleep(100)
      }
      throw new Error(`"${text}" was not written to the log of the plugin within ${timeoutMs} ms:\n${pluginLogTail()}`)
    },
    async runCommand(name, description, beforeSubmit) {
      term.write(name)
      await this.waitFor(description)
      await sleep(300)
      await beforeSubmit?.()
      const suggested = () => lines().some((line) => line.includes(description))
      const typed = () => lines().some((line) => line.trimEnd().endsWith(`  ${name}`))
      // The name is completed the way the interface completes it on Enter — the name and a space — but by typing:
      // a space after the name closes the autocomplete, and no Enter is spent on completing the name. Whether an
      // Enter completed the name would have to be read off the screen, and on a loaded runner a frame can be
      // half-drawn or late (seen under load on OpenCode 2.7.0: the name gone for one frame while nothing was
      // submitted, and an Enter that completed the name followed by one meant to submit and repeated).
      term.write(" ")
      // The autocomplete closes with the space within a frame. That it is gone is read twice: a frame can be half-drawn.
      let closedFor = 0
      const closing = Date.now() + 10_000
      while (closedFor < 2 && Date.now() < closing) {
        await sleep(100)
        closedFor = suggested() ? 0 : closedFor + 1
      }
      if (suggested()) throw new Error(`"${name}" was not completed: the autocomplete did not close\n${lines().join("\n")}\n${pluginLogTail()}`)
      // The name stands in the prompt and the autocomplete is closed: Enter submits the command. An Enter can be
      // lost on a loaded runner (seen in CI on OpenCode 2.7.0: the command stayed in the prompt), so Enter is pressed
      // again when the name stays in the prompt for a while. The command runs once the prompt is cleared; that it is
      // cleared is read three times over, for a frame can be half-drawn.
      term.write("\r")
      let pressed = Date.now()
      let clearedFor = 0
      const limit = Date.now() + 30_000
      while (Date.now() < limit) {
        await sleep(100)
        if (!typed()) {
          // The command runs once the prompt is cleared.
          if (++clearedFor >= 3) return
          continue
        }
        clearedFor = 0
        if (Date.now() - pressed >= ENTER_REPEAT_MS) {
          term.write("\r")
          pressed = Date.now()
        }
      }
      throw new Error(`"${name}" was not submitted:\n${lines().join("\n")}\n${pluginLogTail()}`)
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
    async kill() {
      try {
        term.kill("SIGKILL")
      } catch {
        // Already gone.
      }
      await exited
    },
  }
}

// ---- what the files of the tests share ----

/**
 * Every limit of time in these tests is three times what a machine that runs
 * as usual needs. A runner of CI may run slowly for a while, and a slow start
 * is no fault of the plugin: checked live on 25 December 2026 — in one job
 * OpenCode showed nothing for twenty seconds, in the first test of four files,
 * and the next test of each ran as usual.
 *
 * The timeout of a test or of a hook that starts or closes the real
 * interface: starting it takes a few seconds. A test that may take longer
 * passes its own limit the same way: three times what it needs.
 */
export const TEST_TIMEOUT = 90_000

const USAGE = "/v1/api/codex/usage"
export const USAGE_DESCRIPTION = "Show Yandex AI Studio subscription usage and limits"
export const ANALYTICS_DESCRIPTION = "What the plugin sent about the turns on its models"
/** The title of the window of `/yc-analytics`. */
export const ANALYTICS_TITLE = "Yandex AI Studio: analytics"
export const DEBUG_DESCRIPTION = "Options, token, models and quota"
export const SIGNOUT_DESCRIPTION = "Sign out of Yandex AI Studio: revoke its tokens"
/** The description of `/yc-switch-folder`. */
export const SWITCH_FOLDER_DESCRIPTION = "Choose the folder Yandex AI Studio works with"
/** The title of the window of `/yc-switch-folder`. */
export const SWITCH_FOLDER_TITLE = "Yandex AI Studio: switch folder"
/** The description of `/yc-update`. */
export const UPDATE_DESCRIPTION = "Update the Yandex AI Studio plugin"
/** The description of `/yc-auth`. */
export const AUTH_DESCRIPTION = "Sign in to Yandex AI Studio again (the browser)"
export const DEBUG_TITLE = "Yandex AI Studio: debug"
/**
 * Options that make the window of `/yc-debug` as long as on a real setup:
 * every option of the plugin set to its default, next to the addresses of
 * the fake sign-in server the sandbox sets (the lines of the fixtures are
 * long as well: some of them wrap). Nothing but the length of the window
 * changes.
 */
export const MANY_OPTIONS = {
  providerID: "yandex-ai-studio",
  providerName: "Yandex AI Studio",
  modelsCacheMs: 10 * 60 * 1000,
  refreshIntervalMs: 30 * 60 * 1000,
  interactiveTimeoutMs: 300_000,
  tokenTtlMs: 12 * 60 * 60 * 1000,
  safetyMs: 60 * 60 * 1000,
  autologin: true,
}

/** What the footer says while the body of the window scrolls: the rows on view, and how many the body has. */
export interface OnView {
  first: number
  last: number
  total: number
}

/**
 * Where a window of the plugin is on the screen: the rows of its title and
 * of its footer, the rows of its body, and the free rows of the screen above
 * it and below it. The dialog of OpenCode has a padded row of its own above
 * the title, and the window one under the footer: they are not free rows.
 * `title` names the window; `/yc-debug` when none is given.
 */
export function frame(screen: Tui, title: string = DEBUG_TITLE) {
  const rows = screen.rows()
  const first = rows.findIndex((row) => row.includes(title))
  const footer = rows.findIndex((row, index) => index > first && /copy\s+c$/.test(row))
  if (first < 0 || footer < 0) throw new Error(`the window is not on the screen:\n${rows.join("\n")}`)
  // The title, a gap, the body, a gap, the footer.
  return { title: first, footer, rows, body: rows.slice(first + 2, footer - 1), above: first - 1, below: rows.length - footer - 2 }
}

/**
 * The rows of the screen without the bar a scrolling body of a window of
 * the plugin draws at the right edge of its rows. The body of `/yc-debug`
 * is longer than the window at forty rows (the section `Plugin` is the last
 * one that made it so), so a test that reads the rows of the window without
 * minding the layout reads them this way; whether the window is whole on
 * the screen is checked by `debug-layout.test.ts` on a taller terminal.
 */
export const withoutBar = (screen: Tui): string[] => screen.rows().map((row) => row.replace(/█+\s*$/, ""))

/** Reads from the footer which rows of the body are on view; throws when the footer says nothing of the kind. */
export function onView(screen: Tui): OnView | undefined {
  const match = /rows (\d+)–(\d+) of (\d+)/.exec(screen.rows().find((row) => row.includes("scroll ↑/↓")) ?? "")
  return match === null ? undefined : { first: Number(match[1]), last: Number(match[2]), total: Number(match[3]) }
}

/** Waits until the footer names these rows of the body as on view, then tells how many rows the body has. */
export async function showsRows(screen: Tui, first: number, last: number): Promise<number> {
  const limit = Date.now() + 15_000
  while (Date.now() < limit) {
    const view = onView(screen)
    if (view?.first === first && view.last === last) return view.total
    await Bun.sleep(100)
  }
  throw new Error(`the footer does not say that rows ${first}–${last} are on view:\n${screen.rows().join("\n")}`)
}

/** The model of the plugin as the prompt names it: the name, then the provider. */
export const OUR_MODEL_LABEL = "Alice AI LLM Flash Yandex AI Studio"
/**
 * The model the plugin gives to the agents without a model of their own —
 * the model new sessions start on — as the prompt names it: the model of the
 * family the plugin prefers, as the catalogue of the stand-in lists it.
 */
export const DEFAULT_MODEL_LABEL = "DeepSeek V4.1 Flash 1017 Yandex AI Studio"
/** A model of OpenCode itself as the prompt names it. */
export const OPENCODE_MODEL_LABEL = "Muse Ember 1.1 Free OpenCode"

/** Waits until no line of the screen says `text` any more; a toast lives about ten seconds, so what waits for one to go gives longer. */
export async function gone(screen: Tui, text: string, timeoutMs = 30_000): Promise<void> {
  const limit = Date.now() + timeoutMs
  while (screen.lines().some((line) => line.includes(text))) {
    if (Date.now() > limit) throw new Error(`"${text}" is still on the screen:\n${screen.lines().join("\n")}`)
    await Bun.sleep(100)
  }
}

/** Whether a line of the screen says `text` now. */
export const shown = (screen: Tui, text: string) => screen.lines().some((line) => line.includes(text))

/**
 * Opens the window of `/yc-debug` from the prompt and resolves with the lines
 * of the screen once the window has its body. The title is drawn as soon as
 * the window opens, and the body — when the server part has answered. The
 * command is one of the interface part, and it runs on the second Enter, so
 * right after `runCommand` returns the window may be on the screen with no
 * body yet (seen as a failure in a parallel run on four cores). The row
 * `State` is in the body whatever the state of the sign-in.
 */
export async function openDebug(screen: Tui): Promise<string[]> {
  await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
  const limit = Date.now() + 120_000
  while (Date.now() < limit) {
    const lines = screen.lines()
    if (lines.some((line) => /\bState\s{2,}\S/.test(line))) return lines
    await Bun.sleep(100)
  }
  throw new Error(`the window of /yc-debug did not show its body:\n${screen.lines().join("\n")}`)
}

/**
 * Clicks the `text` on the screen with the mouse, at the cell of its first
 * character — or at the column `column` of its row, when it is given — in the
 * last row that carries it: the row under the prompt input is below the line
 * of advice above the input, and the two may carry the same indicator.
 * OpenCode asks the terminal for mouse events itself (`tui.mouse`, on by
 * default), so the terminal reports a press and a release in the SGR
 * encoding, with one-based coordinates.
 *
 * The row is clicked once it stays the same in two readings in a row. The
 * row under the prompt input is laid out anew when the session changes its
 * state: while the model answers, the place before the indicator is taken
 * by the spinner and the hint to interrupt, and once the answer is over —
 * by the label of the working directory, which grows to take all the room
 * and opens the menu of the directory on a click. A click aimed by a
 * reading of the earlier layout lands on that label (seen on `latest`:
 * the click after the answer of the model opened the menu of the directory
 * instead of the window of `/yc-usage`).
 */
export async function click(screen: Tui, text: string, column?: number): Promise<void> {
  const found = () => {
    const rows = screen.rows()
    let y = rows.length - 1
    while (y >= 0 && !rows[y]!.includes(text)) y--
    if (y < 0) throw new Error(`"${text}" is not on the screen to click:\n${rows.join("\n")}`)
    return { rows, y }
  }
  let { rows, y } = found()
  // Up to ten seconds for the row to stay the same in two readings in a row;
  // the click is aimed by the last reading either way.
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100)
    const next = found()
    const stable = next.y === y && next.rows[next.y] === rows[y]
    rows = next.rows
    y = next.y
    if (stable) break
  }
  const x = column ?? rows[y]!.indexOf(text)
  screen.write(`\x1b[<0;${x + 1};${y + 1}M`)
  screen.write(`\x1b[<0;${x + 1};${y + 1}m`)
}

/**
 * Waits until one of the texts is on the screen, and tells which: what is
 * waited for may come in more than one shape, and on a slow runner the shape
 * is not to be guessed by a pause.
 */
export async function either(screen: Tui, texts: readonly string[], timeoutMs = 60_000): Promise<string> {
  const limit = Date.now() + timeoutMs
  while (Date.now() < limit) {
    const found = texts.find((text) => shown(screen, text))
    if (found !== undefined) return found
    await Bun.sleep(100)
  }
  throw new Error(`none of ${texts.join(", ")} appeared on the screen within ${timeoutMs} ms:\n${screen.lines().join("\n")}`)
}

/**
 * Chooses the model of the prompt through the command of OpenCode `/models`:
 * the dialog of the models opens, `query` narrows the list down, and the
 * first of what is left — `label` names it — is chosen. The choice holds for
 * the screen that is on: new sessions on the home screen, this one inside a
 * session.
 */
export async function chooseModel(screen: Tui, query: string, label: string): Promise<void> {
  screen.write("/models")
  await screen.waitFor("Switch model")
  await Bun.sleep(300)
  // Enter on the suggestion of a command of the interface runs it at once (checked in the real interface and in the
  // source of OpenCode), so the dialog of the models opens on the first Enter. `runCommand` presses Enter twice,
  // and the second one would choose the highlighted model in the dialog.
  screen.write("\r")
  await screen.waitFor("Search models")
  screen.write(query)
  // The narrowed list names the model with its provider; the prompt names it the same way.
  await screen.waitFor(label)
  await Bun.sleep(300)
  screen.write("\r")
  // A model with variants asks which one right after the choice, and is
  // chosen only after the answer; a model without variants is chosen at once,
  // which the prompt says. Either is waited for, whichever comes first: how
  // long the dialog takes to open is not guessed.
  if ((await either(screen, ["Select variant", `Build · ${label}`])) === "Select variant") {
    await Bun.sleep(300)
    screen.write("\r")
  }
  await gone(screen, "Search models")
  await gone(screen, "Select variant")
  // The prompt of the session names the model chosen.
  await screen.waitFor(`Build · ${label}`)
}

/**
 * Stops a request the session keeps retrying: its model is one of OpenCode's
 * own, which the network of the test does not reach. Esc has to be pressed
 * twice while OpenCode asks for the second one. The message that was not
 * answered is put back into the prompt input, and it is removed from there.
 *
 * What is waited for is read off the screen until it holds; it is not guessed
 * by a pause (seen live in OpenCode 2.5.1). Right after the message is sent the
 * request may still be on its first attempt, with nothing on the screen yet,
 * so the retrying is waited for first. Right after the first Esc the footer
 * stops offering to interrupt for a moment while the request goes on, so the
 * request counts as stopped only once nothing of it has been on the screen
 * for `REQUEST_GONE_MS`.
 */
export async function interrupt(screen: Tui, message: string): Promise<void> {
  const retrying = () => screen.lines().some((line) => /Retrying in \d+s/.test(line))
  const interruptible = () => screen.lines().some((line) => /\besc\s+interrupt\b/.test(line))
  const onItsWay = () => retrying() || interruptible()
  const limit = Date.now() + 45_000
  while (!retrying() && Date.now() < limit) await Bun.sleep(100)
  while (onItsWay() && Date.now() < limit) {
    screen.write("\x1b")
    await Bun.sleep(300)
    screen.write("\x1b")
    for (let goneSince = Date.now(); onItsWay() || Date.now() - goneSince < REQUEST_GONE_MS; ) {
      if (onItsWay()) goneSince = Date.now()
      if (Date.now() > limit) break
      await Bun.sleep(100)
    }
  }
  if (onItsWay()) throw new Error(`the request is still on its way:\n${screen.lines().join("\n")}`)
  // The message that was not answered is back in the prompt input; it is removed from there.
  screen.write("\x7f".repeat(message.length))
  const inTheInput = () => promptInput(screen).some((row) => new RegExp(`^\\s*┃\\s+${message}(\\s|$)`).test(row))
  const cleared = Date.now() + 15_000
  while (inTheInput() && Date.now() < cleared) await Bun.sleep(100)
  if (inTheInput()) throw new Error(`the message is still in the prompt input:\n${screen.lines().join("\n")}`)
}

/** How long nothing of a request must be off the screen for `interrupt` to count it stopped. */
const REQUEST_GONE_MS = 500

/**
 * The rows of the prompt input: the framed rows right above the bottom border
 * of the input. A message that waits for its answer is framed the same way in
 * the box of the session, so the frame alone does not tell the two apart; the
 * rows of the input are the framed ones that have the border right below.
 */
function promptInput(screen: Tui): string[] {
  const rows = screen.rows()
  const border = rows.findIndex((row) => /^\s*╹▀/.test(row))
  const input: string[] = []
  for (let row = border - 1; row >= 0 && /^\s*┃/.test(rows[row]); row--) input.unshift(rows[row])
  return input
}

/** Starts a session from the home screen with the message `text`, and waits until the message is in the session. */
export async function startSession(screen: Tui, text = "hello"): Promise<void> {
  screen.write(text)
  await Bun.sleep(300)
  screen.write("\r")
  await Bun.sleep(300)
  screen.write("\r")
  // The message stands in the box of the messages of the session, with whatever OpenCode writes to the
  // right of it on the same row. (The title of the session is not waited for: a model that answers at
  // once gives the session the name of the answer.)
  const inTheBox = () => screen.lines().some((line) => new RegExp(`^\\s*┃\\s+${text}(\\s|$)`).test(line))
  const limit = Date.now() + 60_000
  while (!inTheBox() && Date.now() < limit) await Bun.sleep(100)
  if (!inTheBox()) throw new Error(`the message is not in a session:\n${screen.lines().join("\n")}`)
}

// ---- the fixture ----

type FakeStudio = ReturnType<typeof startFakeStudio>
type Sandbox = ReturnType<typeof sandbox>

/**
 * What a file of the TUI tests has for each of its tests. A file makes one
 * for its `describe` and gives `prepare` and `close` to its hooks.
 *
 * Every test gets a fake AI Studio and a sandbox of its own (with the fake
 * sign-in server and the stand-in for the browser that the sandbox starts),
 * and nothing is shared between tests, be they in one file or in files
 * running side by side: the configuration, the data and the home directory
 * of OpenCode, its temporary directory with the lock file of the token
 * refresh, the ports of the fakes and the environment variables are the
 * test's own. The interface a test started is closed by `close`, whatever
 * way it was started.
 */
export interface Fixture {
  /** The fake AI Studio of the current test; `requests` are those the plugin made. */
  readonly studio: FakeStudio
  /** The fake sign-in server of the current test, started by its sandbox; `requests` are those the plugin made. */
  readonly oauth: Sandbox["signIn"]
  /** The sandbox of the current test: the configuration and the data of OpenCode of this test alone. */
  readonly box: Sandbox
  /**
   * For `beforeEach`: the fakes and the sandbox of the next test. With
   * `package` the sandbox configures the plugin as that package, which the
   * test then installs with `box.installPlugin` — the plugin from npm, not
   * from this repository.
   */
  prepare(setup?: { package?: string }): void
  /** For `afterEach`: closes the interface the test started, then the fakes and the sandbox. */
  close(): Promise<void>
  /**
   * Starts the interface with the plugin signed in and waits for the home
   * screen: the browser is the stand-in of the sandbox, and it signs in at
   * once. `usage` replaces the answer about the quota, `pluginOptions` and
   * `size` go to the plugin and to the terminal, `script` holds the
   * answers the fake Resource Manager gives before its fixtures, and
   * `answers` replaces the answer of a path for good (see `startFakeStudio`).
   */
  openTui(
    usage?: Record<string, unknown>,
    pluginOptions?: Record<string, unknown>,
    size?: Size,
    script?: Record<string, ScriptedAnswer[]>,
    answers?: Record<string, (request: RecordedRequest) => Response | Promise<Response>>,
  ): Promise<Tui>
  /**
   * Starts the interface with the sign-in pointed at the fake sign-in
   * server of the sandbox and waits for the home screen: the browser is the
   * stand-in started through `BROWSER`. `browser` says what the stand-in
   * does, `options` are options of the plugin.
   */
  open(browser?: Record<string, string>, options?: Record<string, unknown>): Promise<Tui>
  /**
   * Starts the interface with an environment of the test's own and waits for
   * nothing. The options of the plugin are the test's to set before, with
   * `box.setOptions`.
   */
  start(env: Record<string, string | undefined>, size?: Size): Tui
}

/**
 * The token the plugin of the test signed in with: the one its requests to
 * AI Studio carry. Throws when no request with a token was made yet.
 */
export function accessToken(fx: Fixture): string {
  const authorization = fx.studio.requests.find((request) => request.headers.authorization !== undefined)?.headers.authorization
  if (authorization === undefined) throw new Error("the plugin made no request with a token yet")
  return authorization.replace(/^Bearer /, "")
}

export function fixture(): Fixture {
  let studio: FakeStudio
  let box: Sandbox
  let tui: Tui | undefined
  /** Starts the interface and waits for the home screen: the home screen with its status line means the interface is up. */
  const startAtHome = async (env: Record<string, string | undefined>, size: Size = {}) => {
    tui = startTui(box.env(env), box.dir, size)
    await tui.waitFor("ctrl+p commands")
    return tui
  }
  /** The options of the plugin of a test: the fake AI Studio, the fake Yandex Cloud and the fake sign-in server of the sandbox. */
  const pointedAtFakes = (options: Record<string, unknown>) =>
    box.setOptions({ baseURL: studio.baseURL, yandexCloudEndpoint: studio.cloudEndpoint, folderId: FOLDER, ...options })
  return {
    get studio() {
      return studio
    },
    get oauth() {
      return box.signIn
    },
    get box() {
      return box
    },
    prepare: (setup: { package?: string } = {}) => {
      studio = startFakeStudio()
      box = sandbox(setup.package === undefined ? {} : { package: setup.package })
    },
    close: async () => {
      await tui?.close()
      tui = undefined
      studio.close()
      box.cleanup()
    },
    openTui: async (usage, pluginOptions = {}, size = {}, script = {}, answers = {}) => {
      if (usage !== undefined || Object.keys(script).length > 0 || Object.keys(answers).length > 0) {
        studio.close()
        studio = startFakeStudio(script, { ...(usage === undefined ? {} : { [USAGE]: () => Response.json(usage) }), ...answers })
      }
      pointedAtFakes(pluginOptions)
      return startAtHome({}, size)
    },
    open: async (browser = {}, options = {}) => {
      // The names of the folder and of its cloud are asked of the fake Yandex Cloud, with the token of this sign-in.
      pointedAtFakes(options)
      return startAtHome(browser)
    },
    start: (env, size = {}) => {
      tui = startTui(box.env(env), box.dir, size)
      return tui
    },
  }
}

/**
 * Unloads the directory of the interface at once. OpenCode does the same by
 * itself to a directory without session activity for an hour, but looks for
 * such directories only once a minute. After the unloading the first request
 * from the interface part of the plugin arrives before the server part of the
 * directory is loaded again.
 *
 * The standalone interface starts its own server (`opencode serve --stdio
 * --port 0`, working in the directory of the interface), makes up a password
 * for it and speaks to it over HTTP. The password and the port are read from
 * the server process (`/proc`, so Linux only), and the server is asked to
 * unload the directory by its debug route `DELETE /api/debug/location`. The
 * route answers before the directory is sure to stay unloaded: a request
 * that is on its way loads it again, so the server is asked until the
 * directory has stayed unloaded for `UNLOADED_QUIET_MS`. All of it is
 * internals of OpenCode 2.5.1 seen live: an OpenCode without them makes a
 * test fail here, instead of passing without the directory having been
 * unloaded. The servers of other windows of the person work in other
 * directories and are left alone.
 */
export async function unloadLocation(directory: string): Promise<void> {
  const server = processes(["serve", "--stdio"]).find((pid) => workingDirectoryOf(pid) === directory)
  if (server === undefined) throw new Error(`the server of the interface that works in ${directory} is not found`)
  const password: string | undefined = environmentOf(server).OPENCODE_PASSWORD
  const address = listeningAddressOf(server)
  if (password === undefined || address === undefined) {
    throw new Error("the server of the interface has no password in its environment or no port it listens on, as in OpenCode 2.5.1")
  }
  // The password is the secret of the interface: it goes to its server alone, and to no message.
  const headers = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
  const locations = `http://${address}/api/debug/location`
  const unload = () => fetch(`${locations}?location[directory]=${encodeURIComponent(directory)}`, { method: "DELETE", headers })
  const isLoaded = async () => {
    const listed = await fetch(locations, { headers })
    if (listed.status !== 200) throw new Error(`the server did not tell which directories it has loaded: ${listed.status}`)
    const body: unknown = await listed.json()
    return Array.isArray(body) && body.some((location) => (location as { directory?: string }).directory === directory)
  }
  const limit = Date.now() + 15_000
  for (let absentSince: number | undefined; ; ) {
    const unloaded = await unload()
    if (unloaded.status !== 204) throw new Error(`the server did not unload ${directory}: the route answered ${unloaded.status}`)
    absentSince = (await isLoaded()) ? undefined : (absentSince ?? Date.now())
    if (absentSince !== undefined && Date.now() - absentSince >= UNLOADED_QUIET_MS) return
    if (Date.now() > limit) throw new Error(`the server did not keep ${directory} unloaded for ${UNLOADED_QUIET_MS} ms: something loads it again`)
    await sleep(50)
  }
}

/** How long the server must list a directory as not loaded for `unloadLocation` to return. */
const UNLOADED_QUIET_MS = 500

/** Reads a file under `/proc`, or `undefined` when it cannot be read: the process is gone or belongs to someone else. */
function readOf(pid: number | string, what: string): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/${what}`, "utf8")
  } catch {
    return undefined
  }
}

/** The target of a link under `/proc` (the working directory of a process, what a descriptor is open on), or `undefined` as with `readOf`. */
function linkOf(pid: number | string, what: string): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/${what}`)
  } catch {
    return undefined
  }
}

/** The processes whose command line has every one of the words. */
function processes(words: string[]): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .flatMap((pid) => {
      const command = readOf(pid, "cmdline")
      return command !== undefined && words.every((word) => command.includes(word)) ? [Number(pid)] : []
    })
}

function workingDirectoryOf(pid: number): string | undefined {
  return linkOf(pid, "cwd")
}

/** The environment a process was started with. */
function environmentOf(pid: number): Record<string, string> {
  return Object.fromEntries(
    (readOf(pid, "environ") ?? "")
      .split("\0")
      .filter((pair) => pair.includes("="))
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
  )
}

/** Where the process listens over TCP, as `host:port`; a socket of IPv4 is preferred to one of IPv6. */
function listeningAddressOf(pid: number): string | undefined {
  const sockets: string[] = []
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      const inode = /^socket:\[(\d+)\]$/.exec(linkOf(`${pid}/fd`, fd) ?? "")
      if (inode !== null) sockets.push(inode[1])
    }
  } catch {
    return undefined
  }
  for (const [table, host] of [
    ["net/tcp", "127.0.0.1"],
    ["net/tcp6", "[::1]"],
  ] as const) {
    // A row of a table names, among other things, the local address (`hex-address:hex-port`), the
    // state (0A is listening) and the inode of the socket; `sl`, the first column, is not used.
    const listening = (readOf(pid, table) ?? "")
      .split("\n")
      .slice(1)
      .map((row) => row.trim().split(/\s+/))
      .filter((columns) => columns[3] === "0A" && sockets.includes(columns[9]))
    if (listening.length > 0) return `${host}:${parseInt(listening[0][1].split(":")[1], 16)}`
  }
  return undefined
}
