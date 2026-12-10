#!/usr/bin/env node
// A stand-in for the Yandex Cloud CLI, started the way the plugin starts the
// real one (as an executable, without a shell).
//
//   yc config get folder-id              → prints $FAKE_YC_FOLDER (empty by default)
//   yc iam create-token [--profile X]    → prints $FAKE_YC_TOKEN
//
// Environment:
//   FAKE_YC_TOKEN        the token to print (empty: `yc` exits with no token)
//   FAKE_YC_TOKENS       comma-separated tokens, one per call (the last one repeats)
//   FAKE_YC_TOKENS       comma-separated tokens, one per call (the last one repeats)
//   FAKE_YC_LOG          file that receives one JSON line per call
//   FAKE_YC_DELAY_MS     makes `yc iam create-token` slow
//   FAKE_YC_CONFIG_DELAY_MS  makes `yc config get folder-id` slow
//   FAKE_YC_INTERACTIVE  when set, `yc` prints the browser-login marker and then waits
import { appendFileSync, readFileSync } from "node:fs"

const args = process.argv.slice(2)
const env = process.env
if (env.FAKE_YC_LOG) appendFileSync(env.FAKE_YC_LOG, JSON.stringify({ args }) + "\n")

if (args[0] === "config") {
  await new Promise((resolve) => setTimeout(resolve, Number(env.FAKE_YC_CONFIG_DELAY_MS ?? 0)))
  process.stdout.write(env.FAKE_YC_FOLDER ?? "")
} else if (args[0] === "iam") {
  // With FAKE_YC_TOKENS every call prints the next token; the log (written
  // above, already including this call) tells how many calls happened.
  const iamCalls = env.FAKE_YC_LOG
    ? readFileSync(env.FAKE_YC_LOG, "utf8").split("\n").filter((line) => line.includes('"iam"')).length
    : 1
  if (env.FAKE_YC_INTERACTIVE) {
    process.stderr.write("You are going to be authenticated in the web site that will be opened\n")
    // Wait for a login that never happens, like `yc` waiting for the browser.
    await new Promise((resolve) => setTimeout(resolve, 10_000))
    process.exit(1)
  }
  await new Promise((resolve) => setTimeout(resolve, Number(env.FAKE_YC_DELAY_MS ?? 0)))
  const tokens = (env.FAKE_YC_TOKENS ?? "").split(",").filter(Boolean)
  const token = tokens.length > 0 ? tokens[Math.min(iamCalls - 1, tokens.length - 1)] : (env.FAKE_YC_TOKEN ?? "")
  process.stdout.write(`${token}\n`)
} else {
  process.exit(1)
}
