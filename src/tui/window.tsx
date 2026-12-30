import { TextAttributes, createClipboard, createHostClipboard, createRendererClipboardAdapter, type ScrollBoxRenderable } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createSignal, onCleanup } from "solid-js"
import { scrollHint, type WindowLine } from "./text.js"

/** The space on the left and on the right of the content; the dialogs of OpenCode use the same. */
export const INSET = 3
/** The width of the column of names: every value starts at the same place. */
const LABEL_WIDTH = 20

/**
 * The rows of the window around its body, from the top of the window to its
 * bottom: the padding of the dialog of OpenCode above it, the title, the two
 * gaps (from the title to the body and from the body to the footer), the
 * footer and the padding under it.
 */
export const FRAME_ROWS = 6
/** Free rows above the window and the same below it: the window does not touch the edges of the screen. */
export const EDGE_ROWS = 1

/** The widths of the dialogs of OpenCode by their size, in columns (`dialogWidth` in `packages/tui/src/ui/dialog.tsx` of OpenCode 2.5.1). */
const DIALOG_WIDTH = { medium: 60, large: 88, xlarge: 116 } as const
export type WindowSize = keyof typeof DIALOG_WIDTH

/**
 * The columns a window of the plugin has for its content in the dialog of
 * OpenCode of the size: the dialog is as wide as `DIALOG_WIDTH` says, or as
 * wide as the terminal less its two edges when that is narrower, and the
 * window keeps `INSET` columns free on each side.
 */
export function windowColumns(size: WindowSize, columns: number): number {
  return Math.max(1, Math.min(DIALOG_WIDTH[size], columns - 2) - 2 * INSET)
}

/**
 * How many rows the body of the window may take on a screen `rows` rows high:
 * all the screen that is left around the frame of the window and around the
 * free rows at its edges. The whole window, the footer with its keys included,
 * is on the screen at any height; a body with more lines than this scrolls.
 */
export function bodyHeight(rows: number): number {
  return Math.max(1, rows - FRAME_ROWS - 2 * EDGE_ROWS)
}

/** The first letter in capitals: "debug info" → "Debug info". */
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * The letters of the Cyrillic layout (ЙЦУКЕН) that stand on the keys of the
 * letter keys of the windows. A terminal reports the letter of the layout the
 * user is in, not the key itself, unless it supports the kitty keyboard
 * protocol with the base layout key — kitty, WezTerm and Ghostty do, VTE
 * (GNOME Terminal) does not. A key of a window is bound to its twin as well,
 * so that it works in the Russian layout in any terminal.
 */
const CYRILLIC_TWINS: Readonly<Record<string, readonly string[]>> = { c: ["с"], m: ["ь"], r: ["к"] }

/** The keys that stand for the key `bind` on the layouts the windows know: the key itself and its twins. */
export const keysOf = (bind: string): readonly string[] => [bind, ...(CYRILLIC_TWINS[bind] ?? [])]

/**
 * A key of a window besides `c`: what it does, named in the footer of the
 * window. A line of the body may name the key by its `action`, and a click on
 * the line does the same.
 */
export interface WindowAction {
  /** The key, the way `bind` of a command of the keymap takes it. */
  readonly bind: string
  /** What the key does, as the footer of the window names it: "manage subscriptions". */
  readonly title: string
  readonly run: () => void
}

