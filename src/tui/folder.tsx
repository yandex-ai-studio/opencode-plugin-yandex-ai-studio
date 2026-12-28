import { TextAttributes } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { Show, createSignal, onCleanup } from "solid-js"
import type { FolderList, Report } from "../rpc.js"
import type { Attempt, WaitOptions } from "./rpc.js"
import { FOLDER_WINDOW } from "./text.js"
import { FolderPicker } from "./picker.js"
import { INSET } from "./window.js"

/**
 * The window of `/yc-switch-folder`: the folders of the account, one of
 * them the one Yandex AI Studio works with now, to choose another — or the
 * same — with the arrow keys and `enter`. The window opens in the window of
 * OpenCode where the command was given; the choice holds in every window,
 * for it is the account of the token that changes (`chooseFolder`).
 *
 * The list is the one of the window of the sign-in (`FolderPicker`). The
 * folders are asked of the server part twice: the ids come at once, and the
 * names follow from Yandex Cloud when it answers — within a few seconds —
 * or the window keeps the ids. When there is nothing to choose — no
 * sign-in, or the option `folderId` names the folder — the window says why
 * and stays until the user closes it. Closing the window without choosing
 * changes nothing.
 *
 * The window takes the wide dialog of OpenCode (`large`): the list has two
 * columns and the mark of the current folder, and its lines are cut to the
 * width of the window rather than wrapped.
 */
export function FolderDialog(props: {
  context: Plugin.Context
  /** Asks the server part for the folders of the account; with `names` the answer waits for the names from Yandex Cloud. */
  load: (names: boolean, options: WaitOptions<FolderList>) => Promise<Attempt<FolderList>>
  /** Asks the server part to switch the folder; the answer is the report of the command. */
  switchTo: (folderId: string, options: WaitOptions<Report>) => Promise<Attempt<Report>>
  /** The server part switched the folder: the report is the window's caller's to show, and the window closes. */
  switched: (report: Report) => void
}) {
  const [list, setList] = createSignal<FolderList>()
  /** Why the folders could not be asked for: the method of the server part did not answer. */
  const [failure, setFailure] = createSignal<string>()
  let open = true
  onCleanup(() => {
    open = false
  })
  // The ids come at once; the names follow from Yandex Cloud, or do not: the window keeps the ids then.
  void props
    .load(false, { alive: () => open })
    .then(async (attempt) => {
      if (!open) return
      if (!attempt.ok) {
        setFailure(attempt.error)
        return
      }
      setList(attempt.value)
      if (attempt.value.folders.length === 0) return
      const named = await props.load(true, { alive: () => open })
      if (open && named.ok) setList(named.value)
    })
    .catch((err: unknown) => setFailure(err instanceof Error ? err.message : String(err)))

  const pick = (folderId: string) =>
    void props.switchTo(folderId, { alive: () => open }).then((attempt) => {
      if (!open) return
      if (attempt.ok) {
        props.switched(attempt.value)
        return
      }
      props.context.ui.toast.show({
        title: "Yandex AI Studio",
        message: `The folder was not switched: ${attempt.error}`,
        variant: "error",
        duration: 10_000,
      })
    })

  // The theme is read on every render, so the colours follow the current one.
  const theme = () => props.context.theme
  /** The reason there is nothing to choose, from the server part or from its silence. */
  const reason = () => failure() ?? list()?.reason
  const folders = () => list()?.folders ?? []
  return (
    <box paddingLeft={INSET} paddingRight={INSET} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text attributes={TextAttributes.BOLD} fg={theme().text.base}>
          {FOLDER_WINDOW.title}
        </text>
        <text fg={theme().text.muted} flexShrink={0}>
          esc
        </text>
      </box>
      <text fg={theme().text.base}>{FOLDER_WINDOW.lead}</text>
      <Show when={reason() !== undefined}>
        <text fg={theme().text.feedback.error.base}>{reason()}</text>
        <text fg={theme().text.muted}>{FOLDER_WINDOW.close}</text>
      </Show>
      <Show when={folders().length > 0}>
        <FolderPicker context={props.context} folders={folders} current={(folder) => folder.current} pick={pick} size="large" />
        <text fg={theme().text.muted}>{FOLDER_WINDOW.picks}</text>
      </Show>
      <Show when={reason() === undefined && folders().length === 0}>
        <text fg={theme().text.muted}>{FOLDER_WINDOW.loading}</text>
      </Show>
    </box>
  )
}
