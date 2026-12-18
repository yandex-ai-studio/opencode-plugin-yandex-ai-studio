import { TextAttributes } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { Show } from "solid-js"
import { SIGN_IN_WINDOW } from "./text.js"
import { INSET } from "./window.js"

/**
 * The window of attention: `yc` opened a browser and waits for the sign-in.
 * It says what is waited for and how to cancel it. The texts are in
 * `text.ts`, so they can be checked without the TUI runtime; this only draws.
 *
 * The window is closed by the caller when the attempt ends. Closing it in any
 * other way (`enter`, Esc, Ctrl+C, another window taking its place) means
 * the user cancels the sign-in: Esc and the others go through the callback
 * the caller gave to `dialog.show`, `enter` calls `onCancel` here.
 */
export function SignInWindow(props: {
  context: Plugin.Context
  /** The `yc` profile that is signing in; undefined without the option `profile`. */
  profile?: string
  /** How long the browser sign-in may take. */
  timeoutMs: number
  /** Cancels the sign-in and closes the window. */
  onCancel: () => void
}) {
  // The key of the action acts only while the window is open: the layer is
  // modal and lives as long as this component.
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: () => true,
    priority: 1000,
    commands: [
      {
        id: "yandex-ai-studio.sign-in.cancel",
        title: "Yandex AI Studio: cancel the sign-in",
        bind: SIGN_IN_WINDOW.key,
        run: props.onCancel,
      },
    ],
  }))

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
      <text fg={theme().text.base}>{SIGN_IN_WINDOW.lead}</text>
      <text fg={theme().text.muted}>{SIGN_IN_WINDOW.waiting(props.timeoutMs)}</text>
      <Show when={props.profile !== undefined}>
        <text fg={theme().text.muted}>{SIGN_IN_WINDOW.profile(props.profile!)}</text>
      </Show>
      <box flexDirection="row" gap={1} flexShrink={0}>
        <text fg={theme().text.feedback.warning.base}>{SIGN_IN_WINDOW.action}</text>
        <text fg={theme().text.muted}>{SIGN_IN_WINDOW.key}</text>
      </box>
    </box>
  )
}
