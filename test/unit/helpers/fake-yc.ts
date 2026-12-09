/**
 * A fake `yc` for TokenManager tests: every spawn is recorded and the test
 * scripts what the child prints, when it exits and whether it is killed.
 */
import { EventEmitter } from "node:events"
import { mkdtempSync } from "node:fs"
import type { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface YcCall {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv | undefined
  readonly child: FakeChild
}

/** Minimal stand-in for the `spawn` child used by TokenManager. */
export class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  /** Set by `kill()`, the way the real child is marked as killed by a timeout. */
  killed = false
  readonly #timers: ReturnType<typeof setTimeout>[] = []

  kill(): boolean {
    this.killed = true
    this.#clear()
    // The real child emits `close` after it is signalled.
    setImmediate(() => this.emit("close", null))
    return true
  }

  /** `yc` prints to stdout after `delayMs`. */
  stdoutAfter(text: string, delayMs = 0): this {
    return this.after(delayMs, () => this.stdout.emit("data", Buffer.from(text, "utf8")))
  }

  /** `yc` prints to stderr after `delayMs`. */
  stderrAfter(text: string, delayMs = 0): this {
    return this.after(delayMs, () => this.stderr.emit("data", Buffer.from(text, "utf8")))
  }

  /** `yc` exits with `code` after `delayMs`. */
  closeAfter(code: number | null, delayMs = 0): this {
    return this.after(delayMs, () => this.emit("close", code))
  }

  /** The process could not be started (for example ENOENT). */
  failWith(err: Error): this {
    setImmediate(() => this.emit("error", err))
    return this
  }

  /** `yc` opens the browser and waits for the login, then prints the token. */
  interactiveLogin(token: string, loginDelayMs: number): this {
    this.stderrAfter("You are going to be authenticated in the web site that will be opened")
    return this.stdoutAfter(`${token}\n`, loginDelayMs).closeAfter(0, loginDelayMs)
  }

  /** Quiet success: the cached federation session answers at once. */
  succeed(token = "t0ken-quiet-0123456789", delayMs = 0): this {
    return this.stdoutAfter(`${token}\n`, delayMs).closeAfter(0, delayMs)
  }

  private after(delayMs: number, fn: () => void): this {
    this.#timers.push(setTimeout(fn, delayMs))
    return this
  }

  #clear(): void {
    for (const timer of this.#timers) clearTimeout(timer)
  }
}

export function fakeYc(): { spawn: typeof spawn; calls: YcCall[] } {
  const calls: YcCall[] = []
  const fakeSpawn = (command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    const child = new FakeChild()
    calls.push({ command, args: [...args], env: options.env, child })
    return child
  }
  return { spawn: fakeSpawn as unknown as typeof spawn, calls }
}

/** A fresh directory per test file, removed when the file is done. */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}
