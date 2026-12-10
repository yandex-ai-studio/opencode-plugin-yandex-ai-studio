import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { debugLines, type DebugLine, withRetries } from "./tui-text.js"
import type { DebugReport } from "./rpc.js"

/** The narrowest the names of the values are; a longer name widens the column. */
const MIN_LABEL_WIDTH = 20

/**
 * The window of `/yc-debug`: what the plugin received, what it made of it,
 * the token, the models and the quota. The lines come from `debugLines`, so
 * they can be checked without the TUI runtime; this only draws them.
 *
 * The dialog of OpenCode starts a quarter down the screen and has no height
 * limit of its own, so the body is limited here and scrolls with the arrow keys.
 */
export function DebugDialog(props: { context: Plugin.Context; load: () => Promise<DebugReport> }) {
  const [report, setReport] = createSignal<DebugReport>()
  const [failure, setFailure] = createSignal<string>()
  const [scroller, setScroller] = createSignal<ScrollBoxRenderable>()
  const [rows, setRows] = createSignal(props.context.renderer.height)

  // The server part may still be loading when the window is opened, so the
  // first failure is retried; "Собираем сведения…" stays until the last attempt.
  let open = true
  onCleanup(() => {
    open = false
  })
  void withRetries(props.load, { alive: () => open }).then((attempt) => {
    if (!open) return
    if (attempt.ok) setReport(attempt.value)
    else setFailure(attempt.error)
  })

  const lines = createMemo(() => {
    const value = report()
    return value === undefined ? [] : debugLines(value)
  })
  const labelWidth = createMemo(() => Math.max(MIN_LABEL_WIDTH, ...lines().map((line) => line.label.length + 1)))
  const bodyHeight = () => Math.max(6, rows() - Math.floor(rows() / 4) - 3)

  // The window follows a resize of the terminal.
  const renderer = props.context.renderer
  const resized = () => setRows(renderer.height)
  renderer.on("resize", resized)
  onCleanup(() => {
    renderer.off("resize", resized)
  })

  // Scrolling keys while the window is open. They act only here: the layer is
  // modal, and it is switched off as soon as the window is gone.
  const by = (linesToScroll: number) => () => scroller()?.scrollBy(linesToScroll)
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: () => open,
    priority: 1000,
    commands: [
      { id: "yandex-ai-studio.debug.up", title: "Yandex AI Studio: строка вверх", bind: "up", run: by(-1) },
      { id: "yandex-ai-studio.debug.down", title: "Yandex AI Studio: строка вниз", bind: "down", run: by(1) },
      { id: "yandex-ai-studio.debug.page-up", title: "Yandex AI Studio: страница вверх", bind: "pageup", run: by(-20) },
      { id: "yandex-ai-studio.debug.page-down", title: "Yandex AI Studio: страница вниз", bind: "pagedown", run: by(20) },
      {
        id: "yandex-ai-studio.debug.top",
        title: "Yandex AI Studio: к началу",
        bind: "home",
        run: () => scroller()?.scrollTo(0),
      },
      {
        id: "yandex-ai-studio.debug.bottom",
        title: "Yandex AI Studio: к концу",
        bind: "end",
        run: () => {
          const box = scroller()
          if (box !== undefined) box.scrollTo(box.scrollHeight)
        },
      },
    ],
  }))

  const drawLine = (line: DebugLine) => {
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
      <box flexDirection="row">
        <box width={labelWidth()} flexShrink={0}>
          <text fg={theme.text.muted}>{line.label}</text>
        </box>
        <text fg={colour}>{line.text}</text>
      </box>
    )
  }

  return (
    <box
      border
      borderStyle="single"
      borderColor={props.context.theme.border.base}
      title=" Yandex AI Studio — отладка "
      flexDirection="column"
      paddingX={1}
    >
      <Show when={failure()}>
        {(text) => <text fg={props.context.theme.text.feedback.error.base}>Не удалось собрать сведения: {text()}</text>}
      </Show>
      <Show when={!failure() && report() === undefined}>
        <text fg={props.context.theme.text.muted}>Собираем сведения…</text>
      </Show>
      <scrollbox
        ref={setScroller}
        maxHeight={bodyHeight()}
        contentOptions={{ minHeight: 0 }}
        scrollbarOptions={{ visible: true }}
      >
        <For each={lines()}>{(line) => drawLine(line)}</For>
      </scrollbox>
    </box>
  )
}
