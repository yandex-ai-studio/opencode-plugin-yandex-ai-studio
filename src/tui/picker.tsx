import { TextAttributes } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import type { Accessor } from "solid-js"
import type { FolderChoice } from "../rpc.js"
import { folderLines } from "./text.js"
import { windowColumns, type WindowSize } from "./window.js"

/**
 * The list of the folders of the account, for the window of the sign-in
 * (the stage `choose`) and for the window of `/yc-switch-folder`: two lines
 * per folder (`folderLines`), one folder under the cursor, moved with the
 * arrow keys; `enter` tells the folder to `pick`, and so does a click on
 * any line of a folder (the mouse is captured by OpenCode itself, and a text
 * of the plugin gets the click like a text of OpenCode): the cursor moves to
 * the folder, and it is picked. The keys are a layer of their own, modal: it
 * lives as long as the window does. The list may change while the window is
 * open (the names come from Yandex Cloud): the cursor stays on the folder it
 * is on. Every window of OpenCode has a cursor of its own: the list is the
 * same everywhere.
 *
 * The lines are cut to the width of the window (`size`, the size of the
 * dialog of OpenCode), so that a long name does not wrap a line; the window
 * follows a resize of the terminal.
 *
 * What the choice does is the caller's: the window of the sign-in asks the
 * server part to take the folder for the sign-in that waits for it, the
 * window of `/yc-switch-folder` asks for the switch.
 */
export function FolderPicker<Folder extends FolderChoice>(props: {
  context: Plugin.Context
  folders: Accessor<readonly Folder[]>
  /** Whether a folder is the one the plugin works with now; the window of the sign-in says that of none. */
  current?: (folder: Folder) => boolean
  pick: (folderId: string) => void
  /** The size of the dialog of OpenCode the window is shown in. */
  size: WindowSize
}) {
  const [cursor, setCursor] = createSignal(0)
  const last = () => Math.max(0, props.folders().length - 1)
  // The cursor is kept on the list as it is now: a list that grew or shrank never leaves it past the end.
  const index = createMemo(() => Math.min(cursor(), last()))
  // The window follows a resize of the terminal: the lines are cut to its width.
  const renderer = props.context.renderer
  const [columns, setColumns] = createSignal(renderer.width)
  const resized = () => setColumns(renderer.width)
  renderer.on("resize", resized)
  onCleanup(() => {
    renderer.off("resize", resized)
  })
  const key = "yandex-ai-studio.folder-picker"
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: () => true,
    priority: 1000,
    commands: [
      { id: `${key}.up`, title: "Yandex AI Studio: folder up", bind: "up", run: () => setCursor(Math.max(0, index() - 1)) },
      { id: `${key}.down`, title: "Yandex AI Studio: folder down", bind: "down", run: () => setCursor(Math.min(last(), index() + 1)) },
      {
        id: `${key}.choose`,
        title: "Yandex AI Studio: choose the folder",
        bind: "enter",
        run: () => {
          const folder = props.folders()[index()]
          if (folder !== undefined) props.pick(folder.id)
        },
      },
    ],
  }))
  const lines = createMemo(() => folderLines(props.folders(), index(), props.current, windowColumns(props.size, columns())))
  /**
   * What a click on a line of a folder does: the cursor moves to the folder,
   * and it is picked — as `enter` does with the folder under the cursor.
   */
  const choose = (folder: number) => {
    setCursor(folder)
    const picked = props.folders()[folder]
    if (picked !== undefined) props.pick(picked.id)
  }

  // The theme is read on every render, so the colours follow the current one.
  const colour = (tone: "base" | "muted" | "selected") =>
    tone === "muted" ? props.context.theme.text.muted : props.context.theme.text.base
  return (
    <box flexDirection="column">
      <For each={lines()}>
        {(line) => (
          <box flexDirection="row">
            <text
              fg={colour(line.tone)}
              attributes={line.tone === "selected" ? TextAttributes.BOLD : 0}
              onMouseUp={() => choose(line.folder)}
            >
              {line.text}
            </text>
            <Show when={line.tail}>
              {(tail) => (
                <text fg={props.context.theme.text.feedback[tail().feedback].base} onMouseUp={() => choose(line.folder)}>
                  {tail().text}
                </text>
              )}
            </Show>
          </box>
        )}
      </For>
    </box>
  )
}
