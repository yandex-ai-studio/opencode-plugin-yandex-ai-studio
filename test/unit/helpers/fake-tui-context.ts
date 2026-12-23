/**
 * A fake context of the interface part of OpenCode: enough of the real one to
 * run the interface part of the plugin (`src/tui/index.tsx`) outside OpenCode,
 * with everything it shows recorded.
 *
 * - Messages and notifications are recorded as they are asked for.
 * - The indicator in the footer is drawn by the test renderer of OpenTUI, so
 *   a test reads it as text.
 * - Dialogs are not drawn: a dialog builds the way to the clipboard of the
 *   desktop when it starts. The fake remembers what was asked to be shown and,
 *   when the dialog is closed, calls the close callback, as the host does.
 *   A test that needs the component of a window to start (its keys are
 *   registered when it starts) asks with `drawDialogs`: then every window
 *   is drawn by the test renderer and disposed when it closes.
 * - Every event a test sends is checked against the contract of the plugin,
 *   the same way the host checks it.
 */
import type { Plugin } from "@opencode/plugin/tui"
import { testRender } from "@opentui/solid"
import { YandexAuth } from "../../../src/rpc.js"
import { validateSchema } from "./json-schema.js"

type UI = Plugin.Context["ui"]

type ToastShown = Parameters<UI["toast"]["show"]>[0]
type NotificationShown = Parameters<Plugin.Context["attention"]["notify"]>[0]
type DialogOptions = Parameters<UI["dialog"]["set"]>[0]
type EventName = keyof typeof YandexAuth.events
/** What `testRender` gives: the test renderer with one component drawn in it. */
type TestRenderer = Awaited<ReturnType<typeof testRender>>

export interface FakeTuiContext {
  /** Every message the plugin showed, in order. */
  readonly toasts: readonly ToastShown[]
  /** Every notification the plugin asked for, in order. */
  readonly notifications: readonly NotificationShown[]
  /**
   * Answers of the server part to the methods the interface part calls.
   * A method without an answer here returns `null`: for `usage` that means
   * there is no snapshot yet.
   */
  readonly answers: Record<string, (input: never) => unknown>
  /** Violations of the contract in the events the tests sent (empty when everything conforms). */
  readonly contractViolations: readonly string[]
  /** Sends an event of the server part to the interface part. */
  emit(name: EventName, payload: unknown): void
  /** The commands the plugin registered: `/yc-…` in the prompt and the command palette. */
  readonly commands: readonly { readonly id?: string; readonly slash?: { readonly name: string } }[]
  /** Runs a command by its id. */
  runCommand(id: string): Promise<void>
  /** True while a window of the plugin is open. */
  dialogOpen(): boolean
  /** The size asked for the open window. */
  dialogSize(): DialogOptions["size"] | undefined
  /** Whether the open window asked to be in the middle of the screen. */
  dialogCentered(): boolean | undefined
  /**
   * The text of the open window, one line per row without the empty margins;
   * empty when no window is open or the windows are not drawn.
   */
  dialogText(): Promise<string[]>
  /** Closes the open window, as Esc does. */
  closeDialog(): void
  /** The row under the prompt input as text, for example "YC[29%/35%]"; empty when nothing is shown. */
  promptFooter(): Promise<string>
  /** What a slot of the plugin shows as text: a path of a slot, for example `prompt.footer.status`. */
  placement(path: string): string | undefined
  slotText(path: string): Promise<string>
  /** The object to pass to the interface part's `setup()`. */
  ctx(): Plugin.Context
}

/** The colours of the theme, as the interface part reads them; valid for the test renderer. */
const theme = {
  text: {
    base: "#dddddd",
    muted: "#888888",
    feedback: {
      success: { base: "#00aa00" },
      warning: { base: "#cc8800" },
      error: { base: "#dd3333" },
      info: { base: "#5588cc" },
    },
  },
} as const

