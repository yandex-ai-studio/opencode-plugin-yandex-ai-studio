// A demonstration copy of OpenCode with the plugin: its own home, data and
// configuration, a fake sign-in server and a fake AI Studio on 127.0.0.1.
// Nothing of the OpenCode you work in is touched: no configuration, no
// database, no network.
//
//   demo.sh failed        no browser can be opened: the sign-in state "failed" (YC[ERROR])
//   demo.sh signed-out    the browser stays open and nobody signs in: the window of the sign-in, and 5 seconds later "signed out" (YC[SIGN IN])
//   demo.sh valid         the browser signs in at once: the usual look with the quota
//   demo.sh no-folder     the account has no folder: the sign-in ends with the reason in the window of the sign-in
//   demo.sh update        the plugin is installed from a fake npm registry, which has a newer version:
//                         the hint on the home screen, and /yc-update installs it
//   demo.sh quiet         the least disturbing configuration (`QUIET_OPTIONS` in quiet.ts), against the same
//                         newer version in npm: no indicator, no hint of the update, no events sent
//
// The modes below differ in what the window of `/yc-debug` shows:
//   demo.sh subscriptions   the folder is not set: it is found in the subscriptions
//   demo.sh quota-limit     the quota is exhausted: the windows in red
//   demo.sh no-models       the model catalog does not answer: the list is empty
//   demo.sh old-config       keys of the config that are not options of this version: "Ignored"
//
// The browser is the stand-in of the tests. To sign in by hand like a person,
// name the program that opens the browser of the desktop in DEMO_BROWSER (for
// example DEMO_BROWSER=xdg-open): the fake sign-in server then shows its page
// that asks for an account, with or without a refresh token, and the sign-in
// may take as long as with the real server.
//
// What the copy shows is checked by demo.test.ts, started by hand:
//   node_modules/.bin/bun test scripts/demo/demo.test.ts
import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { PLUGIN_PACKAGE, startFakeRegistry } from "../../test/helpers/fake-registry.js"
import { FAKE_BROWSER, FOLDER, REPO, sandbox, startFakeStudio } from "../../test/integration/opencode-run/helpers.js"
import { QUIET_OPTIONS } from "./quiet.js"

export type Mode = "failed" | "signed-out" | "valid" | "subscriptions" | "no-folder" | "quota-limit" | "no-models" | "old-config" | "update" | "quiet"

interface ModeSetup {
  title: string
  /** The options of the plugin, as they would be in the configuration. */
  options: Record<string, unknown>
  /** What the stand-in for the browser does (`FAKE_BROWSER`); by default it signs in at once, the way a person would. */
  browser: Record<string, string>
  /** Answers of the fake AI Studio that differ from the usual ones, by path. */
  answers?: Record<string, () => Response>
  /**
   * The plugin installed as a package from a fake registry, which has a
   * newer version: the registry serves the versions named, the first one is
   * installed before the copy starts, and the last one is its `latest`.
   */
  package?: readonly [installed: string, newer: string]
}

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
    title: "no browser can be opened: the sign-in state is failed",
    options: { folderId: FOLDER },
    browser: { FAKE_BROWSER: "fail" },
  },
  "signed-out": {
    title: "the browser stays open and nobody signs in: the window of the sign-in, then the state is signed out",
    options: { folderId: FOLDER, interactiveTimeoutMs: 5_000 },
    browser: { FAKE_BROWSER: "never" },
  },
  valid: {
    title: "the browser signs in at once: the usual look",
    options: { folderId: FOLDER },
    browser: {},
  },
  subscriptions: {
    title: "the folder is not set and is found in the subscriptions",
    options: {},
    browser: {},
  },
  "no-folder": {
    title: "the account has no folder: the sign-in ends, and the window of the sign-in says why",
    options: {},
    browser: {},
    answers: {
      "/v1/subscriptions": () => Response.json({ subscriptions: [] }),
    },
  },
  "quota-limit": {
    title: "the quota is exhausted: the windows of the quota are used up",
    options: { folderId: FOLDER },
    browser: {},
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
    browser: {},
    answers: {
      "/v1/models-codex": () => new Response("the catalog is away", { status: 500 }),
    },
  },
  "old-config": {
    title: "the config has keys that are not options of this version",
    // Two keys the plugin never read, the options of the version that signed in through `yc`, an option
    // that was removed for a switch (`usageEndpoint`), and an option switched off: its value is shown as false.
    options: { folderId: FOLDER, quota: false, usageEndpoint: null, modelsEndpoint: null, modelPrefixes: {}, authMethod: "yc", profile: "default", ycBin: "yc" },
    browser: {},
  },
  update: {
    title: "the plugin is installed from a fake npm registry that has a newer version: the hint on the home screen, and /yc-update installs it",
    options: { folderId: FOLDER },
    browser: {},
    // Both versions are this repository with another number: the newer one differs in nothing but its version,
    // so the copy shows the update itself — the hint, the command, and the version in the window of `/yc-debug`.
    package: ["0.0.1-demo", "0.0.2-demo"],
  },
  quiet: {
    title: "the least disturbing configuration, with a newer version in npm: nothing is sent, nothing tells of the update, the browser does not open by itself, and the quota is not shown",
    options: { folderId: FOLDER, ...QUIET_OPTIONS },
    browser: {},
    // The same package and the same registry as in the mode `update`, so that the silence is seen against
    // the situation that mode shows: OpenCode finds the newer version, and the plugin keeps still.
    package: ["0.0.1-demo", "0.0.2-demo"],
  },
}

