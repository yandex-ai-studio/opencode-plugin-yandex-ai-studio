// A demonstration copy of OpenCode with the plugin: its own home, data and
// configuration, a fake `yc` and a fake AI Studio on 127.0.0.1. Nothing of the
// OpenCode you work in is touched: no configuration, no database, no network.
//
//   demo.sh failed       `yc` gives no token: the sign-in state "failed" (YC[ERROR])
//   demo.sh signed-out   `yc` opens the "browser" and waits 5 seconds: YC[AUTH…], then "signed out" (YC[SIGN IN])
//   demo.sh valid        `yc` gives a token: the usual look with the quota
//
// The modes below differ in what the window of `/yc-debug` shows:
//   demo.sh subscriptions   the folder is not set: it is found in the subscriptions
//   demo.sh no-folder       no folder at all: "not found" in the window
//   demo.sh quota-limit     the quota is exhausted: the windows in red
//   demo.sh no-models       the model catalog does not answer: the list is empty
//   demo.sh old-config       keys of the config that are not options of this version: "Ignored"
//
// Two modes go by the OAuth sign-in (a fake sign-in server on 127.0.0.1, no `yc`):
//   demo.sh oauth-valid      the browser signs in at once: the usual look; /yc-signout signs out
//   demo.sh oauth-signed-out the browser waits and nobody signs in: the window of the sign-in, which keeps the reason when the attempt ends
//
// To complete the sign-in in oauth-signed-out by hand, name the program that opens the
// browser of the desktop in DEMO_BROWSER (for example DEMO_BROWSER=xdg-open): the page of
// the fake server asks for an account, with or without a refresh token. Without it the
// plugin gives up after 30 seconds (5 seconds is too soon to see the window).
//
// What the copy shows is checked by demo.test.ts, started by hand:
//   node_modules/.bin/bun test scripts/demo/demo.test.ts
import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { FAKE_BROWSER, FAKE_YC, FOLDER, REPO, TOKEN, sandbox, startFakeStudio } from "../../test/integration/opencode-run/helpers.ts"
import { startFakeOAuth } from "../../test/helpers/fake-oauth.ts"

export type Mode = "failed" | "signed-out" | "valid" | "subscriptions" | "no-folder" | "quota-limit" | "no-models" | "old-config" | "oauth-valid" | "oauth-signed-out"

interface ModeSetup {
  title: string
  /** The options of the plugin, as they would be in the configuration. */
  options: Record<string, unknown>
  env: Record<string, string>
  /** Answers of the fake AI Studio that differ from the usual ones, by path. */
  answers?: Record<string, () => Response>
  /** The mode goes by the OAuth sign-in: a fake sign-in server is started, and `yc` is not used. */
  oauth?: { login: "auto" | "page"; browser: Record<string, string> }
}

const WITH_TOKEN = { FAKE_YC_TOKEN: TOKEN }

/**
 * The variables of the graphical session. The copy of OpenCode starts in a
 * cleared environment (nothing of this machine must reach the tests), but
 * the program of the desktop named in `DEMO_BROWSER` finds neither a display
 * nor a browser without them (`xdg-open` ends with the code 3). They are
 * passed only for that program, so the tests never get a display.
 */
export const DESKTOP_VARIABLES = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "XDG_SESSION_DESKTOP", "DESKTOP_SESSION", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]

