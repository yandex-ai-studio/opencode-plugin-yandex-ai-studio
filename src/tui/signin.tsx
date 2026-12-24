import { TextAttributes } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { For } from "solid-js"
import type { Accessor } from "solid-js"
import type { SignInStage } from "../rpc.js"
import { signInWindowLines, SIGN_IN_WINDOW } from "./text.js"
import { INSET } from "./window.js"

/**
 * The window of the sign-in. It follows the stage of the sign-in, which the
 * server part keeps in the storage of the plugin (`src/signin-stage.ts`), so
 * it shows the same thing in every window of OpenCode: a browser is open and
 * waits for the sign-in; or the attempt failed, and the window stays with
 * the reason until the user closes it. What is shown is decided by the
 * stage alone (`signInWindowLines` in `text.ts`, so it can be checked
 * without the TUI runtime); this only draws, and draws again when the stage
 * changes.
 *
 * The window has no key of its own: `esc` in the header is the way to close
 * it, as in the other windows. Closing it is the user's doing in every case
 * (Esc, Ctrl+C, another window taking its place) and means the same thing:
 * the window is to close in every window of OpenCode, and a sign-in that
 * was waited for is cancelled. That is told by the callback the caller gave
 * to `dialog.show`; the window itself is closed here when the stage becomes
 * `closed`. There is no `enter` on purpose: closing the window cancels the
 * sign-in, and `enter` is pressed too easily by habit to do that.
 */
export function SignInWindow(props: { context: Plugin.Context; stage: Accessor<SignInStage | undefined> }) {
  // The theme is read on every render, so the colours follow the current one.
  const theme = () => props.context.theme
  const colour = (tone: "base" | "muted" | "error") =>
    tone === "base" ? theme().text.base : tone === "error" ? theme().text.feedback.error.base : theme().text.muted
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
      <For each={signInWindowLines(props.stage())}>{(line) => <text fg={colour(line.tone)}>{line.text}</text>}</For>
    </box>
  )
}