/** The environment of OpenCode and the directory to start it in, for one of the modes. */
export async function prepare(mode: Mode) {
  const { options, browser, answers, package: versions } = MODES[mode]
  const studio = startFakeStudio({}, answers)
  // A person signs in by hand: the fake sign-in server shows its page to choose an account.
  const byHand = process.env.DEMO_BROWSER !== undefined
  const box = sandbox({ login: byHand ? "page" : "auto", ...(versions === undefined ? {} : { package: PLUGIN_PACKAGE }) })
  box.setOptions({
    baseURL: studio.baseURL,
    // Yandex Cloud is asked for the names of the folder and of its cloud: the fake one, as everything else here.
    yandexCloudEndpoint: studio.cloudEndpoint,
    ...options,
    // A sign-in by hand takes its time: the few seconds of the stand-in would end it too soon.
    ...(byHand ? { interactiveTimeoutMs: undefined } : {}),
  })
  // The plugin as a package: installed into the cache of the copy from the fake registry, the way `opencode plugin add`
  // does it for a user; from then on the registry names the newer version as the latest, which OpenCode finds with its own
  // check at the start. The registry is given to OpenCode with the settings of npm (`npm_config_registry`).
  const registry = versions === undefined ? undefined : await startFakeRegistry(versions, versions[0])
  if (registry !== undefined) {
    await box.installPlugin(registry)
    registry.publish(versions![1])
  }
  const project = join(box.dir, "project")
  mkdirSync(project)
  // COLORTERM is not kept by the sandbox, but true colours need it.
  const childEnv = box.env({
    ...(byHand ? {} : browser),
    COLORTERM: process.env.COLORTERM,
    // The browser is the stand-in unless the person named the program of the desktop;
    // that one needs the graphical session, which the cleared environment does not have.
    BROWSER: process.env.DEMO_BROWSER ?? FAKE_BROWSER,
    ...(registry === undefined ? {} : { npm_config_registry: registry.baseURL }),
    ...(byHand
      ? Object.fromEntries(DESKTOP_VARIABLES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]))
      : {}),
  })
  const dispose = () => {
    studio.close()
    void registry?.close()
    box.cleanup()
  }
  return { project, env: childEnv, dispose, plugin: REPO, signIn: box.signIn }
}

if (import.meta.main) {
  const mode = (process.argv[2] ?? "") as Mode
  if (MODES[mode] === undefined) {
    console.error(`Usage: demo.sh <${Object.keys(MODES).join(" | ")}>`)
    process.exit(2)
  }
  const demo = await prepare(mode)
  console.log(`A demonstration copy of OpenCode: ${MODES[mode].title}.`)
  console.log("Its own home and data, a fake sign-in server, a fake AI Studio. Exit with /exit or Ctrl+C.")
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
