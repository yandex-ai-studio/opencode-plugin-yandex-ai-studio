import type { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, onCleanup } from "solid-js"
import type { AnalyticsReport } from "../rpc.js"
import type { Attempt, WaitOptions } from "./rpc.js"
import { analyticsLines, analyticsText, REFRESH_KEY, type WindowLine } from "./text.js"
import { Window, type WindowAction } from "./window.js"

/**
 * The window of `/yc-analytics`: what became of the events of the analytics
 * of the directory the window is open in, and of the other directories as
 * the storage of the plugin holds their records. The lines come from `analyticsLines`, so they
 * can be checked without the TUI runtime; the frame around them is `Window`.
 *
 * `load` asks the server part for the report and waits while the server part
 * is not there yet (`src/tui/rpc.ts`); the window passes on what it alone
 * knows, whether it is still open. "Collecting the analytics…" stays until
 * the last attempt. The counters change while the window is open — a turn
 * makes events, and the queue sends them — so the key `r` asks the report
 * anew; what is on view stays until the new report comes.
 */
export function AnalyticsDialog(props: {
  context: Plugin.Context
  load: (options: WaitOptions<AnalyticsReport>) => Promise<Attempt<AnalyticsReport>>
}) {
  const [report, setReport] = createSignal<AnalyticsReport>()
  const [failure, setFailure] = createSignal<string>()
  let open = true
  onCleanup(() => {
    open = false
  })
  const ask = () =>
    void props.load({ alive: () => open }).then((attempt) => {
      if (!open) return
      if (!attempt.ok) {
        setFailure(attempt.error)
        return
      }
      setFailure(undefined)
      setReport(attempt.value)
    })
  ask()
  const actions: readonly WindowAction[] = [{ bind: REFRESH_KEY, title: "refresh", run: ask }]

  // The directory of the home of the user is shown as `~`: the paths of the worktrees are long, and the window is not.
  const home = () => process.env.HOME
  const lines = createMemo((): readonly WindowLine[] => {
    const value = report()
    return value === undefined ? [] : analyticsLines(value, Date.now(), home())
  })
  const text = () => {
    const value = report()
    return value === undefined ? undefined : analyticsText(value, Date.now(), home())
  }
  return (
    <Window
      context={props.context}
      id="analytics"
      title="Yandex AI Studio: analytics"
      noun="analytics"
      lines={lines}
      text={text}
      pending="Collecting the analytics…"
      failure={failure}
      actions={actions}
    />
  )
}
