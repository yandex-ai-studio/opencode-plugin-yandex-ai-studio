// The log of the server part of the plugin.
//
// A plugin on the Promise API has no supported way to write into the log of
// OpenCode, and the console must not be used for it: its output goes to the
// streams of the OpenCode process, where the first line of stdout is the
// readiness signal of a standalone server. The request for a `ctx.log` is
// https://github.com/anomalyco/opencode/issues/52619; once it exists, this
// module is the only place to change.
//
// Until then the plugin has a log file of its own, next to the one of
// OpenCode, and follows the same rules as OpenCode 2.5.1
// (`packages/util/src/observability/logging.ts` and `packages/util/src/global.ts`):
// - the directory is `XDG_DATA_HOME/opencode/log`, or `~/.local/share/opencode/log`
//   without `XDG_DATA_HOME`;
// - the level comes from `OPENCODE_LOG_LEVEL` (`DEBUG`, `INFO`, `WARN`, `ERROR`),
//   and is `INFO` unless the variable says otherwise;
// - the line is `timestamp=… level=… message="…"` followed by the given fields
//   as `name=value`;
// - the file is only appended to and bounded by dropping its head: about once
//   an hour, when it is over `LOG_MAX_BYTES`, about `LOG_KEEP_BYTES` are left,
//   from the start of a line.
//
// A failure to write is never shown to the user and never breaks the plugin:
// it is only counted (`failures()`), and the window of `/yc-debug` shows the
// file and, when there are such lines, their number.
import { mkdir, open, rmdir, stat, type FileHandle } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type Level = "debug" | "info" | "warn" | "error"

export const LOG_FILE_NAME = "opencode-plugin-yandex-ai-studio.log"
export const LOG_MAX_BYTES = 50 * 1024 * 1024
export const LOG_KEEP_BYTES = 25 * 1024 * 1024
export const LOG_TRIM_INTERVAL_MS = 60 * 60 * 1000
/** A lock older than this belongs to a process that died while trimming. */
export const LOG_TRIM_LOCK_STALE_MS = 5 * 60 * 1000
const TRIM_CHUNK = 64 * 1024

const LEVELS: Record<Uppercase<Level>, number> = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 }

export interface Logger {
  /** The file the lines go to. */
  readonly file: string
  /** The lowest level that is written. */
  readonly level: Uppercase<Level>
  debug(message: string, fields?: Record<string, unknown>): void
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
  /** How many lines could not be written since the start. */
  failures(): number
  /** Writes out the lines that are still waiting; the timer of trimming stops. */
  dispose(): Promise<void>
}

/** `XDG_DATA_HOME/opencode/log`, or `~/.local/share/opencode/log`: the directory of the log of OpenCode. */
export function logDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "log")
}

export function logFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(logDirectory(env), LOG_FILE_NAME)
}

/** The level from `OPENCODE_LOG_LEVEL`, as OpenCode reads it: `INFO` unless it names one. */
export function minimumLevel(env: NodeJS.ProcessEnv = process.env): Uppercase<Level> {
  const value = env.OPENCODE_LOG_LEVEL?.toUpperCase()
  return value === "DEBUG" || value === "WARN" || value === "ERROR" ? value : "INFO"
}

/**
 * One line of the log, in the form OpenCode writes its own: `timestamp=…`,
 * `level=…`, the message in quotes, then the fields as `name=value`. A value
 * that has a space, a quote or an equals sign is quoted; a plain object is
 * written field by field, joined by dots.
 */
export function formatLine(now: Date, level: Uppercase<Level>, message: string, fields: Record<string, unknown> = {}): string {
  const parts = [
    `timestamp=${now.toISOString()}`,
    `level=${level}`,
    `message=${JSON.stringify(message)}`,
    ...flatten("", fields).map(([name, value]) => `${name}=${formatValue(value)}`),
  ]
  return parts.join(" ")
}

function flatten(prefix: string, input: Record<string, unknown>): (readonly [string, unknown])[] {
  return Object.entries(input).flatMap(([key, value]) => {
    const name = prefix ? `${prefix}.${key}` : key
    // A plain object is written field by field; anything else, as one value.
    return isPlain(value) ? flatten(name, value) : [[name, value] as const]
  })
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function formatValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value)
  return /^[^\s="\\]+$/.test(text) ? text : JSON.stringify(text)
}

/**
 * Drops the head of the file so that about `keep` bytes are left, from the
 * start of a line. Several OpenCode processes may do this to the same file
 * at once: the directory `file.trim` is the lock, created atomically. A
 * process that finds the lock skips this round, unless the lock is older than
 * `LOG_TRIM_LOCK_STALE_MS`: then its owner died while trimming.
 */
