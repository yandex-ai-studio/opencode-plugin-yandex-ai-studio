// A demonstration copy of OpenCode with the plugin: its own home, data and
// configuration, a fake `yc` and a fake AI Studio on 127.0.0.1. Nothing of the
// OpenCode you work in is touched: no configuration, no database, no network.
//
//   demo.sh failed       `yc` gives no token: the sign-in state "failed" (YC[ERROR])
//   demo.sh signed-out   `yc` opens the "browser" and waits 5 seconds: YC[AUTH…], then "signed out" (YC[SIGN IN])
//   demo.sh valid        `yc` gives a token: the usual look with the quota
//
// What the copy shows is checked by demo.test.ts, started by hand:
//   node_modules/.bin/bun test scripts/auth_demo/demo.test.ts
import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { FAKE_YC, FOLDER, REPO, TOKEN, sandbox, startFakeStudio } from "../../test/integration/opencode-run/helpers.ts"

export type Mode = "failed" | "signed-out" | "valid"

export const MODES: Record<Mode, { title: string; options: Record<string, unknown>; env: Record<string, string> }> = {
  failed: {
    title: "yc gives no token: the sign-in state is failed",
    options: {},
    env: { FAKE_YC_TOKEN: "" },
  },
  "signed-out": {
    title: "yc opens the browser and the sign-in is not completed: the state is signed out",
    options: { interactiveTimeoutMs: 5_000 },
    env: { FAKE_YC_INTERACTIVE: "1" },
  },
  valid: {
    title: "yc gives a token: the usual look",
    options: {},
    env: { FAKE_YC_TOKEN: TOKEN },
  },
}

/** The environment of OpenCode and the directory to start it in, for one of the modes. */
export function prepare(mode: Mode) {
  const studio = startFakeStudio()
  const box = sandbox()
  const { options, env } = MODES[mode]
  box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER, ...options })
  const project = join(box.dir, "project")
  mkdirSync(project)
  // COLORTERM is not kept by the sandbox, but true colours need it.
  const childEnv = box.env({
    ...env,
    COLORTERM: process.env.COLORTERM,
  })
  const dispose = () => {
    studio.close()
    box.cleanup()
  }
  return { project, env: childEnv, dispose, plugin: REPO, fakeYc: FAKE_YC }
}

if (import.meta.main) {
  const mode = (process.argv[2] ?? "") as Mode
  if (MODES[mode] === undefined) {
    console.error(`Usage: demo.sh <${Object.keys(MODES).join(" | ")}>`)
    process.exit(2)
  }
  const demo = prepare(mode)
  console.log(`A demonstration copy of OpenCode: ${MODES[mode].title}.`)
  console.log("Its own home and data, a fake yc, a fake AI Studio. Exit with /exit or Ctrl+C.")
  // `--standalone`: without the background service. The service listens on one
  // port for the whole machine, and that port belongs to the OpenCode you work in.
  const child = spawn("opencode", ["--standalone"], { cwd: demo.project, env: demo.env, stdio: "inherit" })
  // Ctrl+C reaches both this process and OpenCode. It stays to remove the
  // temporary directory once OpenCode has exited. The same for a closed
  // terminal (SIGHUP) and for a request to quit.
  for (const signal of ["SIGINT", "SIGHUP", "SIGQUIT", "SIGTERM"] as const) process.on(signal, () => {})
  child.on("close", (code) => {
    demo.dispose()
    process.exit(code ?? 0)
  })
  child.on("error", (err) => {
    console.error("Could not start opencode:", err.message)
    demo.dispose()
    process.exit(1)
  })
}
