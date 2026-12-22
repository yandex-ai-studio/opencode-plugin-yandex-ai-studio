import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLogger, formatLine, LOG_FILE_NAME, logDirectory, logFile, minimumLevel, trimLogFile } from "../../src/log.js"

const NOW = new Date(Date.UTC(2026, 11, 21, 12, 30, 15, 123))

describe("the log of the plugin", () => {
  const directories: string[] = []
  const temporary = () => {
    const dir = mkdtempSync(join(tmpdir(), "yandex-ai-studio-log-"))
    directories.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  describe("the file and the level, as OpenCode names them", () => {
    test("the file lies in the directory of the log of OpenCode", () => {
      // The directory of the log of OpenCode; the separators are those of the system.
      expect(logFile({ XDG_DATA_HOME: "/data" })).toBe(join("/data", "opencode", "log", LOG_FILE_NAME))
      // The environment of the test process (sent to a temporary directory by test/setup/log-home.ts).
      expect(logFile()).toBe(join(process.env.XDG_DATA_HOME ?? "", "opencode", "log", LOG_FILE_NAME))
    })

    test("the level comes from OPENCODE_LOG_LEVEL and is INFO unless it names one", () => {
      expect(minimumLevel({})).toBe("INFO")
      expect(minimumLevel({ OPENCODE_LOG_LEVEL: "debug" })).toBe("DEBUG")
      expect(minimumLevel({ OPENCODE_LOG_LEVEL: "warn" })).toBe("WARN")
      expect(minimumLevel({ OPENCODE_LOG_LEVEL: "ERROR" })).toBe("ERROR")
      expect(minimumLevel({ OPENCODE_LOG_LEVEL: "verbose" })).toBe("INFO")
      expect(minimumLevel({ OPENCODE_LOG_LEVEL: "" })).toBe("INFO")
    })
  })

  describe("a line", () => {
    test("has the form of a line of OpenCode: timestamp, level, message in quotes, then the fields", () => {
      expect(formatLine(NOW, "WARN", "the listing is switched off")).toBe(
        'timestamp=2026-12-21T12:30:15.123Z level=WARN message="the listing is switched off"',
      )
      expect(formatLine(NOW, "INFO", "token refreshed", { expiresAt: 1_800_000_000_000, attempt: 2 })).toBe(
        'timestamp=2026-12-21T12:30:15.123Z level=INFO message="token refreshed" expiresAt=1800000000000 attempt=2',
      )
    })

    test("writes a plain object field by field, and everything else as one value", () => {
      expect(formatLine(NOW, "ERROR", "failed", { error: { message: "is away", status: 500 }, ids: ["a", "b"], reason: null })).toBe(
        'timestamp=2026-12-21T12:30:15.123Z level=ERROR message="failed" error.message="is away" error.status=500 ids="[\\"a\\",\\"b\\"]" reason=null',
      )
    })

    test("quotes a value that has a space, a quote or an equals sign", () => {
      expect(formatLine(NOW, "INFO", "x", { plain: "abc-1_2", spaced: "two words", quoted: 'say "hi"', equals: "a=b", empty: "" })).toBe(
        'timestamp=2026-12-21T12:30:15.123Z level=INFO message="x" plain=abc-1_2 spaced="two words" quoted="say \\"hi\\"" equals="a=b" empty=""',
      )
    })
  })

  describe("the logger", () => {
    test("writes the lines to the file one after another, in order", async () => {
      const file = join(temporary(), "log", LOG_FILE_NAME)
      const logger = createLogger({ file, env: {}, now: () => NOW })
      logger.info("token refreshed", { expiresAt: 1 })
      logger.warn("the listing is switched off")
      await logger.dispose()
      expect(readFileSync(file, "utf8")).toBe(
        'timestamp=2026-12-21T12:30:15.123Z level=INFO message="token refreshed" expiresAt=1\n' +
          'timestamp=2026-12-21T12:30:15.123Z level=WARN message="the listing is switched off"\n',
      )
      expect(logger.failures()).toBe(0)
    })

    test("does not write what is below the level", async () => {
      const file = join(temporary(), LOG_FILE_NAME)
      const logger = createLogger({ file, env: { OPENCODE_LOG_LEVEL: "warn" }, now: () => NOW })
      expect(logger.level).toBe("WARN")
      logger.debug("a")
      logger.info("b")
      logger.warn("c")
      logger.error("d")
      await logger.dispose()
      expect(readFileSync(file, "utf8").trim().split("\n")).toEqual([
        'timestamp=2026-12-21T12:30:15.123Z level=WARN message="c"',
        'timestamp=2026-12-21T12:30:15.123Z level=ERROR message="d"',
      ])
    })

    test("takes the file and the level from the environment when they are not given", () => {
      const logger = createLogger({ env: { XDG_DATA_HOME: "/data", OPENCODE_LOG_LEVEL: "debug" }, trimIntervalMs: null })
      expect(logger.file).toBe(join("/data", "opencode", "log", LOG_FILE_NAME))
      expect(logger.level).toBe("DEBUG")
    })

    test("a line that cannot be written is counted, and the logger goes on", async () => {
      const dir = temporary()
      // A file in the place of the directory: nothing can be created under it.
      const notDirectory = join(dir, "file")
      writeFileSync(notDirectory, "not a directory")
      const logger = createLogger({ file: join(notDirectory, LOG_FILE_NAME), env: {}, now: () => NOW })
      logger.error("first")
      logger.error("second")
      await logger.dispose()
      expect(logger.failures()).toBe(2)
      expect(statSync(notDirectory).size).toBe("not a directory".length)
    })

  })

  describe("the bound of the file", () => {
    const line = (index: number) => `${String(index).padStart(6, "0")} ${"x".repeat(56)}\n` // 64 bytes a line
    const fill = (file: string, lines: number) => writeFileSync(file, Array.from({ length: lines }, (_, i) => line(i)).join(""))

    test("a file over the bound loses its head: about the kept bytes are left, from the start of a line", async () => {
      const file = join(temporary(), LOG_FILE_NAME)
      fill(file, 1000) // 64 000 bytes
      // The result tells the sizes, for the log to say that its file was trimmed.
      expect(await trimLogFile(file, { max: 50_000, keep: 25_000 })).toEqual({ before: 64_000, after: 390 * 64 })
      const text = readFileSync(file, "utf8")
      // 25 000 bytes is not a whole number of lines: the first whole line after them is kept.
      expect(text.length).toBe(390 * 64)
      expect(text.startsWith(`${"000610"} `)).toBe(true)
      expect(text.endsWith(`${"000999"} ${"x".repeat(56)}\n`)).toBe(true)
    })

    test("a file within the bound is not touched", async () => {
      const file = join(temporary(), LOG_FILE_NAME)
      fill(file, 10)
      const before = statSync(file).mtimeMs
      await trimLogFile(file, { max: 50_000, keep: 25_000 })
      expect(statSync(file).size).toBe(640)
      expect(statSync(file).mtimeMs).toBe(before)
      // Nothing was trimmed, so there is nothing to report.
      // And no lock is left behind.
      expect(() => statSync(`${file}.trim`)).toThrow()
    })

    test("skips the round while another process holds the lock, and takes a lock of a dead process away", async () => {
      const file = join(temporary(), LOG_FILE_NAME)
      fill(file, 1000)
      const lock = `${file}.trim`
      mkdirSync(lock)
      const fresh = Date.now()
      await trimLogFile(file, { max: 50_000, keep: 25_000, now: () => fresh })
      expect(statSync(file).size).toBe(64_000)
      expect(statSync(lock).isDirectory()).toBe(true)

      // The lock is older than the stale bound: its owner died while trimming.
      const old = new Date(Date.now() - 10 * 60 * 1000)
      utimesSync(lock, old, old)
      await trimLogFile(file, { max: 50_000, keep: 25_000 })
      // This round is skipped as well; the next one has a free way.
      expect(statSync(file).size).toBe(64_000)
      expect(() => statSync(lock)).toThrow()
      await trimLogFile(file, { max: 50_000, keep: 25_000 })
      expect(statSync(file).size).toBe(390 * 64)
    })

    test("a line appended at the time of the trimming is kept", async () => {
      const file = join(temporary(), LOG_FILE_NAME)
      // A file big enough for the copying to take several chunks: the line arrives in the middle of it.
      const lines = 200_000
      fill(file, lines)
      const last = String(lines - 1).padStart(6, "0")
      const trimming = trimLogFile(file, { max: 10_000_000, keep: 6_000_000 })
      await Bun.sleep(1)
      writeFileSync(file, "appended meanwhile\n", { flag: "a" })
      await trimming
      const text = readFileSync(file, "utf8")
      expect(text.endsWith(`${last} ${"x".repeat(56)}\nappended meanwhile\n`)).toBe(true)
      // And the head was dropped from the start of a line.
      expect(text.slice(0, 7)).toMatch(/^\d{6} $/)
    })

    test("a file that is not there is left alone: the next line creates it", async () => {
      const file = join(temporary(), LOG_FILE_NAME)
      await trimLogFile(file)
      expect(() => statSync(file)).toThrow()
    })
  })
})
