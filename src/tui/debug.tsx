import type { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { debugLines, debugText, type WindowLine } from "./text.js"
import type { DebugReport } from "../rpc.js"
import type { Attempt, WaitOptions } from "./rpc.js"
import { Window } from "./window.js"
import type { Visibility } from "./visibility.js"

/**
 * The window of `/yc-debug`: what the plugin received and what it made of it.
 * The lines come from `debugLines`, so they can be checked without the TUI
 * runtime; the frame around them is `Window`.
 *
 * `load` asks the server part for the report and waits while the server part
 * is not there yet (`src/tui/rpc.ts`); the window passes on what it alone
 * knows, whether it is still open. "Collecting debug info…" stays until the
 * last attempt.
 *
 * The report comes from the server part; whether the indicators of the plugin
 * are shown follows the screen, so that one decision comes from the interface
 * part (`visibility`), and the window says it next to the models.
 */
export function DebugDialog(props: {
  context: Plugin.Context
  load: (options: WaitOptions<DebugReport>) => Promise<Attempt<DebugReport>>
  /** The decision of the interface part about its indicators on the screen that is on. */
  visibility: () => Visibility
}) {
  const [report, setReport] = createSignal<DebugReport>()
  const [failure, setFailure] = createSignal<string>()

  let open = true
  onCleanup(() => {
    open = false
  })
  void props.load({ alive: () => open }).then((attempt) => {
    if (!open) return
    if (attempt.ok) setReport(attempt.value)
    else setFailure(attempt.error)
  })

  const lines = createMemo((): readonly WindowLine[] => {
    const value = report()
    return value === undefined ? [] : debugLines(value, Date.now(), props.visibility())
  })
  const text = () => {
    const value = report()
    return value === undefined ? undefined : debugText(value, Date.now(), props.visibility())
  }
  return (
    <Window
      context={props.context}
      id="debug"
      title="Yandex AI Studio: debug"
      noun="debug info"
      lines={lines}
      text={text}
      pending="Collecting debug info…"
      failure={failure}
    />
  )
}