export const MODES: Record<Mode, ModeSetup> = {
  failed: {
    title: "yc gives no token: the sign-in state is failed",
    options: { folderId: FOLDER },
    env: { FAKE_YC_TOKEN: "" },
  },
  "signed-out": {
    title: "yc opens the browser and the sign-in is not completed: the state is signed out",
    options: { folderId: FOLDER, interactiveTimeoutMs: 5_000 },
    env: { FAKE_YC_INTERACTIVE: "1" },
  },
  valid: {
    title: "yc gives a token: the usual look",
    options: { folderId: FOLDER },
    env: WITH_TOKEN,
  },
  subscriptions: {
    title: "the folder is not set and is found in the subscriptions",
    options: {},
    env: WITH_TOKEN,
  },
  "no-folder": {
    title: "no folder: there are no subscriptions, and it is not set",
    options: {},
    env: WITH_TOKEN,
    answers: {
      "/v1/subscriptions": () => Response.json({ subscriptions: [] }),
    },
  },
  "quota-limit": {
    title: "the quota is exhausted: the windows of the quota are used up",
    options: { folderId: FOLDER },
    env: WITH_TOKEN,
    answers: {
      "/v1/api/codex/usage": () =>
        Response.json({
          plan_type: "pro",
          rate_limit: {
            allowed: false,
            limit_reached: true,
            primary_window: {
              used_percent: 100,
              limit_window_seconds: 18000,
              reset_after_seconds: 1800,
              reset_at: Date.now() / 1000 + 1800,
            },
            secondary_window: {
              used_percent: 92,
              limit_window_seconds: 604800,
              reset_after_seconds: 302400,
              reset_at: Date.now() / 1000 + 302400,
            },
          },
        }),
    },
  },
  "no-models": {
    title: "the model catalog does not answer: only the models from the options are left",
    options: {
      folderId: FOLDER,
      providerName: "AI Studio (demo)",
      models: [{ id: `g://${FOLDER}/my-model/latest`, name: "My model" }],
    },
    env: WITH_TOKEN,
    answers: {
      "/v1/models-codex": () => new Response("the catalog is away", { status: 500 }),
    },
  },
  "old-config": {
    title: "the config has keys that are not options of this version",
    // Two keys the plugin does not read (one of them is a removed option), and
    // an option switched off: its value is shown as null.
    options: { folderId: FOLDER, usageEndpoint: null, modelsEndpoint: null, modelPrefixes: {} },
    env: WITH_TOKEN,
  },
  "oauth-valid": {
    title: "the OAuth sign-in: the browser signs in at once, the usual look",
    options: { folderId: FOLDER },
    env: {},
    oauth: { login: "auto", browser: {} },
  },
  "oauth-signed-out": {
    title: "the OAuth sign-in is not completed: the window of the sign-in, then the state is signed out",
    // The program named in DEMO_BROWSER opens the page of the fake server for a person;
    // without it the browser stays open and nobody signs in, which must not take 5 minutes.
    options: { folderId: FOLDER, ...(process.env.DEMO_BROWSER === undefined ? { interactiveTimeoutMs: 30_000 } : {}) },
    env: {},
    oauth: { login: "page", browser: process.env.DEMO_BROWSER === undefined ? { FAKE_BROWSER: "never" } : {} },
  },
}

/** The environment of OpenCode and the directory to start it in, for one of the modes. */
export function prepare(mode: Mode) {
  const { options, env, answers, oauth } = MODES[mode]
  const studio = startFakeStudio({}, answers)
  // With the OAuth sign-in the server of the sign-in is a fake too, and the browser is the stand-in.
  const signIn = oauth === undefined ? undefined : startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"], login: oauth.login })
  const box = sandbox()
  box.setOptions({
    baseURL: studio.baseURL,
    // Yandex Cloud is asked for the names of the folder and of its cloud: the fake one, as everything else here.
    yandexCloudEndpoint: studio.cloudEndpoint,
    ...options,
    ...(oauth === undefined ? {} : { authMethod: "oauth", oauthBaseURL: signIn!.issuer, iamBaseURL: signIn!.iamBaseURL, oauthCallbackPort: 0 }),
  })
  const project = join(box.dir, "project")
  mkdirSync(project)
  // COLORTERM is not kept by the sandbox, but true colours need it.
  const childEnv = box.env({
    ...env,
    ...oauth?.browser,
    COLORTERM: process.env.COLORTERM,
    // The browser is the stand-in unless the person named the program of the desktop;
    // that one needs the graphical session, which the cleared environment does not have.
    ...(oauth === undefined ? {} : { BROWSER: process.env.DEMO_BROWSER ?? FAKE_BROWSER }),
    ...(process.env.DEMO_BROWSER === undefined
      ? {}
      : Object.fromEntries(DESKTOP_VARIABLES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]))),
  })
  const dispose = () => {
    signIn?.close()
    studio.close()
    box.cleanup()
  }
  return { project, env: childEnv, dispose, plugin: REPO, fakeYc: FAKE_YC, signIn }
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
