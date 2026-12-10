import { TextAttributes, createClipboard, createHostClipboard, createRendererClipboardAdapter, type ScrollBoxRenderable } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { debugLines, debugText, type DebugLine, withRetries } from "./tui-text.js"
import type { DebugReport } from "./rpc.js"

/** The space on the left and on the right of the content; the dialogs of OpenCode use the same. */
const INSET = 3

/**
 * The window of `/yc-debug`, laid out like the `debug` dialog of OpenCode: a
 * header with the title and the way to close, then rows of a name and a value.
 * The lines come from `debugLines`, so they can be checked without the TUI
 * runtime; this only draws them.
 *
 * The dialog of OpenCode starts a quarter down the screen and has no height
 * limit of its own, so the body is limited here and scrolls with the arrow keys.
 */
export function DebugDialog(props: { context: Plugin.Context; load: () => Promise<DebugReport> }) {
  const [report, setReport] = createSignal<DebugReport>()
  const [failure, setFailure] = createSignal<string>()
  const [scroller, setScroller] = createSignal<ScrollBoxRenderable>()
  const [rows, setRows] = createSignal(props.context.renderer.height)
  const [copied, setCopied] = createSignal(false)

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
  // Taken from the screen around the body: the dialog's own space above and
  // below, the header, the footer and the gaps between the three.
  const bodyHeight = () => Math.max(6, rows() - Math.floor(rows() / 4) - 5)
  // The body scrolls only when there are more lines than fit in it.
  const scrollable = () => lines().length > bodyHeight()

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
    const value = report()
    if (value === undefined) return
    let result: Awaited<ReturnType<typeof clipboard.writeText>>
    try {
      result = await clipboard.writeText(debugText(value), { destination: "all-available", selection: "clipboard" })
    } catch (error) {
      props.context.ui.toast.show({ message: `Не удалось скопировать сведения: ${error instanceof Error ? error.message : String(error)}`, variant: "error" })
      return
    }
    const copiedToSystem = result.host.status === "written"
    // "attempted" only means the text was handed to the terminal.
    if (!copiedToSystem && result.terminal.status !== "attempted") {
      const reason = result.host.status === "failed" ? `: ${result.host.error.message}` : ""
      props.context.ui.toast.show({ message: `Не удалось скопировать сведения${reason}`, variant: "error" })
      return
    }
    setCopied(true)
    props.context.ui.toast.show({
      message: copiedToSystem ? "Сведения скопированы в буфер обмена" : "Сведения переданы терминалу: вставит ли он их, зависит от настроек терминала",
      variant: "info",
    })
    setTimeout(() => setCopied(false), 2_000)
  }

  const by = (linesToScroll: number) => () => scroller()?.scrollBy(linesToScroll)
  props.context.keymap.layer(() => ({
    mode: "modal",
    enabled: () => open,
    priority: 1000,
    commands: [
      { id: "yandex-ai-studio.debug.copy", title: "Yandex AI Studio: скопировать сведения", bind: "c", run: copy },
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
      <box flexDirection="row" gap={1}>
        <Show when={line.label !== ""}>
          <text flexShrink={0} fg={theme.text.muted}>
            {line.label.padEnd(20)}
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
          Yandex AI Studio — отладка
        </text>
        <text fg={props.context.theme.text.muted} flexShrink={0}>
          esc
        </text>
      </box>
      <Show when={failure() !== undefined}>
        <text fg={props.context.theme.text.feedback.error.base}>Не удалось собрать сведения: {failure()}</text>
      </Show>
      <Show when={failure() === undefined && report() === undefined}>
        <text fg={props.context.theme.text.muted}>Собираем сведения…</text>
      </Show>
      <scrollbox
        ref={setScroller}
        maxHeight={bodyHeight()}
        contentOptions={{ minHeight: 0 }}
        scrollbarOptions={{ visible: false }}
      >
        <For each={lines()}>{(line) => drawLine(line)}</For>
      </scrollbox>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={props.context.theme.text.muted}>{scrollable() ? "прокрутка ↑/↓" : ""}</text>
        <box flexDirection="row" gap={1}>
          <text fg={copied() ? props.context.theme.text.feedback.success.base : props.context.theme.text.muted}>
            {copied() ? "✓ скопировано" : "копировать"}
          </text>
          <text fg={props.context.theme.text.muted}>c</text>
        </box>
      </box>
    </box>
  )
}
