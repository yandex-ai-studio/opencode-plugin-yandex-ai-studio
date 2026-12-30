import type { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, onCleanup } from "solid-js"
import type { Report, UsageRefresh } from "../rpc.js"
import { usageLines, usageText, MANAGE_KEY } from "./text.js"
import type { Attempt, WaitOptions } from "./rpc.js"
import { Window, type WindowAction } from "./window.js"

/**
 * The window of `/yc-usage`: the plan of the subscription and how much of both
 * quota windows is used, with the time left before each one resets. The quota
 * is asked for when the window opens, so the numbers are fresh; when the API
 * does not answer, the window says so and stays open.
 *
 * The key `m`, or a click on the row about the subscriptions, opens the page
 * where the subscriptions are managed, in the browser: `manage` asks the
 * server part for it. The browser that opens is the report itself, so nothing
 * is shown then; the server part answers with a report only when the page
 * could not be opened, and that report — like a request that did not reach
 * the server part — is shown as a toast.
 *
 * `load` asks the server part and waits while the server part is not there
 * yet (`src/tui/rpc.ts`); the window passes on what it alone knows, whether
 * it is still open. "Fetching the usage…" stays until the last attempt.
 */
export function UsageDialog(props: {
  context: Plugin.Context
  load: (options: WaitOptions<UsageRefresh>) => Promise<Attempt<UsageRefresh>>
  /**
   * Asks the server part to open the page of the subscriptions in the browser.
   * It answers with nothing when the browser is opening, and with a report
   * when the page could not be opened.
   */
  manage: (options: WaitOptions<Report | null>) => Promise<Attempt<Report | null>>
}) {
  const [result, setResult] = createSignal<UsageRefresh>()
  let open = true
  onCleanup(() => {
    open = false
  })
  const failed = (error: string) => ({ usage: null, error: `Could not get the usage data: ${error}` })
  void props.load({ alive: () => open }).then((attempt) => {
    if (!open) return
    // An answer without data is reported the way a failure is.
    setResult(attempt.ok && attempt.value ? attempt.value : failed(attempt.ok ? "the answer was empty" : attempt.error))
  })

  const manage = async () => {
    const attempt = await props.manage({ alive: () => open })
    if (!open) return
    // The browser that opens is the report itself: the server part answers with nothing then, and no toast is shown.
    const report: Report | null = attempt.ok ? attempt.value : { text: `The request did not reach the plugin: ${attempt.error}`, variant: "error" }
    if (report === null) return
    props.context.ui.toast.show({ title: "Yandex AI Studio", message: report.text, variant: report.variant, duration: 10_000 })
  }
  const actions: readonly WindowAction[] = [{ bind: MANAGE_KEY, title: "manage subscriptions", run: () => void manage() }]

  const lines = createMemo(() => usageLines(result()))
  const text = () => {
    const value = result()
    return value === undefined ? undefined : usageText(value)
  }
  return (
    <Window
      context={props.context}
      id="usage"
      title="Yandex AI Studio: usage"
      noun="usage"
      lines={lines}
      text={text}
      pending="Fetching the usage…"
      failure={() => undefined}
      actions={actions}
    />
  )
}
