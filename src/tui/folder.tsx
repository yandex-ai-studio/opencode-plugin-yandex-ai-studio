import { TextAttributes } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { Show, createSignal, onCleanup } from "solid-js"
import type { FolderList, Report } from "../rpc.js"
import type { Attempt, WaitOptions } from "./rpc.js"
import { FOLDER_WINDOW } from "./text.js"
import { FolderPicker } from "./picker.js"
import { INSET } from "./window.js"

/**
 * How long the window of `/yc-switch-folder` waits for the lists of the
 * interface after the answer of the server part, and how often it reads
 * them. An object, for the tests of the interface part make the wait short.
 */
export const SETTLE = { limitMs: 5_000, pollMs: 100 }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Whether a model is one of the plugin: offered under its provider with an id of the folder `gpt://<folder>/<model>`. */
const ofFolder = (provider: string, folderId: string, model: { providerID: string; id: string } | undefined) =>
  model !== undefined && model.providerID === provider && model.id.startsWith(`gpt://${folderId}/`)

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
 *
 * A choice closes the window when two things are done: the round of the
 * server part (its answer says so) and the lists of the interface of this
 * window, which are read until they show the new folder (`settle`). The
 * report is shown when the window closes.
 */
export function FolderDialog(props: {
  context: Plugin.Context
  /** The provider the plugin offers its models under: the lists of the interface are read for its models. */
  providerID: () => string
  /** Asks the server part for the folders of the account; with `names` the answer waits for the names from Yandex Cloud. */
  load: (names: boolean, options: WaitOptions<FolderList>) => Promise<Attempt<FolderList>>
  /**
   * Asks the server part to switch the folder; the answer is the report of
   * the command, and it comes when the round of the server part is over:
   * the models of the new folder are offered, the sessions are moved and
   * the agents have the model of new sessions.
   */
  switchTo: (folderId: string, options: WaitOptions<Report>) => Promise<Attempt<Report>>
  /**
   * The folder is switched, and the interface of this window shows it: the
   * report is the window's caller's to show, and the window closes.
   */
  switched: (report: Report) => void
}) {
  const [list, setList] = createSignal<FolderList>()
  /** Why the folders could not be asked for: the method of the server part did not answer. */
  const [failure, setFailure] = createSignal<string>()
  let open = true
  onCleanup(() => {
    open = false
  })
  /**
   * Whether the lists of the interface of this window name the folder the
   * server part switched to: its models are among the offered ones, and
   * every agent that has a model of the plugin names a model that is
   * offered — an agent with a model of the folder before is the state
   * that has not settled yet.
   */
  const settled = (folderId: string) => {
    const provider = props.providerID()
    const models = props.context.data.location.model.list() ?? []
    const agents = props.context.data.location.agent.list() ?? []
    const offered = (model: { providerID: string; id: string }) => models.some((candidate) => candidate.id === model.id)
    return (
      models.some((model) => ofFolder(provider, folderId, model)) &&
      agents.every((agent) => {
        const model = agent.model
        return model === undefined || model.providerID !== provider || offered(model)
      })
    )
  }
  /**
   * Waits for the interface to show the switch. The server part answers
   * when its round is over, but the interface learns of it from events and
   * asks OpenCode for its lists anew; a session started before that runs on
   * a model the interface still keeps from the folder before, which is not
   * offered any more, or on a model of another provider that the interface
   * takes when none of ours is valid (seen on a loaded runner with
   * OpenCode 2.7.0). The lists are asked for anew here as well and read
   * again until they are right; when they are not in `SETTLE.limitMs`, the
   * window closes with the report all the same, for the switch is made.
   */
  const settle = async (folderId: string) => {
    const lists = props.context.data.location
    const limit = Date.now() + SETTLE.limitMs
    while (open && Date.now() < limit) {
      // A list that did not answer is read all the same, and asked for again.
      await Promise.all([lists.model.sync(), lists.agent.sync()]).catch(() => undefined)
      if (!open || settled(folderId)) return
      await sleep(SETTLE.pollMs)
    }
  }
  /** A switch is being made: the folders are not chosen again until it is over. */
  let switching = false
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

  const pick = (folderId: string) => {
    if (switching) return
    switching = true
    void props
      .switchTo(folderId, { alive: () => open })
      .then(async (attempt) => {
        if (!open) return
        if (!attempt.ok) {
          props.context.ui.toast.show({
            title: "Yandex AI Studio",
            message: `The folder was not switched: ${attempt.error}`,
            variant: "error",
            duration: 10_000,
          })
          return
        }
        // The server part switched the folder; the window closes when the interface of this window shows it.
        await settle(folderId)
        if (open) props.switched(attempt.value)
      })
      .finally(() => {
        switching = false
      })
  }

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
