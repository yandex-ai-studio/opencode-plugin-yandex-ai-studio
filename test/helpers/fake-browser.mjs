#!/usr/bin/env node
// A stand-in for the program that opens a browser (xdg-open, open), started
// the way the plugin starts the real one (as an executable, without a shell,
// with the address of the sign-in as its only argument). The plugin is told to
// use it through the environment variable BROWSER.
//
//   fake-browser <address>   → does what a browser does with the address of the sign-in
//
// An address of another server (a page of Yandex AI Studio, which the window
// of `/yc-usage` opens) is only opened: the fake does not go to the Internet.
//
// By default it signs in the way a person would: opens the address and follows
// the redirect to the plugin. When the fake sign-in server shows its page to
// choose an account, the account is taken from the environment; an empty
// account cancels the sign-in.
//
// Environment:
//   FAKE_BROWSER           "never": the browser stays open and nobody signs in (the plugin waits);
//                           "fail": the program cannot start a browser and exits with an error
//   FAKE_BROWSER_ACCOUNT    the account to choose on the page (empty: cancel)
//   FAKE_BROWSER_LOG        file that receives one JSON line per call, with the address
import { appendFileSync } from "node:fs"

const env = process.env
const address = process.argv[2] ?? ""

if (env.FAKE_BROWSER_LOG) appendFileSync(env.FAKE_BROWSER_LOG, JSON.stringify({ address }) + "\n")

if (env.FAKE_BROWSER === "fail") {
  process.stderr.write("No browser can be opened here.\n")
  process.exit(1)
}
if (env.FAKE_BROWSER === "never" || address === "") process.exit(0)
// The sign-in server of the tests is local; anything else is a page the fake does not open.
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(address)) process.exit(0)

/** Opens what the server sends the browser to; that is how it comes back to the plugin. */
const follow = async (location) => {
  if (location !== null) await fetch(location)
}

const first = await fetch(address, { redirect: "manual" })
if (first.status === 302) {
  await follow(first.headers.get("location"))
} else {
  // The page to choose an account: its form posts the choice to the server.
  const session = /name="session" value="([^"]+)"/.exec(await first.text())?.[1]
  if (session === undefined) process.exit(1)
  const chosen = await fetch(new URL("/oauth/sign-in", address), {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ session, account: env.FAKE_BROWSER_ACCOUNT ?? "" }),
  })
  await follow(chosen.headers.get("location"))
}