export async function trimLogFile(
  file: string,
  options: { max?: number; keep?: number; now?: () => number } = {},
): Promise<{ before: number; after: number } | undefined> {
  const max = options.max ?? LOG_MAX_BYTES
  const keep = options.keep ?? LOG_KEEP_BYTES
  const lock = `${file}.trim`
  if (!(await acquireLock(lock, options.now ?? Date.now))) return
  try {
    // A file that was not created yet has nothing to be dropped from.
    const size = (await stat(file).catch(() => undefined))?.size
    if (size === undefined || size <= max) return
    const handle = await open(file, "r+")
    try {
      const start = await lineStart(handle, size - keep)
      // The read cursor stays ahead of the write cursor, so a line appended
      // since the size was read is copied too and nothing is overwritten.
      const buffer = Buffer.alloc(TRIM_CHUNK)
      let read = start
      let written = 0
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, read)
        if (bytesRead === 0) break
        await handle.write(buffer, 0, bytesRead, written)
        read += bytesRead
        written += bytesRead
      }
      await handle.truncate(written)
      return { before: size, after: written }
    } finally {
      await handle.close()
    }
  } finally {
    await rmdir(lock).catch(() => {})
  }
}

async function acquireLock(lock: string, now: () => number): Promise<boolean> {
  try {
    await mkdir(lock)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  const modified = (await stat(lock)).mtimeMs
  if (now() - modified < LOG_TRIM_LOCK_STALE_MS) return false
  await rmdir(lock).catch(() => {})
  return false
}

/** The first byte after the first newline at or beyond `from`; the end of the file when there is none. */
async function lineStart(handle: FileHandle, from: number): Promise<number> {
  const chunk = Buffer.alloc(TRIM_CHUNK)
  let cursor = Math.max(0, from)
  while (true) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, cursor)
    if (bytesRead === 0) return cursor
    const newline = chunk.subarray(0, bytesRead).indexOf(10)
    if (newline !== -1) return cursor + newline + 1
    cursor += bytesRead
  }
}

export interface LoggerOptions {
  /** The file to write; the file of OpenCode's directory unless given. */
  file?: string
  /** The environment the path and the level are read from. */
  env?: NodeJS.ProcessEnv
  /** How often the size of the file is checked; `LOG_TRIM_INTERVAL_MS` unless given, no check when `null`. */
  trimIntervalMs?: number | null
  now?: () => Date
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const file = options.file ?? logFile(options.env)
  const level = minimumLevel(options.env)
  const now = options.now ?? (() => new Date())
  let failures = 0
  let queue: Promise<void> = Promise.resolve()
  // The directory is made before the first line; a later line only appends.
  let directoryReady: Promise<void> | undefined

  const write = (entry: Level, message: string, fields: Record<string, unknown> = {}) => {
    if (LEVELS[entry.toUpperCase() as Uppercase<Level>] < LEVELS[level]) return
    const line = `${formatLine(now(), entry.toUpperCase() as Uppercase<Level>, message, fields)}\n`
    // One line after another, in the order they come; a failure of one line is not retried.
    queue = queue
      .then(async () => {
        directoryReady ??= mkdir(dirname(file), { recursive: true }).then(() => undefined)
        await directoryReady
        await appendLine(file, line)
      })
      .catch(() => {
        // The next line tries to make the directory again.
        directoryReady = undefined
        failures++
      })
    // The queue of this line, apart from the variable: the next line replaces the variable.
    const pending = queue
    writing.add(pending)
    void pending.finally(() => void writing.delete(pending))
  }

  const interval = options.trimIntervalMs === null ? undefined : (options.trimIntervalMs ?? LOG_TRIM_INTERVAL_MS)
  // The log never keeps OpenCode alive.
  const timer =
    interval === undefined
      ? undefined
      : setInterval(() => {
          void trimLogFile(file, { now: () => now().getTime() })
            .then((trimmed) => {
              if (trimmed !== undefined) write("info", "log file trimmed", { bytesBefore: trimmed.before, bytesAfter: trimmed.after })
            })
            .catch(() => {
              failures++
            })
        }, interval)
  timer?.unref()

  return {
    file,
    level,
    debug: (message, fields) => void write("debug", message, fields),
    info: (message, fields) => void write("info", message, fields),
    warn: (message, fields) => void write("warn", message, fields),
    error: (message, fields) => void write("error", message, fields),
    failures: () => failures,
    async dispose() {
      if (timer !== undefined) clearInterval(timer)
      await queue
    },
  }
}

async function appendLine(file: string, line: string): Promise<void> {
  const handle = await open(file, "a")
  try {
    await handle.writeFile(line)
  } finally {
    await handle.close()
  }
}

/** The queues of the lines not written yet, of every logger. */
const writing = new Set<Promise<void>>()

/**
 * Ends when every line that was asked for so far is written or given up:
 * the tests read the file after it.
 */
export async function whenWritten(): Promise<void> {
  while (writing.size > 0) await Promise.all([...writing])
}
