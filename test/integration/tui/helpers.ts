/**
 * Helpers of the TUI tests: the real `opencode` interface in a pseudoterminal.
 *
 * The same isolated environment and the same fakes as the `opencode run` tests
 * (see `../opencode-run/helpers.ts`), but `opencode` is started with a
 * terminal instead of pipes. Everything it draws goes to a terminal emulator,
 * so the tests read the screen the way a person would.
 */
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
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
   * Types a slash command and submits it: the first Enter runs a command of
   * the interface part (`/yc-usage`) and only completes the name of a command
   * of the server part (`/yc-signout`), which the second Enter submits (seen
   * live in OpenCode 2.5.1). What `beforeSubmit` does is done once the name
   * is typed and the autocomplete shows the command, before the first Enter.
   */
  runCommand(name: string, description: string, beforeSubmit?: () => Promise<void>): Promise<void>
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
    async runCommand(name, description, beforeSubmit) {
      term.write(name)
      await this.waitFor(description)
      await sleep(300)
      await beforeSubmit?.()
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
  const limit = Date.now() + 5_000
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
