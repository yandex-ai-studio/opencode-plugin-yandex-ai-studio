import { TextAttributes, createClipboard, createHostClipboard, createRendererClipboardAdapter, type ScrollBoxRenderable } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { For, Show, createSignal, onCleanup } from "solid-js"
import type { WindowLine } from "./tui-text.js"

/** The space on the left and on the right of the content; the dialogs of OpenCode use the same. */
const INSET = 3
/** The width of the column of names: every value starts at the same place. */
const LABEL_WIDTH = 20

/** The first letter in capitals: "debug info" → "Debug info". */
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * A window of the plugin (`/yc-debug`, `/yc-usage`), laid out like the `debug`
 * dialog of OpenCode: a header with the title and the way to close, rows of a
 * name and a value, and a footer with the keys. The lines come from
 * `src/tui-text.ts`, so they can be checked without the TUI runtime; this
 * only draws them.
 *
 * The dialog of OpenCode starts a quarter down the screen and has no height
 * limit of its own, so the body is limited here and scrolls with the arrow keys.
 */
export function Window(props: {
  context: Plugin.Context
  /** Tells the keys of this window apart from those of another one. */
  id: string
  title: string
  /** What the window shows when it is copied, in small letters: "debug info", "usage". */
  noun: string
  lines: () => readonly WindowLine[]
  /** The text for `c`; while it is `undefined` nothing is copied. */
  text: () => string | undefined
  /** The line shown while the data is on its way. */
  pending: string
  failure: () => string | undefined
}) {
  const [scroller, setScroller] = createSignal<ScrollBoxRenderable>()
  const [rows, setRows] = createSignal(props.context.renderer.height)
  const [copied, setCopied] = createSignal(false)

  // Taken from the screen around the body: the dialog's own space above and
  // below, the header, the footer and the gaps between the three.
  const bodyHeight = () => Math.max(6, rows() - Math.floor(rows() / 4) - 5)
  // The body scrolls only when there are more lines than fit in it.
  const scrollable = () => props.lines().length > bodyHeight()

  // The window follows a resize of the terminal.
  const renderer = props.context.renderer
  const resized = () => setRows(renderer.height)
  renderer.on("resize", resized)
  onCleanup(() => {
    renderer.off("resize", resized)
  })

  // Scrolling keys while the window is open. They act only here: the layer is
  // modal, and it is switched off as soon as the window is gone.
  // `c` copies the window as text, like the `debug` dialog of OpenCode does.
  // The same two ways as there: the clipboard of the system, and the
  // terminal, which may put the text into the clipboard or ignore it.
  const clipboard = createClipboard({
    host: createHostClipboard(),
    terminal: createRendererClipboardAdapter(props.context.renderer),
  })
  onCleanup(() => {
    void clipboard.dispose()
  })
  const copy = async () => {
    const value = props.text()
    if (value === undefined) return
    let result: Awaited<ReturnType<typeof clipboard.writeText>>
    try {
      result = await clipboard.writeText(value, { destination: "all-available", selection: "clipboard" })
    } catch (error) {
      props.context.ui.toast.show({
        message: `Could not copy the ${props.noun}: ${error instanceof Error ? error.message : String(error)}`,
        variant: "error",
      })
      return
    }
    const copiedToSystem = result.host.status === "written"
    // "attempted" only means the text was handed to the terminal.
    if (!copiedToSystem && result.terminal.status !== "attempted") {
      const reason = result.host.status === "failed" ? `: ${result.host.error.message}` : ""
      props.context.ui.toast.show({ message: `Could not copy the ${props.noun}${reason}`, variant: "error" })
      return
    }
    setCopied(true)
    props.context.ui.toast.show({
      message: copiedToSystem
        ? `${capitalised(props.noun)} copied to the clipboard`
        : `${capitalised(props.noun)} handed to the terminal; whether it is pasted depends on the terminal`,
      variant: "info",
    })
    setTimeout(() => setCopied(false), 2_000)
  }

  const key = `yandex-ai-studio.${props.id}`
  const title = (name: string) => `Yandex AI Studio: ${name} ${props.noun}`
  const by = (linesToScroll: number) => () => scroller()?.scrollBy(linesToScroll)
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: () => true,
    priority: 1000,
    commands: [
      { id: `${key}.copy`, title: title("copy"), bind: "c", run: copy },
      { id: `${key}.up`, title: "Yandex AI Studio: line up", bind: "up", run: by(-1) },
      { id: `${key}.down`, title: "Yandex AI Studio: line down", bind: "down", run: by(1) },
      { id: `${key}.page-up`, title: "Yandex AI Studio: page up", bind: "pageup", run: by(-20) },
      { id: `${key}.page-down`, title: "Yandex AI Studio: page down", bind: "pagedown", run: by(20) },
      { id: `${key}.top`, title: "Yandex AI Studio: to the start", bind: "home", run: () => scroller()?.scrollTo(0) },
      {
        id: `${key}.bottom`,
        title: "Yandex AI Studio: to the end",
        bind: "end",
        run: () => {
          const box = scroller()
          if (box !== undefined) box.scrollTo(box.scrollHeight)
        },
      },
    ],
  }))

  const drawLine = (line: WindowLine) => {
    // The theme is read on every render, so the colours follow the current one.
    const theme = props.context.theme
    if (line.kind === "heading") {
      return (
        <text fg={theme.text.muted} attributes={TextAttributes.BOLD}>
          {line.text}
        </text>
      )
    }
    const colour = line.feedback === undefined ? theme.text.base : theme.text.feedback[line.feedback].base
    return (
      <box flexDirection="row" gap={1}>
        <Show when={line.label !== ""}>
          <text flexShrink={0} fg={theme.text.muted}>
            {line.label.padEnd(LABEL_WIDTH)}
          </text>
        </Show>
        <text fg={colour} wrapMode="word">
          {line.text}
        </text>
      </box>
    )
  }

  return (
    <box paddingLeft={INSET} paddingRight={INSET} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text attributes={TextAttributes.BOLD} fg={props.context.theme.text.base}>
          {props.title}
        </text>
        <text fg={props.context.theme.text.muted} flexShrink={0}>
          esc
        </text>
      </box>
      <Show when={props.failure() !== undefined}>
        <text fg={props.context.theme.text.feedback.error.base}>{props.failure()}</text>
      </Show>
      <Show when={props.failure() === undefined && props.lines().length === 0 && props.text() === undefined}>
        <text fg={props.context.theme.text.muted}>{props.pending}</text>
      </Show>
      <scrollbox ref={setScroller} maxHeight={bodyHeight()} contentOptions={{ minHeight: 0 }} scrollbarOptions={{ visible: false }}>
        <For each={props.lines()}>{(line) => drawLine(line)}</For>
      </scrollbox>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={props.context.theme.text.muted}>{scrollable() ? "scroll ↑/↓" : ""}</text>
        <box flexDirection="row" gap={1}>
          <text fg={copied() ? props.context.theme.text.feedback.success.base : props.context.theme.text.muted}>
            {copied() ? "✓ copied" : "copy"}
          </text>
          <text fg={props.context.theme.text.muted}>c</text>
        </box>
      </box>
    </box>
  )
}
