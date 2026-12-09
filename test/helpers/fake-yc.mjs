#!/usr/bin/env node
// A stand-in for the Yandex Cloud CLI, started the way the plugin starts the
// real one (as an executable, without a shell).
//
//   yc config get folder-id              → prints $FAKE_YC_FOLDER (empty by default)
//   yc iam create-token [--profile X]    → prints $FAKE_YC_TOKEN
//
// Every call is appended as a JSON line to $FAKE_YC_LOG when the variable is set.
import { appendFileSync } from "node:fs"

const args = process.argv.slice(2)
const log = process.env.FAKE_YC_LOG
if (log) appendFileSync(log, JSON.stringify({ args }) + "\n")

if (args[0] === "config") {
  process.stdout.write(process.env.FAKE_YC_FOLDER ?? "")
} else if (args[0] === "iam") {
  process.stdout.write(`${process.env.FAKE_YC_TOKEN ?? ""}\n`)
} else {
  process.exit(1)
}
