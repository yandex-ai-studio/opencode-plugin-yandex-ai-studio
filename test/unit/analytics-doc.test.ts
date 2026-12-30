/**
 * The document of the analytics (`ANALYTICS.md`) and the code tell the same:
 * every event of `ANALYTICS_EVENTS` is in the table of the document with the
 * same fields, and the document says how to switch the analytics off and what
 * is never sent. A new event or field that is not written about fails here.
 */
import { describe, expect, test } from "bun:test"
import { ANALYTICS_EVENTS, ANALYTICS_PREFIX, type AnalyticsType } from "../../src/analytics.js"

// The endings of the lines are not relied upon: on Windows the checkout has CRLF.
const document = (await Bun.file(new URL("../../ANALYTICS.md", import.meta.url)).text()).replaceAll("\r\n", "\n")

/** The rows of the table of the events: the name and the fields named in the last column. */
function documented(): Map<string, { fields: Set<string>; sameAs?: string; plus: string[] }> {
  const rows = new Map<string, { fields: Set<string>; sameAs?: string; plus: string[] }>()
  for (const line of document.split("\n")) {
    const match = /^\| `(opencode\.[a-z_]+)` \|.*\| (.*) \|$/.exec(line)
    if (match === null) continue
    const [, name, last] = match
    const sameAs = /те же поля, что у `([a-z_.]+)`/.exec(last)
    const plus = /плюс (.*)$/.exec(sameAs === null ? "" : last)
    const named = (text: string) => [...text.matchAll(/`([a-z_]+)`/g)].map(([, field]) => field)
    rows.set(name, { fields: new Set(named(sameAs === null ? last : "")), ...(sameAs === null ? {} : { sameAs: sameAs[1] }), plus: plus === null ? [] : named(plus[1]) })
  }
  // "The same fields as X, plus …" is resolved to the fields themselves.
  for (const row of rows.values()) {
    if (row.sameAs === undefined) continue
    const base = rows.get(row.sameAs)
    if (base === undefined) throw new Error(`the document says "the same fields as ${row.sameAs}", and there is no such row`)
    row.fields = new Set([...base.fields, ...row.plus])
  }
  return rows
}

describe("ANALYTICS.md", () => {
  test("every event of the code is in the table with its fields, and no other is", () => {
    const rows = documented()
    expect([...rows.keys()].sort()).toEqual(Object.keys(ANALYTICS_EVENTS).sort())
    for (const [name, { fields }] of Object.entries(ANALYTICS_EVENTS) as [AnalyticsType, { fields: readonly string[] }][]) {
      const row = rows.get(name)
      expect(row, name).toBeDefined()
      expect([...row!.fields].sort(), name).toEqual([...new Set(fields)].sort())
    }
  })

  test("the names of the events start with the prefix and are spelled with underscores", () => {
    for (const name of Object.keys(ANALYTICS_EVENTS)) {
      expect(name.startsWith(ANALYTICS_PREFIX)).toBe(true)
      expect(name.slice(ANALYTICS_PREFIX.length)).toMatch(/^[a-z]+(_[a-z]+)*$/)
    }
  })

  test("the document says what is never sent, how the events are linked to the account, and how to switch it off", () => {
    expect(document).toContain("## Что не отправляется")
    // What is never sent stands before what is sent: the reader meets it first.
    expect(document.indexOf("## Что не отправляется")).toBeLessThan(document.indexOf("## Какие события отправляются"))
    expect(document).toContain("## Связь с аккаунтом")
    expect(document).toContain('"analytics": false')
    // The address has no option of its own: the events go to the host of the models (`baseURL`), and one option switches them off.
    expect(document).not.toContain("analyticsEndpoint")
  })

  test("the steps of the errors of the plugin in the table of the document are the ones the plugin reports", () => {
    for (const step of ["sign-in", "oauth", "account", "models-listing", "quota", "subscriptions", "request"]) {
      expect(document).toContain(`| \`${step}\` |`)
    }
  })
})
