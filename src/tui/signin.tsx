import { TextAttributes } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { Show } from "solid-js"
import { SIGN_IN_WINDOW } from "./text.js"
import { INSET } from "./window.js"

/**
 * The window of attention: a browser is open for the sign-in (`yc` opened it,
 * or it is the OAuth sign-in) and the plugin waits for it.
 * It says what is waited for and how to cancel it. The texts are in
 * `text.ts`, so they can be checked without the TUI runtime; this only draws.
 *
 * The window has no key of its own: `esc` in the header is the way to close
 * it, as in the other windows, and the text says that closing cancels the
 * sign-in. The window is closed by the caller when the attempt ends; closing
 * it in any other way (Esc, Ctrl+C, another window taking its place) means
 * the user cancels the sign-in, and that is told by the callback the caller
 * gave to `dialog.show`. There is no `enter` on purpose: closing the window
 * cancels the sign-in, and `enter` is pressed too easily by habit to do that.
 */
export function SignInWindow(props: {
  context: Plugin.Context
  /** How the plugin signs in; `yc` when the server part did not say. */
  method?: "yc" | "oauth"
  /** The `yc` profile that is signing in; undefined without the option `profile`. */
  profile?: string
  /** How long the browser sign-in may take. */
  timeoutMs: number
}) {
  // The theme is read on every render, so the colours follow the current one.
  const theme = () => props.context.theme
  return (
    <box paddingLeft={INSET} paddingRight={INSET} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text attributes={TextAttributes.BOLD} fg={theme().text.base}>
          {SIGN_IN_WINDOW.title}
        </text>
        <text fg={theme().text.muted} flexShrink={0}>
          esc
        </text>
      </box>
      <text fg={theme().text.base}>{props.method === "oauth" ? SIGN_IN_WINDOW.leadOauth : SIGN_IN_WINDOW.lead}</text>
      <text fg={theme().text.muted}>{SIGN_IN_WINDOW.waiting(props.timeoutMs)}</text>
      <Show when={props.profile !== undefined}>
        <text fg={theme().text.muted}>{SIGN_IN_WINDOW.profile(props.profile!)}</text>
      </Show>
    </box>
  )
}