/**
 * A window of the plugin (`/yc-debug`, `/yc-usage`), laid out like the `debug`
 * dialog of OpenCode: a header with the title and the way to close, rows of a
 * name and a value, and a footer with the keys. The lines come from
 * `text.ts`, so they can be checked without the TUI runtime; this
 * only draws them.
 *
 * The dialog of OpenCode has no height limit of its own and does not scroll,
 * so the body is limited here (see `bodyHeight`) and is a scroll box: a long
 * body is scrolled with the arrow keys, the mouse wheel and the scrollbar,
 * and the footer says which rows are on view. The limit keeps the whole
 * window on the screen wherever the host puts it: a quarter of the way down
 * the screen by default, or in the middle when the caller asks for a centred
 * window, which would otherwise be cut off at both its ends.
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
  /** Keys of this window besides `c`, named in its footer; a line of the body names one by its `action` and does it on a click. */
  actions?: readonly WindowAction[]
}) {
  const [scroller, setScroller] = createSignal<ScrollBoxRenderable>()
  const [rows, setRows] = createSignal(props.context.renderer.height)
  const [copied, setCopied] = createSignal(false)
  /** Counted up whenever the body or the place in it changes, so that what depends on it is drawn again. */
  const [layout, setLayout] = createSignal(0)

  // The window follows a resize of the terminal.
  const renderer = props.context.renderer
  const resized = () => setRows(renderer.height)
  renderer.on("resize", resized)
  onCleanup(() => {
    renderer.off("resize", resized)
  })

  // The body is asked what is on view: it knows how many rows its lines take
  // (a line may wrap), and it reports every change of that and of the place in it.
  createEffect(() => {
    const box = scroller()
    if (box === undefined) return
    const changed = () => setLayout((count) => count + 1)
    box.content.on("resize", changed)
    box.viewport.on("resize", changed)
    box.verticalScrollBar.on("change", changed)
    // The sizes are known after the first layout, which is still to come.
    box.afterLayout(changed)
    onCleanup(() => {
      box.content.off("resize", changed)
      box.viewport.off("resize", changed)
      box.verticalScrollBar.off("change", changed)
    })
  })

  // The footer names the keys and the rows on view while the body scrolls.
  const hint = () => {
    layout()
    const box = scroller()
    return box === undefined ? "" : scrollHint(box.scrollTop, box.viewport.height, box.scrollHeight)
  }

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
  /** A command of the keymap for the key `bind` and for each of its twins on other layouts (see `keysOf`). */
  const byKey = (id: string, name: string, bind: string, run: () => void) =>
    keysOf(bind).map((k, index) => ({ id: index === 0 ? id : `${id}.twin-${index}`, title: name, bind: k, run }))
  const by = (linesToScroll: number) => () => scroller()?.scrollBy(linesToScroll)
  const page = (direction: -1 | 1) => () => {
    const box = scroller()
    // A page is the body without its last row: that row is the first one of the next page.
    box?.scrollBy(direction * Math.max(1, box.viewport.height - 1))
  }
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: () => true,
    priority: 1000,
    commands: [
      ...byKey(`${key}.copy`, title("copy"), "c", copy),
      ...(props.actions ?? []).flatMap((action) => byKey(`${key}.${action.bind}`, `Yandex AI Studio: ${action.title}`, action.bind, action.run)),
      { id: `${key}.up`, title: "Yandex AI Studio: line up", bind: "up", run: by(-1) },
      { id: `${key}.down`, title: "Yandex AI Studio: line down", bind: "down", run: by(1) },
      { id: `${key}.page-up`, title: "Yandex AI Studio: page up", bind: "pageup", run: page(-1) },
      { id: `${key}.page-down`, title: "Yandex AI Studio: page down", bind: "pagedown", run: page(1) },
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

  /** What a click on the line does, when the line names an action of the window; nothing otherwise. */
  const clickOf = (line: WindowLine) => {
    const action = (props.actions ?? []).find((candidate) => candidate.bind === line.action)
    return action === undefined ? {} : { onMouseUp: () => action.run() }
  }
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
          <text flexShrink={0} fg={theme.text.muted} {...clickOf(line)}>
            {line.label.padEnd(LABEL_WIDTH)}
          </text>
        </Show>
        <text fg={colour} wrapMode="word" {...clickOf(line)}>
          {line.text}
        </text>
      </box>
    )
  }

  // The scrollbar comes with the scroll box: it is drawn while the body
  // scrolls and not otherwise, in the colours of the theme.
  const scrollbar = () => {
    const theme = props.context.theme
    return { trackOptions: { foregroundColor: theme.scrollbar.base, backgroundColor: theme.background.base } }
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
      <scrollbox ref={setScroller} maxHeight={bodyHeight(rows())} contentOptions={{ minHeight: 0 }} scrollbarOptions={scrollbar()}>
        <For each={props.lines()}>{(line) => drawLine(line)}</For>
      </scrollbox>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={props.context.theme.text.muted}>{hint()}</text>
        <box flexDirection="row" gap={2}>
          <For each={props.actions ?? []}>
            {(action) => (
              <box flexDirection="row" gap={1}>
                <text fg={props.context.theme.text.muted}>{action.title}</text>
                <text fg={props.context.theme.text.muted}>{action.bind}</text>
              </box>
            )}
          </For>
          <box flexDirection="row" gap={1}>
            <text fg={copied() ? props.context.theme.text.feedback.success.base : props.context.theme.text.muted}>
              {copied() ? "✓ copied" : "copy"}
            </text>
            <text fg={props.context.theme.text.muted}>c</text>
          </box>
        </box>
      </box>
    </box>
  )
}
