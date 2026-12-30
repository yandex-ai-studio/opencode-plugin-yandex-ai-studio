import { afterAll, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { QUOTA_WARN_PERCENT, YandexAuth } from "../../src/rpc.js"
import { TokenManager, type TokenEvent } from "../../src/token.js"
import { nextStage, SIGN_IN_STAGES, type SignInStage } from "../../src/signin-stage.js"
import { fakeSource, tempDir, type FakeAttempt } from "./helpers/fake-source.js"
import { fakeHost } from "./helpers/token-host.js"
import { validateSchema, type Schema } from "./helpers/json-schema.js"

const dir = tempDir("yandex-ai-studio-rpc-")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

type EventName = keyof typeof YandexAuth.events
type MethodName = keyof typeof YandexAuth.methods

const EVENTS = Object.keys(YandexAuth.events) as EventName[]
const METHODS = Object.keys(YandexAuth.methods) as MethodName[]
const eventSchema = (name: EventName): Schema => YandexAuth.events[name].schema as Schema
const method = (name: MethodName) => YandexAuth.methods[name]

/** Runs one scenario of the sign-in and returns the auth events the token manager raised. */
async function tokenEvents(run: (attempt: FakeAttempt) => void) {
  const { host, events } = fakeHost()
  // The limit of the browser is the one of the manager: the browser that nobody signs in to times out.
  const source = fakeSource({ interactiveTimeoutMs: 40 })
  const manager = new TokenManager({ lockPath: join(dir, "lock"), source: source.source, interactiveTimeoutMs: 40 }, host)
  const pending = manager.ensure().catch(() => undefined)
  while (source.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1))
  run(source.calls[0]!)
  await pending
  return events as TokenEvent[]
}

