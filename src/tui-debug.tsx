import type { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { debugLines, debugText, withRetries, type WindowLine } from "./tui-text.js"
import type { DebugReport } from "./rpc.js"
import { Window } from "./tui-window.js"

/**
 * The window of `/yc-debug`: what the plugin received and what it made of it.
 * The lines come from `debugLines`, so they can be checked without the TUI
 * runtime; the frame around them is `Window`.
 */
export function DebugDialog(props: { context: Plugin.Context; load: () => Promise<DebugReport> }) {
  const [report, setReport] = createSignal<DebugReport>()
  const [failure, setFailure] = createSignal<string>()

  // The server part may still be loading when the window is opened, so the
  // first failure is retried; "Collecting debug info…" stays until the last attempt.
  let open = true
  onCleanup(() => {
    open = false
  })
  void withRetries(props.load, { alive: () => open }).then((attempt) => {
    if (!open) return
    if (attempt.ok) setReport(attempt.value)
    else setFailure(attempt.error)
  })

  const lines = createMemo((): readonly WindowLine[] => {
    const value = report()
    return value === undefined ? [] : debugLines(value)
  })
  const text = () => {
    const value = report()
    return value === undefined ? undefined : debugText(value)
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