export function fakeTuiContext(options: { drawDialogs?: boolean } = {}): FakeTuiContext {
  const toasts: ToastShown[] = []
  const notifications: NotificationShown[] = []
  const answers: Record<string, (input: never) => unknown> = {}
  const contractViolations: string[] = []
  const slots = new Map<string, (input: never) => unknown>()
  /** How the plugin claimed each path: `append` or `before`. */
  const placements = new Map<string, string>()
  const commands: { id?: string; slash?: { name: string }; run: (input?: string) => unknown }[] = []
  const listeners = new Map<string, Set<(event: { data: unknown }) => void>>()
  let dialog: { onClose?: () => void; drawn?: Promise<TestRenderer> } | undefined
  let dialogOptions: DialogOptions | undefined
  /** Closes the window; the one drawn by the test renderer is disposed. */
  const shut = () => {
    const current = dialog
    dialog = undefined
    // The way OpenCode does it: the window closed by the plugin part itself
    // reports its closing the same way as a window closed by the user.
    current?.onClose?.()
    void current?.drawn?.then((renderer) => renderer.dispose())
  }

  const rpc = {
    events: {
      on(name: string, listener: (event: { data: unknown }) => void) {
        listeners.set(name, (listeners.get(name) ?? new Set()).add(listener))
        return () => {
          listeners.get(name)?.delete(listener)
        }
      },
    },
    ...Object.fromEntries(
      Object.keys(YandexAuth.methods).map((name) => [
        name,
        (input: never) => Promise.resolve(answers[name]?.(input) ?? null),
      ]),
    ),
  }

  const ctx = {
    theme,
    renderer: { height: 40 },
    attention: {
      notify: (options: NotificationShown) => {
        notifications.push(options)
        return Promise.resolve({ ok: true, notification: true, sound: false })
      },
    },
    client: { rpc: () => rpc },
    ui: {
      toast: {
        show: (options: ToastShown) => {
          toasts.push(options)
        },
      },
      slot: (claim: { append?: string; before?: string; render: (input: never) => unknown }) => {
        // One render per path is enough for the tests: the plugin claims every
        // path once.
        const path = claim.append ?? claim.before
        if (path !== undefined) {
          slots.set(path, claim.render)
          placements.set(path, claim.append !== undefined ? "append" : "before")
        }
        return () => {}
      },
      dialog: {
        show: (render: () => unknown, onClose?: () => void) => {
          // The way OpenCode does it when another window takes the place of the open one.
          if (dialog !== undefined) shut()
          dialog = { onClose }
          if (options.drawDialogs) {
            dialog.drawn = testRender(() => render() as never, { width: 80, height: 12 }).then((renderer) => {
              // The window may have been closed before the renderer was ready.
              if (dialog?.onClose !== onClose) void renderer.dispose()
              return renderer
            })
          }
        },
        set: (options: DialogOptions) => {
          dialogOptions = options
        },
        clear: shut,
      },
    },
    keymap: {
      layer: (factory: () => { commands?: typeof commands }) => {
        commands.push(...(factory().commands ?? []))
      },
    },
  }

  return {
    toasts,
    notifications,
    answers,
    contractViolations,
    emit(name, payload) {
      contractViolations.push(...validateSchema(YandexAuth.events[name].schema as never, payload, name))
      for (const listener of listeners.get(name) ?? []) listener({ data: payload })
    },
    commands,
    async runCommand(id) {
      await commands.find((command) => command.id === id)?.run()
    },
    dialogOpen: () => dialog !== undefined,
    dialogSize: () => dialogOptions?.size,
    dialogCentered: () => dialogOptions?.centered,
    async dialogText() {
      const renderer = await dialog?.drawn
      if (renderer === undefined) return []
      try {
        await renderer.flush()
        // The test renderer marks an empty cell with U+0A00.
        return renderer
          .captureCharFrame()
          .replaceAll("\u0a00", " ")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "")
      } finally {
        await renderer.dispose()
      }
    },
    closeDialog: shut,
    async promptFooter() {
      return this.slotText("prompt.footer.status")
    },
    /** How the plugin claimed the path: `append`, `before`, or undefined when it did not. */
    placement(path: string): string | undefined {
      return placements.get(path)
    },
    /**
     * What a slot of the status line shows, drawn by the test renderer. The
     * place is three rows high: a slot may keep empty rows of its own (a
     * margin), and the first row with text is what the slot shows.
     */
    async slotText(path: string) {
      const render = slots.get(path)
      const setup = await testRender(() => (render?.({} as never) ?? null) as never, { width: 80, height: 3 })
      try {
        await setup.flush()
        // The test renderer marks an empty cell with U+0A00.
        const rows = setup.captureCharFrame().replaceAll("\u0a00", " ").split("\n").map((row) => row.trimEnd())
        return rows.find((row) => row.trim() !== "") ?? rows[0]
      } finally {
        await setup.dispose()
      }
    },
    ctx: () => ctx as unknown as Plugin.Context,
  }
}

/** Sets the interface part up over the fake context; the result stops it. */
export async function startInterfacePart(fake: FakeTuiContext, plugin: Plugin.Definition): Promise<() => void> {
  const cleanup = await plugin.setup(fake.ctx())
  return () => void cleanup?.()
}