describe("YandexAuth contract", () => {
  test("id and names", () => {
    expect(YandexAuth.id).toBe("yandex-ai-studio")
    expect(METHODS).toEqual(["status", "stage", "close", "signIn", "signOut", "openSubscriptions", "choose", "folders", "chooseFolder", "usage", "refreshUsage", "debug", "analytics"])
    expect(EVENTS).toEqual(["usage.updated", "usage.report", "auth.stage", "auth.succeeded", "auth.failed", "yandex-auth.changed", "update.changed"])
  })

  test("every event and method takes no unexpected fields", () => {
    const schemas: [string, Schema][] = [
      ...EVENTS.map((name): [string, Schema] => [`events.${name}`, eventSchema(name)]),
      ...METHODS.flatMap((name): [string, Schema][] => [
        [`methods.${name}.input`, method(name).input as Schema],
        [`methods.${name}.output`, method(name).output as Schema],
      ]),
    ]
    for (const [name, schema] of schemas) {
      expect(schema.type, name).toBeDefined()
      expect(schema.additionalProperties, name).toBe(false)
      for (const key of schema.required ?? []) expect(Object.keys(schema.properties ?? {}), name).toContain(key)
    }
    for (const name of METHODS) {
      // Only the methods of the folder take an argument: which folder is meant, and whether its name is waited for;
      // the analytics is asked for the directory of the window.
      expect(method(name).input.properties, name).toEqual(
        name === "choose" || name === "chooseFolder"
          ? { folderId: { type: "string" } }
          : name === "folders"
            ? { names: { type: "boolean" } }
            : name === "analytics"
              ? { directory: { type: "string" } }
              : {},
      )
    }
  })

  test("the methods of the folder take the id of one, and answer whether the choice was taken, the folders of the account, or a report", () => {
    const taken = method("choose").output as Schema
    expect(validateSchema(taken, { accepted: true })).toEqual([])
    expect(validateSchema(taken, { accepted: false, reason: "the sign-in is not choosing a folder any more" })).toEqual([])
    expect(validateSchema(taken, { accepted: false })).toEqual([])
    expect(validateSchema(taken, { accepted: "yes" })).not.toEqual([])
    expect(validateSchema(taken, { accepted: true, reason: "taken" })).toEqual([])
    expect(validateSchema(taken, { accepted: true, reason: 1 })).not.toEqual([])
    expect(validateSchema(taken, { reason: "no" })).not.toEqual([])
    const folders = method("folders").output as Schema
    const list = { folders: [{ id: "b1g", cloudId: "yc.c", current: true }, { id: "b1g2", cloudId: "yc.d", name: "the folder", cloudName: "the cloud", current: false }] }
    expect(validateSchema(folders, list)).toEqual([])
    // The names are optional, the mark of the current folder is not.
    expect(validateSchema(folders, { folders: [{ id: "b1g", cloudId: "yc.c", name: "the folder", current: false }] })).toEqual([])
    expect(validateSchema(folders, { folders: [{ id: "b1g", cloudId: "yc.c" }] })).not.toEqual([])
    expect(validateSchema(folders, { folders: [{ id: "b1g", current: true }] })).not.toEqual([])
    expect(validateSchema(folders, { folders: [{ id: "b1g", cloudId: "yc.c", current: "yes" }] })).not.toEqual([])
    // Nothing to offer goes with the reason why.
    expect(validateSchema(folders, { folders: [], reason: "Sign in to Yandex AI Studio first: run /yc-auth." })).toEqual([])
    expect(validateSchema(folders, { folders: [], reason: "x", extra: 1 })).not.toEqual([])
    expect(validateSchema(folders, { reason: "x" })).not.toEqual([])
    expect(validateSchema(folders, { folders: [], reason: 7 })).not.toEqual([])
    // The quota of a folder comes with the names: a reading (the shape of the event `usage.updated`) or `null` when it did not come.
    const quota = { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false }
    expect(validateSchema(folders, { folders: [{ id: "b1g", cloudId: "yc.c", current: true, usage: quota }] })).toEqual([])
    expect(validateSchema(folders, { folders: [{ id: "b1g", cloudId: "yc.c", current: true, usage: null }] })).toEqual([])
    expect(validateSchema(folders, { folders: [{ id: "b1g", cloudId: "yc.c", current: true, usage: { primaryPercent: 29 } }] })).not.toEqual([])
    expect(validateSchema(folders, { folders: [{ id: "b1g", cloudId: "yc.c", current: true, usage: "29%" }] })).not.toEqual([])
    // The switch answers a report, like the sign-in and the sign-out.
    expect(method("chooseFolder").output as Schema).toEqual(eventSchema("usage.report"))
    for (const name of ["choose", "chooseFolder"] as const) expect(validateSchema(method(name).input as Schema, {})).not.toEqual([])
    expect(validateSchema(method("folders").input as Schema, { names: true })).toEqual([])
    expect(validateSchema(method("folders").input as Schema, { names: "yes" })).not.toEqual([])
  })

  test("method inputs reject arguments and outputs accept the plugin's results", () => {
    expect(validateSchema(method("status").input as Schema, {})).toEqual([])
    expect(validateSchema(method("status").input as Schema, { verbose: true })).not.toEqual([])
    const status = method("status").output as Schema
    const local = { state: "local", path: "/repo" }
    expect(validateSchema(status, { state: "missing" })).not.toEqual([])
    // The id of the provider is part of the answer: the interface part cannot read the options.
    expect(validateSchema(status, { state: "missing", providerID: "yandex-ai-studio", plugin: local })).toEqual([])
    expect(validateSchema(status, { state: "valid", expiresAt: 1, providerID: "my-studio", plugin: local })).toEqual([])
    // The state is for the indicator alone: the window of the sign-in follows the stage, not the state.
    expect(validateSchema(status, { state: "interactive", providerID: "yandex-ai-studio", timeoutMs: 1, plugin: local })).not.toEqual([])
    expect(validateSchema(status, { state: "interactive", providerID: "yandex-ai-studio", method: "oauth", plugin: local })).not.toEqual([])
    expect(validateSchema(status, { state: "valid", providerID: "yandex-ai-studio", plugin: local })).toEqual([])
    // The states without a sign-in are part of the contract.
    for (const state of ["interactive", "signed-out", "failed"])
      expect(validateSchema(status, { state, providerID: "yandex-ai-studio", plugin: local })).toEqual([])
    expect(validateSchema(status, { state: "ready", providerID: "yandex-ai-studio", plugin: local })).not.toEqual([])
    // What the plugin knows about a newer version of itself goes with every answer (see `PluginUpdate`).
    expect(validateSchema(status, { state: "valid", providerID: "yandex-ai-studio" })).not.toEqual([])
    for (const plugin of [
      { state: "available", version: "0.1.0", target: "opencode-yandex-ai-studio" },
      { state: "available", target: "opencode-yandex-ai-studio" },
      { state: "updating", version: "0.1.0", target: "opencode-yandex-ai-studio" },
      { state: "current", version: "0.1.0", target: "opencode-yandex-ai-studio" },
      { state: "local", path: "/repo" },
      { state: "disabled" },
      { state: "unknown" },
    ]) {
      expect(validateSchema(status, { state: "valid", providerID: "yandex-ai-studio", plugin })).toEqual([])
    }
    // The contract is a plain schema: it names the states and the fields, and which field belongs to which state is
    // left to the type (`PluginUpdate`). A state that is not of the contract, and a field that is not of it, are refused.
    expect(validateSchema(status, { state: "valid", providerID: "yandex-ai-studio", plugin: { state: "package" } })).not.toEqual([])
    expect(validateSchema(status, { state: "valid", providerID: "yandex-ai-studio", plugin: { state: "current", package: "x" } })).not.toEqual([])
    // The methods `stage` and `close` answer the stage of the window of the sign-in (see the tests of the stage below).
    expect(method("stage").output).toEqual(method("close").output)
    expect(validateSchema(method("stage").output as Schema, { stage: "closed" })).toEqual([])
    expect(validateSchema(method("close").output as Schema, { stage: "closed" })).toEqual([])
    expect(validateSchema(method("close").output as Schema, { stage: "open" })).not.toEqual([])
    // The shape is flat: which fields belong to which stage is kept by the automaton (see the test below).
    const usage = method("usage").output as Schema
    expect(validateSchema(usage, null)).toEqual([])
    expect(validateSchema(usage, { planType: "pro", primaryPercent: 1, secondaryPercent: 2, limitReached: false })).toEqual([])
    expect(validateSchema(usage, { planType: "pro" })).not.toEqual([])
  })

  test("refreshUsage brings the quota with the time it was taken, or the reason there is none", () => {
    const schema = method("refreshUsage").output as Schema
    const snapshot = { planType: "pro", primaryPercent: 1, secondaryPercent: 2, limitReached: false }
    expect(validateSchema(schema, { usage: { ...snapshot, checkedAt: 1 }, error: null })).toEqual([])
    expect(validateSchema(schema, { usage: null, error: "no token" })).toEqual([])
    // A quota without the time it was read or with a field missing is rejected, and so is
    // an answer without its reason of failure or with both halves at once.
    expect(validateSchema(schema, { usage: snapshot, error: null })).not.toEqual([])
    expect(validateSchema(schema, { usage: { planType: "pro", checkedAt: 1 }, error: null })).not.toEqual([])
    expect(validateSchema(schema, { usage: { ...snapshot, checkedAt: 1 } })).not.toEqual([])
    expect(validateSchema(schema, { usage: null })).not.toEqual([])
    expect(validateSchema(schema, { error: "no token" })).not.toEqual([])
  })

  test("signIn and signOut answer a report: the shape of the event usage.report", () => {
    for (const name of ["signIn", "signOut"] as const) {
      const schema = method(name).output as Schema
      expect(schema).toEqual(eventSchema("usage.report"))
      expect(validateSchema(schema, { text: "Signed in to Yandex AI Studio", variant: "success" })).toEqual([])
      expect(validateSchema(schema, { text: "Could not sign in", variant: "error" })).toEqual([])
      expect(validateSchema(schema, { text: "Signed in to Yandex AI Studio" })).not.toEqual([])
      expect(validateSchema(schema, { text: "Could not sign in", variant: "fatal" })).not.toEqual([])
      expect(validateSchema(schema, { text: 1, variant: "error" })).not.toEqual([])
    }
  })

  test("openSubscriptions answers a report or nothing: nothing when the browser is opening, a report when the page could not be opened", () => {
    const schema = method("openSubscriptions").output as Schema
    expect(validateSchema(schema, null)).toEqual([])
    expect(validateSchema(schema, { text: "The subscriptions page could not be opened: no browser", variant: "error" })).toEqual([])
    // The report is a whole one: with its variant.
    expect(validateSchema(schema, { text: "The subscriptions page could not be opened" })).not.toEqual([])
    expect(validateSchema(schema, "opened")).not.toEqual([])
  })

  test("the debug report takes what the window shows and no token", () => {
    const debug = method("debug").output as Schema
    const report = {
      options: {},
      subscription: { folder: null },
      token: { state: "missing", refreshing: false, browserSignIns: 0 },
      models: { total: 0, configured: 0, remote: 0, fromSavedList: false },
      usage: null,
      plugin: { version: "0.1.0", update: { state: "local", path: "/repo" } },
      log: { file: "/log/opencode-yandex-ai-studio.log", level: "INFO" },
    }
    expect(validateSchema(debug, report)).toEqual([])
    // The plugin itself: the version of this copy, and what OpenCode told about a newer one — the same shape as in `status`.
    const { plugin, ...withoutPlugin } = report
    expect(validateSchema(debug, withoutPlugin)).not.toEqual([])
    for (const update of [
      { state: "available", version: "0.1.0", target: "opencode-yandex-ai-studio" },
      { state: "updating", target: "opencode-yandex-ai-studio" },
      { state: "current", version: "0.1.0", target: "opencode-yandex-ai-studio" },
      { state: "disabled" },
      { state: "unknown" },
    ]) {
      expect(validateSchema(debug, { ...report, plugin: { version: "0.1.0", update } })).toEqual([])
    }
    expect(validateSchema(debug, { ...report, plugin: { version: "0.1.0" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, plugin: { update: plugin.update } })).not.toEqual([])
    // The log: the file and the level are named, the count of the lost lines only when there are some.
    expect(validateSchema(debug, { ...report, log: { ...report.log, failures: 0 } })).toEqual([])
    expect(validateSchema(debug, { ...report, log: { file: "/log/opencode-yandex-ai-studio.log" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { level: "INFO" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { ...report.log, level: "debug" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { ...report.log, failures: "none" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { ...report.log, path: "/log/x" } })).not.toEqual([])
    // What the sign-in keeps: only the named values go through.
    const token = report.token
    for (const extra of [{ refresh: "present" }, { refresh: "rejected" }, { key: "unreadable" }, { key: "not created yet" }]) {
      expect(validateSchema(debug, { ...report, token: { ...token, ...extra } })).toEqual([])
    }
    expect(validateSchema(debug, { ...report, token: { ...token, refresh: "maybe" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, token: { ...token, key: "missing" } })).not.toEqual([])
    const { log: _log, ...withoutLog } = report
    expect(validateSchema(debug, withoutLog)).not.toEqual([])
    expect(validateSchema(debug, { ...report, unknownOptions: ["modelsEndpoint"] })).toEqual([])
    // The stage of the window of the sign-in: one of the names of the automaton, and nothing else.
    expect(validateSchema(debug, { ...report, token: { ...report.token, window: "closed" } })).toEqual([])
    expect(validateSchema(debug, { ...report, token: { ...report.token, window: "error" } })).toEqual([])
    expect(validateSchema(debug, { ...report, token: { ...report.token, window: "open" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, token: { ...report.token, window: true } })).not.toEqual([])
    // The count of the browser sign-ins is a number and is always there; the reason of a missing quota is a string, and only when there is one.
    expect(validateSchema(debug, { ...report, token: { ...report.token, browserSignIns: 2 } })).toEqual([])
    expect(validateSchema(debug, { ...report, token: { state: "missing", refreshing: false } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, token: { ...report.token, browserSignIns: "none" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, usageError: "the quota is switched off: the option quota of the plugin is false" })).toEqual([])
    expect(validateSchema(debug, { ...report, usageError: null })).not.toEqual([])
    expect(validateSchema(debug, { ...report, usageError: 500 })).not.toEqual([])
    expect(validateSchema(debug, { ...report, unknownOptions: [1] })).not.toEqual([])
    expect(validateSchema(debug, { ...report, unknownOptions: "modelsEndpoint" })).not.toEqual([])
    // The model of new sessions: the identifier as the provider lists it, and only when the plugin chose one.
    expect(validateSchema(debug, { ...report, models: { ...report.models, defaultModel: "gpt://folder/deepseek-v4.1-flash/latest" } })).toEqual([])
    expect(validateSchema(debug, { ...report, models: { ...report.models, defaultModel: 1 } })).not.toEqual([])
    // With the reason the plugin gives no model on purpose, as words.
    const off = "the model of new sessions is switched off: the option defaultModel of the plugin is false"
    expect(validateSchema(debug, { ...report, models: { ...report.models, defaultModelError: off } })).toEqual([])
    expect(validateSchema(debug, { ...report, models: { ...report.models, defaultModelError: true } })).not.toEqual([])
    const full = {
      ...report,
      options: { models: ["gpt://a/latest"], quota: false },
      unknownOptions: ["modelPrefixes", "modelsEndpoint"],
      subscription: {
        folder: { id: "b1g", source: "subscriptions", name: "the folder" },
        cloudId: "yc.c",
        cloudName: "the cloud",
        selected: { id: "s1", cloud_id: "yc.c", created_at: "2026-01-01T00:00:00Z" },
      },
      token: {
        state: "expired",
        refreshing: true,
        expiresAt: 1,
        preview: "t0ken-…(31)",
        refresh: "none",
        refreshedAt: 1,
        key: "present",
        window: "browser",
        browserSignIns: 1,
      },
      models: { total: 1, configured: 0, remote: 1, fromSavedList: true, remoteCheckedAt: 1 },
      usage: { planType: "pro", primaryPercent: 1, secondaryPercent: 2, limitReached: false },
      log: { file: "/log/opencode-yandex-ai-studio.log", level: "DEBUG", failures: 3 },
    }
    expect(validateSchema(debug, full)).toEqual([])
    // Without the quota, the report may name why.
    expect(validateSchema(debug, { ...full, usage: null, usageError: "HTTP 500" })).toEqual([])
    // While the folder is still being looked for, the report says so next to `folder: null`.
    expect(validateSchema(debug, { ...full, subscription: { folder: null, folderPending: true } })).toEqual([])
    // The mark says "still looking": it is a boolean.
    expect(validateSchema(debug, { ...full, subscription: { folder: null, folderPending: "yes" } })).not.toEqual([])
    // A folder of an unknown origin or without an id, a token in full, a state that does not
    // exist, a way of signing in that no longer exists, a leftover of the options repeated in a
    // section, and a section left out are rejected.
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "guess" } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc" } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { source: "subscriptions" } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, token: { ...full.token, method: "oauth" } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "option" } } })).toEqual([])
    // The fields of the subscription come as strings, whatever the API gave.
    expect(validateSchema(debug, { ...full, subscription: { folder: null, selected: { id: 7 } } })).not.toEqual([])
    // The names of the folder and of its cloud come from Resource Manager, and the id of the cloud from there or from the subscription: one at a time or all.
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "subscriptions" } } })).toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "subscriptions", name: "the folder" } } })).toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "subscriptions" }, cloudId: "yc.c" } })).toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "subscriptions" }, cloudName: "the cloud" } })).toEqual([])
    // A name or an id is text.
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "subscriptions", name: 7 } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "subscriptions" }, cloudId: 7 } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "subscriptions" }, cloudName: ["the cloud"] } })).not.toEqual([])
    const { subscription: _subscription, ...withoutSubscription } = full
    expect(validateSchema(debug, withoutSubscription)).not.toEqual([])
    expect(validateSchema(debug, { ...full, token: { ...full.token, token: "t0ken-stored" } })).not.toEqual([])
    // The states without a sign-in come with the reason, in full.
    for (const state of ["interactive", "signed-out", "failed"]) {
      expect(validateSchema(debug, { ...full, token: { state, refreshing: false, browserSignIns: 0, error: "the sign-in server did not answer" } })).toEqual([])
    }
    // A state that does not exist, and a reason that is not text.
    expect(validateSchema(debug, { ...full, token: { ...full.token, state: "unknown" } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, token: { ...full.token, error: { code: 1 } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, settings: {} })).not.toEqual([])
    const { usage: _usage, ...withoutUsage } = full
    expect(validateSchema(debug, withoutUsage)).not.toEqual([])
  })

  test("analytics tells whether the events are sent, and the counts of the directory asked for and of the other directories — never an event", () => {
    const input = method("analytics").input as Schema
    const schema = method("analytics").output as Schema
    // The directory of the window goes with the ask; a window that does not know it yet asks without it.
    expect(validateSchema(input, {})).toEqual([])
    expect(validateSchema(input, { directory: "/home/me/project" })).toEqual([])
    expect(validateSchema(input, { directory: 42 })).not.toEqual([])
    expect(validateSchema(input, { directory: "/home/me/project", pid: 4242 })).not.toEqual([])
    const count = (type: string, events: number, sent: number) => ({ type, events, sent })
    const record = { pid: 4242, directory: "/home/me/project", at: 1_700_000_000_000, events: 14, pending: 0, sent: 10, failed: 2, rejected: 0, dropped: 2, byType: [count("opencode.turn_event", 3, 3)] }
    // On: the directory asked for counts; off: nothing is counted here.
    expect(validateSchema(schema, { enabled: true, current: record, others: [] })).toEqual([])
    expect(validateSchema(schema, { enabled: true, current: null, others: [record] })).toEqual([])
    expect(validateSchema(schema, { enabled: false, current: null, others: [], error: "storage is closed" })).toEqual([])
    // The three fields are always there, so the window can tell "nothing yet" from "not read".
    for (const missing of ["enabled", "current", "others"]) {
      const rest = Object.fromEntries(Object.entries({ enabled: true, current: record, others: [] }).filter(([field]) => field !== missing))
      expect(validateSchema(schema, rest)).not.toEqual([])
    }
    // Nothing of the address of the events or of an option is said: the events go to the host of the models, and one option switches them off.
    expect(validateSchema(schema, { enabled: true, endpoint: "https://example.invalid/events", current: record, others: [] })).not.toEqual([])
    expect(validateSchema(schema, { enabled: false, offBy: "analytics", current: null, others: [] })).not.toEqual([])
    // The counts are numbers and the names are text: nothing of an event comes through.
    expect(validateSchema(schema, { enabled: true, current: { ...record, sent: "10" }, others: [] })).not.toEqual([])
    expect(validateSchema(schema, { enabled: true, current: { ...record, byType: [count("opencode.turn_event", 3, 3), { type: "opencode.turn_event", event_params: {} }] }, others: [] })).not.toEqual([])
    expect(validateSchema(schema, { enabled: true, current: { ...record, events: [{ event_type: "opencode.turn_event" }] }, others: [] })).not.toEqual([])
    expect(validateSchema(schema, { enabled: true, current: { ...record, byType: [{ type: "opencode.turn_event", events: 3 }] }, others: [] })).not.toEqual([])
    // The old name of the count is not the one of the contract any more.
    expect(validateSchema(schema, { enabled: true, current: { ...record, queued: 14 }, others: [] })).not.toEqual([])
    expect(validateSchema(schema, { enabled: false, current: null })).not.toEqual([])
  })

  test("token events conform once the lifecycle discriminator is removed; the browser opened is told by the stage", async () => {
    const waiting: TokenEvent[] = await tokenEvents((attempt) => attempt.openBrowser())
    const succeeded: TokenEvent[] = await tokenEvents((attempt) => attempt.succeed("t0ken-0123456789"))
    const failed: TokenEvent[] = await tokenEvents((attempt) => attempt.fail())
    const events = [...waiting, ...succeeded, ...failed]
    // The browser login of the first scenario is left unfinished, so it times out.
    expect(events.map((event) => event.type)).toEqual(["auth.waiting", "auth.failed", "auth.succeeded", "auth.failed"])
    for (const event of events) {
      // The event of the manager about the browser is no event of the contract: the server part writes
      // the stage `browser` for it and announces the stage instead.
      if (event.type === "auth.waiting") {
        expect(EVENTS).not.toContain("auth.waiting")
        const { type: _type, ...waiting } = event
        const stage = nextStage(undefined, { kind: "browser", timeoutMs: waiting.timeoutMs })
        expect(validateSchema(eventSchema("auth.stage"), stage, "auth.stage")).toEqual([])
        continue
      }
      // The events of the manager about the account are no events of the contract either: the server part writes the stages `account` and `retry` for them.
      if (event.type === "account.waiting" || event.type === "account.retry") {
        expect(EVENTS).not.toContain(event.type)
        continue
      }
      const schema = eventSchema(event.type)
      const { type: _type, ...payload } = event
      expect(validateSchema(schema, payload, event.type)).toEqual([])
      // This is why setup() must strip `type` before emitting.
      expect(validateSchema(schema, event, event.type)).not.toEqual([])
    }
    // A failure the user brought about (the window was closed) is named in the event.
    expect(events[1]).toMatchObject({ type: "auth.failed", timedOut: true, cancelled: false })
  })

  test("every stage the life of the window goes through conforms, as an event and as the answer of the methods", () => {
    const schema = eventSchema("auth.stage")
    // The methods `stage` and `close` answer what the event announces.
    expect(method("stage").output as Schema).toEqual(eventSchema("auth.stage"))
    const stages: SignInStage[] = [
      { stage: "closed" },
      { stage: "closed", cancelled: true },
      { stage: "browser", timeoutMs: 1 },
      { stage: "account" },
      { stage: "choose", folders: [{ id: "b1g", cloudId: "yc.c", name: "the folder", cloudName: "the cloud" }, { id: "b1g2", cloudId: "yc.d" }] },
      { stage: "retry", reason: "asked again" },
      { stage: "error", reason: "not completed", timedOut: true },
    ]
    for (const stage of stages) {
      expect(validateSchema(schema, stage, stage.stage)).toEqual([])
      expect(validateSchema(method("close").output as Schema, stage, stage.stage)).toEqual([])
    }
    // The shape is flat (the validator of OpenCode has no `oneOf`), so which
    // fields belong to which stage is the automaton's to keep (see
    // `test/unit/signin-stage.test.ts`); the contract rejects a stage that
    // does not exist, a value of the wrong kind, and the way of signing in
    // that the versions before OAuth wrote into the stage.
    expect(validateSchema(schema, { stage: "open" })).not.toEqual([])
    expect(validateSchema(schema, { stage: "choose", folders: "b1g" })).not.toEqual([])
    expect(validateSchema(schema, { stage: "choose", folders: [{ id: "b1g" }] })).not.toEqual([])
    expect(validateSchema(schema, { stage: "choose", folders: [{ id: "b1g", cloudId: "yc.c", name: 7 }] })).not.toEqual([])
    expect(validateSchema(schema, { stage: "browser", timeoutMs: "1" })).not.toEqual([])
    expect(validateSchema(schema, { stage: "closed", cancelled: "yes" })).not.toEqual([])
    expect(validateSchema(schema, { stage: "error", reason: 1, timedOut: true })).not.toEqual([])
    expect(validateSchema(schema, { stage: "error", reason: "x", timedOut: true, extra: 1 })).not.toEqual([])
    // The names of the contract are the names of the automaton of the window.
    expect(schema.properties?.stage.enum).toEqual([...SIGN_IN_STAGES])
  })

})

describe("toasts the contract allows", () => {
  const report = (payload: unknown) => validateSchema(eventSchema("usage.report"), payload)

  test("usage.report takes a text and one of four variants", () => {
    for (const variant of ["info", "success", "warning", "error"]) expect(report({ text: "ok", variant })).toEqual([])
    expect(report({ text: "ok" })).not.toEqual([])
    expect(report({ text: "ok", variant: "fatal" })).not.toEqual([])
    expect(report({ text: 1, variant: "info" })).not.toEqual([])
  })

  test("usage.updated and the usage method share one shape", () => {
    const updated = eventSchema("usage.updated")
    const output = method("usage").output as Schema
    expect(updated.properties).toEqual(output.properties)
    expect(updated.required).toEqual(output.required)
    const snapshot = { planType: "enterprise", primaryPercent: 5, secondaryPercent: 10, limitReached: false }
    expect(validateSchema(updated, snapshot)).toEqual([])
    expect(validateSchema(updated, { ...snapshot, resetAfterSeconds: 60, primaryResetAt: 1 })).toEqual([])
  })
})

describe("QUOTA_WARN_PERCENT", () => {
  test("is the single warning threshold", () => {
    expect(QUOTA_WARN_PERCENT).toBe(80)
  })
})
