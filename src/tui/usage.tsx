import type { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, onCleanup } from "solid-js"
import type { UsageRefresh } from "../rpc.js"
import { usageLines, usageText } from "./text.js"
import { Window } from "./window.js"

/**
 * The window of `/yc-usage`: the plan of the subscription and how much of both
 * quota windows is used, with the time left before each one resets. The quota
 * is asked for when the window opens, so the numbers are fresh; when the API
 * does not answer, the window says so and stays open.
 */
export function UsageDialog(props: {
  context: Plugin.Context
  load: () => Promise<UsageRefresh>
  /** Called when the window is closed. */
  onClose: () => void
}) {
  const [result, setResult] = createSignal<UsageRefresh>()
  let open = true
  onCleanup(() => {
    open = false
    props.onClose()
  })
  const failed = (error: unknown) => ({ usage: null, error: `Could not get the usage data: ${describe(error)}` })
  void props.load().then(
    (value) => {
      if (open) setResult(value)
    },
    (error: unknown) => {
      if (open) setResult(failed(error))
    },
  )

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
    />
  )
}

/** The message of an error of any shape, as the RPC client gives them. */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === "string" ? message : String(error)
}
