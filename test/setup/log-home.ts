/**
 * The log of the plugin lies in the data directory of OpenCode, which the
 * tests must leave alone: bunfig.toml loads this file before every test and
 * sends the directory to a temporary one. The tests that start the real
 * `opencode` give it a directory of their own on top of this.
 *
 * The file of the real machine is never touched: the directory is made before
 * the first line, and removed when the process ends.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const directory = mkdtempSync(join(tmpdir(), "yandex-ai-studio-test-data-"))
process.env.XDG_DATA_HOME = directory
process.on("exit", () => rmSync(directory, { recursive: true, force: true }))
