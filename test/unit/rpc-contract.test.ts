import { afterAll, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { QUOTA_WARN_PERCENT, YandexAuth } from "../../src/rpc.js"
import { TokenManager, type TokenEvent, type TokenManagerOptions } from "../../src/token.js"
import { fakeYc, tempDir } from "./helpers/fake-yc.js"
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

/** Runs one `yc` scenario and returns the auth events the token manager raised. */
async function tokenEvents(run: (child: ReturnType<typeof fakeYc>["calls"][number]["child"]) => void, options: Partial<TokenManagerOptions> = {}) {
  const { host, events } = fakeHost()
  const yc = fakeYc()
  const manager = new TokenManager(
    { ...options, lockPath: join(dir, "lock"), spawn: yc.spawn, quietTimeoutMs: 20, interactiveTimeoutMs: 40 },
    host,
  )
  const pending = manager.ensure().catch(() => undefined)
  while (yc.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1))
  run(yc.calls[0].child)
  await pending
  return events as TokenEvent[]
}

describe("YandexAuth contract", () => {
  test("id and names", () => {
    expect(YandexAuth.id).toBe("yandex-ai-studio")
    expect(METHODS).toEqual(["status", "cancel", "usage", "refreshUsage", "debug"])
    expect(EVENTS).toEqual(["usage.updated", "usage.report", "auth.waiting", "auth.succeeded", "auth.failed", "yandex-auth.changed"])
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
    for (const name of METHODS) expect(method(name).input.properties).toEqual({})
  })

  test("method inputs reject arguments and outputs accept the plugin's results", () => {
    expect(validateSchema(method("status").input as Schema, {})).toEqual([])
    expect(validateSchema(method("status").input as Schema, { verbose: true })).not.toEqual([])
    const status = method("status").output as Schema
    expect(validateSchema(status, { state: "missing" })).not.toEqual([])
    expect(validateSchema(status, { state: "missing", method: "yc" })).toEqual([])
    expect(validateSchema(status, { state: "valid", expiresAt: 1, profile: "sandbox", method: "yc" })).toEqual([])
    // The OAuth sign-in sends no profile; the way of the sign-in is named.
    expect(validateSchema(status, { state: "interactive", method: "oauth", timeoutMs: 1 })).toEqual([])
    expect(validateSchema(status, { state: "valid", method: "google" })).not.toEqual([])
    // The two states without a sign-in are part of the contract; the first was never sent before.
    for (const state of ["interactive", "signed-out", "failed"]) expect(validateSchema(status, { state, method: "yc" })).toEqual([])
    expect(validateSchema(status, { state: "ready" })).not.toEqual([])
    const cancel = method("cancel").output as Schema
    expect(validateSchema(cancel, { cancelled: true })).toEqual([])
    expect(validateSchema(cancel, { cancelled: false })).toEqual([])
    expect(validateSchema(cancel, {})).not.toEqual([])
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

  test("the debug report takes what the window shows and no token", () => {
    const debug = method("debug").output as Schema
    const report = {
      options: {},
      subscription: { folder: null },
      token: { state: "missing", refreshing: false, method: "yc" },
      models: { total: 0, configured: 0, remote: 0, fromSavedList: false },
      usage: null,
      log: { file: "/log/opencode-plugin-yandex-ai-studio.log", level: "INFO" },
    }
    expect(validateSchema(debug, report)).toEqual([])
    // The log: the file and the level are named, the count of the lost lines only when there are some.
    expect(validateSchema(debug, { ...report, log: { ...report.log, failures: 0 } })).toEqual([])
    expect(validateSchema(debug, { ...report, log: { file: "/log/opencode-plugin-yandex-ai-studio.log" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { level: "INFO" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { ...report.log, level: "debug" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { ...report.log, failures: "none" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, log: { ...report.log, path: "/log/x" } })).not.toEqual([])
    // What the OAuth sign-in keeps: only the named values go through.
    const token = { ...report.token, method: "oauth" }
    for (const extra of [{ refresh: "present" }, { refresh: "rejected" }, { key: "unreadable" }, { key: "not created yet" }]) {
      expect(validateSchema(debug, { ...report, token: { ...token, ...extra } })).toEqual([])
    }
    expect(validateSchema(debug, { ...report, token: { ...token, refresh: "maybe" } })).not.toEqual([])
    expect(validateSchema(debug, { ...report, token: { ...token, key: "missing" } })).not.toEqual([])
    const { log: _log, ...withoutLog } = report
    expect(validateSchema(debug, withoutLog)).not.toEqual([])
    expect(validateSchema(debug, { ...report, unknownOptions: ["modelsEndpoint"] })).toEqual([])
    expect(validateSchema(debug, { ...report, unknownOptions: [1] })).not.toEqual([])
    expect(validateSchema(debug, { ...report, unknownOptions: "modelsEndpoint" })).not.toEqual([])
    const full = {
      ...report,
      options: { profile: "sandbox", models: ["gpt://a/latest"], usageEndpoint: null },
      unknownOptions: ["modelPrefixes", "modelsEndpoint"],
      subscription: {
        folder: { id: "b1g", source: "yc", name: "the folder" },
        cloudId: "yc.c",
        cloudName: "the cloud",
        selected: { id: "s1", cloud_id: "yc.c", created_at: "2026-01-01T00:00:00Z" },
      },
      token: {
        state: "expired",
        refreshing: true,
        expiresAt: 1,
        preview: "t0ken-…(31)",
        method: "oauth",
        refresh: "none",
        refreshedAt: 1,
        key: "present",
      },
      models: { total: 1, configured: 0, remote: 1, fromSavedList: true, remoteCheckedAt: 1 },
      usage: { planType: "pro", primaryPercent: 1, secondaryPercent: 2, limitReached: false },
      log: { file: "/log/opencode-plugin-yandex-ai-studio.log", level: "DEBUG", failures: 3 },
    }
    expect(validateSchema(debug, full)).toEqual([])
    // While the folder is still being looked for, the report says so next to `folder: null`.
    expect(validateSchema(debug, { ...full, subscription: { folder: null, folderPending: true } })).toEqual([])
    // The mark says "still looking": it is a boolean.
    expect(validateSchema(debug, { ...full, subscription: { folder: null, folderPending: "yes" } })).not.toEqual([])
    // A folder of an unknown origin or without an id, a token in full, a state that does not
    // exist, a leftover of the options repeated in a section, and a section left out are rejected.
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "guess" } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { source: "yc" } } })).not.toEqual([])
    // The fields of the subscription come as strings, whatever the API gave.
    expect(validateSchema(debug, { ...full, subscription: { folder: null, selected: { id: 7 } } })).not.toEqual([])
    // The names of the folder and of its cloud come from Resource Manager, and the id of the cloud from there or from the subscription: one at a time or all.
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc" } } })).toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc", name: "the folder" } } })).toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc" }, cloudId: "yc.c" } })).toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc" }, cloudName: "the cloud" } })).toEqual([])
    // A name or an id is text.
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc", name: 7 } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc" }, cloudId: 7 } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, subscription: { folder: { id: "b1g", source: "yc" }, cloudName: ["the cloud"] } })).not.toEqual([])
    const { subscription: _subscription, ...withoutSubscription } = full
    expect(validateSchema(debug, withoutSubscription)).not.toEqual([])
    expect(validateSchema(debug, { ...full, token: { ...full.token, token: "t0ken-stored" } })).not.toEqual([])
    // The states without a sign-in come with the reason, in full.
    for (const state of ["interactive", "signed-out", "failed"]) {
      expect(validateSchema(debug, { ...full, token: { state, method: "yc", refreshing: false, error: "yc exited with code 1" } })).toEqual([])
    }
    // A state that does not exist, and a reason that is not text.
    expect(validateSchema(debug, { ...full, token: { ...full.token, state: "unknown" } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, token: { ...full.token, error: { code: 1 } } })).not.toEqual([])
    expect(validateSchema(debug, { ...full, settings: {} })).not.toEqual([])
    const { usage: _usage, ...withoutUsage } = full
    expect(validateSchema(debug, withoutUsage)).not.toEqual([])
  })

  test("token events conform once the lifecycle discriminator is removed", async () => {
    const waiting: TokenEvent[] = await tokenEvents((child) => child.interactiveLogin("t0ken-0123456789", 5_000))
    const succeeded: TokenEvent[] = await tokenEvents((child) => child.succeed("t0ken-0123456789"))
    const failed: TokenEvent[] = await tokenEvents((child) => child.closeAfter(1))
    const events = [...waiting, ...succeeded, ...failed]
    // The browser login of the first scenario is left unfinished, so it times out.
    expect(events.map((event) => event.type)).toEqual(["auth.waiting", "auth.failed", "auth.succeeded", "auth.failed"])
    for (const event of events) {
      const schema = eventSchema(event.type)
      const { type: _type, ...payload } = event
      expect(validateSchema(schema, payload, event.type)).toEqual([])
      // This is why setup() must strip `type` before emitting.
      expect(validateSchema(schema, event, event.type)).not.toEqual([])
    }
  })

  test("with a profile the events carry it", async () => {
    const [event] = await tokenEvents((child) => child.succeed("t0ken-0123456789"), { profile: "sandbox" })
    expect(event).toMatchObject({ type: "auth.succeeded", profile: "sandbox" })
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
