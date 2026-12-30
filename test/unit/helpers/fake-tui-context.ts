/**
 * A fake context of the interface part of OpenCode: enough of the real one to
 * run the interface part of the plugin (`src/tui/index.tsx`) outside OpenCode,
 * with everything it shows recorded.
 *
 * - Messages and notifications are recorded as they are asked for.
 * - The indicator in the footer is drawn by the test renderer of OpenTUI, so
 *   a test reads it as text.
 * - What is on the screen — the route, the model selected in the prompt, the
 *   models of OpenCode and the options of the plugin — is what a test sets
 *   (`screen`); the home screen with nothing selected until then.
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
import { createComputed, createRoot, createSignal, untrack } from "solid-js"
import { YandexAuth } from "../../../src/rpc.js"
import { validateSchema } from "./json-schema.js"

type UI = Plugin.Context["ui"]

type ToastShown = Parameters<UI["toast"]["show"]>[0]
type NotificationShown = Parameters<Plugin.Context["attention"]["notify"]>[0]
type DialogOptions = Parameters<UI["dialog"]["set"]>[0]
type EventName = keyof typeof YandexAuth.events
/** What `testRender` gives: the test renderer with one component drawn in it. */
type TestRenderer = Awaited<ReturnType<typeof testRender>>
/** The model selected in the prompt, as the host tells it. */
type SelectedModel = { readonly providerID: string; readonly modelID: string }

/** A slot drawn and kept on the screen of the test renderer, as the host keeps one. */
export interface MountedSlot {
  /** The first row with text of the slot, read as `slotText` reads it. */
  text(): Promise<string>
  /**
   * Clicks the cell of the slot at the column `x` and the row `y`, counted
   * from zero at its top left corner, the way a click of the mouse reaches
   * the slot in the interface.
   */
  click(x: number, y: number): Promise<void>
  /** Takes the slot off the screen. */
  dispose(): Promise<void>
}

/**
 * What is on the screen, as the host tells the interface part. Every setter
 * is a change the host may make while the plugin runs, and a slot that is
 * drawn follows it, as it does in OpenCode.
 */
export interface FakeScreen {
  /** Sets the route of OpenCode: `{ type: "home" }`, `{ type: "session", sessionID }`, or the page of a plugin. */
  route(route: { readonly type: string; readonly [name: string]: unknown }): void
  /** Sets the model selected in the prompt; `undefined`: none is selected. */
  select(model: SelectedModel | undefined): void
  /** Sets the models OpenCode offers; `undefined` until it has told them. */
  models(models: readonly unknown[] | undefined): void
  /** Sets the agents OpenCode offers, as `AgentInfo` of the client; `undefined` until it has told them. */
  agents(agents: readonly unknown[] | undefined): void
  /**
   * Names the callback for when the interface part asks OpenCode for a list
   * anew, as it does after the server part changed something; the callback
   * gets the list and answers the way the host does — by setting the lists.
   */
  onSync(callback: (field: "model" | "agent") => void): void
  /** The options of the plugin as the host passes them to the interface part. */
  readonly options: Record<string, unknown>
}

export interface FakeTuiContext {
  /** Every message the plugin showed, in order. */
  readonly toasts: readonly ToastShown[]
  /** Every notification the plugin asked for, in order. */
  readonly notifications: readonly NotificationShown[]
  /** The lists of OpenCode the interface part asked for anew, in order: `model`, `agent`, ... . */
  readonly syncs: readonly string[]
  /**
   * Answers of the server part to the methods the interface part calls.
   * A method without an answer here returns `null`: for `usage` that means
   * there is no snapshot yet.
   */
  readonly answers: Record<string, (input: never) => unknown>
  /** Violations of the contract in the events the tests sent (empty when everything conforms). */
  readonly contractViolations: readonly string[]
  /**
   * Every call of the interface part to OpenCode itself (`client.plugin`),
   * in order: the method and what it was given. Only `/yc-update` does that
   * (`src/tui/rpc.ts`).
   */
  readonly pluginCalls: readonly { readonly method: "check" | "update"; readonly input: unknown }[]
  /**
   * Answers of OpenCode to the calls of `pluginCalls`. Without one `check`
   * answers the empty list of the plugins and `update` succeeds; a function
   * that throws is a refusal of OpenCode.
   */
  readonly pluginAnswers: { check?: (input: never) => unknown; update?: (input: never) => unknown }
  /** Sends an event of the server part to the interface part. */
  emit(name: EventName, payload: unknown): void
  /**
   * The commands the plugin registered. Every command is in the command
   * palette; a command with `slash` is in the prompt too, and with
   * `arguments` the prompt runs it itself wherever its name is submitted.
   */
  readonly commands: readonly {
    readonly id?: string
    readonly title?: string
    readonly description?: string
    readonly group?: string
    readonly palette?: true
    readonly slash?: { readonly name: string; readonly arguments?: true }
    /** The key a window of the plugin binds a command of its own layer to (`bind` of a modal layer). */
    readonly bind?: string
  }[]
  /** Runs a command by its id. */
  runCommand(id: string): Promise<void>
  /**
   * Presses the key a window of the plugin is bound to (`bind` of its modal
   * layer of keys, as `src/tui/window.tsx` and the list of folders make one):
   * runs the command of the open window bound to it. Answers whether there
   * was one: no window is open, or the key is not its own.
   */
  press(bind: string): Promise<boolean>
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
  /**
   * Clicks the `text` of the open window with the mouse, at the cell of its
   * first character; throws when the text is not in the window or no window
   * is open.
   */
  dialogClick(text: string): Promise<void>
  /** Closes the open window, as Esc does. */
  closeDialog(): void
  /** What is on the screen; the home screen with nothing selected until a test sets it. */
  readonly screen: FakeScreen
  /** The row under the prompt input as text, for example "YC[29%/35%]"; empty when nothing is shown. */
  promptFooter(): Promise<string>
  /** How the plugin claimed the path: `append`, `before`, or undefined when it did not. */
  placement(path: string): string | undefined
  /** What a slot of the plugin shows as text, drawn anew from what is on the screen now: a path such as `prompt.footer.status`. */
  slotText(path: string): Promise<string>
  /**
   * Draws a slot and keeps it on the screen, the way the host keeps one: a
   * test changes what is on the screen and reads the slot again without
   * drawing it anew. The body of the render runs once and, as the host
   * documents it, untracked: only what the returned elements read follows
   * the changes.
   */
  mountSlot(path: string): Promise<MountedSlot>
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
  // The colours of the scrollbar of a window whose body scrolls.
  scrollbar: { base: "#444444" },
  background: { base: "#000000" },
} as const

/**
 * @param drawDialogs draw every window by the test renderer, so that a test
 *   reads its text (a window registers its keys when it starts)
 * @param rows the rows of the terminal the windows are drawn on; 12 by
 *   default, which is enough for the window of the sign-in, and a window as
 *   long as `/yc-debug` needs more
 * @param width the columns of the terminal; 140 by default. The windows cut
 *   their lines to the width of their dialog, which follows it
 */
export function fakeTuiContext(options: { drawDialogs?: boolean; rows?: number; width?: number } = {}): FakeTuiContext {
  const rows = options.rows ?? 12
  const toasts: ToastShown[] = []
  const notifications: NotificationShown[] = []
  const answers: Record<string, (input: never) => unknown> = {}
  const contractViolations: string[] = []
  const pluginCalls: { method: "check" | "update"; input: unknown }[] = []
  const pluginAnswers: { check?: (input: never) => unknown; update?: (input: never) => unknown } = {}
  const slots = new Map<string, (input: never) => unknown>()
  /** How the plugin claimed each path: `append` or `before`. */
  const placements = new Map<string, string>()
  const commands: {
    id?: string
    title?: string
    description?: string
    group?: string
    palette?: true
    slash?: { name: string; arguments?: true }
    bind?: string
    run: (input?: string) => unknown
  }[] = []
  const listeners = new Map<string, Set<(event: { data: unknown }) => void>>()
  // What is on the screen. These are signals, as the values of the host are
  // reactive: a slot that stays drawn follows a change.
  const [route, setRoute] = createSignal<{ readonly type: string }>({ type: "home" })
  const [selected, setSelected] = createSignal<SelectedModel>()
  const [models, setModels] = createSignal<readonly unknown[]>()
  const [agents, setAgents] = createSignal<readonly unknown[]>()
  /** The lists the interface part asked for anew, and what the test does then. */
  const syncs: string[] = []
  let onSync: ((field: "model" | "agent") => void) | undefined
  const sync = async (field: "model" | "agent") => {
    syncs.push(field)
    onSync?.(field)
  }
  const pluginOptions: Record<string, unknown> = {}
  let dialog: { onClose?: () => void; drawn?: Promise<TestRenderer>; render?: () => unknown } | undefined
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
    // The renderer of the test: the windows listen to it for a change of size, which never comes here.
    renderer: { height: rows, width: options.width ?? 140, on: () => () => {}, off: () => {} },
    options: pluginOptions,
    location: { directory: "/project" },
    attention: {
      notify: (options: NotificationShown) => {
        notifications.push(options)
        return Promise.resolve({ ok: true, notification: true, sound: false })
      },
    },
    client: {
      rpc: () => rpc,
      // The calls to OpenCode itself, the way its dialog `/plugins` makes them: recorded, and answered as the test says.
      plugin: {
        check: (input: never) => {
          pluginCalls.push({ method: "check", input })
          return Promise.resolve(pluginAnswers.check?.(input) ?? { data: [] })
        },
        update: (input: never) => {
          pluginCalls.push({ method: "update", input })
          return Promise.resolve(pluginAnswers.update?.(input) ?? { data: undefined })
        },
      },
    },
    data: {
      location: {
        model: { list: () => models(), sync: () => sync("model") },
        agent: { list: () => agents(), sync: () => sync("agent") },
      },
    },
    ui: {
      toast: {
        show: (options: ToastShown) => {
          toasts.push(options)
        },
      },
      router: { current: () => route() },
      model: { current: () => selected() },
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
          dialog = { onClose, render }
          if (options.drawDialogs) {
            dialog.drawn = testRender(() => render() as never, { width: options.width ?? 140, height: rows }).then((renderer) => {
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
        // As the host does it: the layer is built from what the factory
        // reads, and built again when any of it changes.
        createRoot(() =>
          createComputed(() => {
            commands.length = 0
            commands.push(...(factory().commands ?? []))
          }),
        )
      },
    },
  }

  return {
    toasts,
    notifications,
    syncs,
    answers,
    contractViolations,
    pluginCalls,
    pluginAnswers,
    emit(name, payload) {
      contractViolations.push(...validateSchema(YandexAuth.events[name].schema as never, payload, name))
      for (const listener of listeners.get(name) ?? []) listener({ data: payload })
    },
    commands,
    async runCommand(id) {
      await commands.find((command) => command.id === id)?.run()
    },
    async press(bind) {
      const command = commands.find((entry) => entry.bind === bind)
      if (command === undefined) return false
      await command.run()
      return true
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
    /**
     * Clicks the `text` of the open window with the mouse, at the cell of its
     * first character, the way a click reaches the window in the interface.
     * The window is drawn anew for the click: the renderer of a reading is
     * disposed with the reading.
     */
    async dialogClick(text: string) {
      if (dialog === undefined || dialog.render === undefined) throw new Error("no window is open to click in")
      const render = dialog.render
      const renderer = await testRender(() => render() as never, { width: options.width ?? 140, height: rows })
      try {
        // The data of the window may still be on its way in the new drawing: the row is waited for.
        let y = -1
        let frame: string[] = []
        for (let i = 0; i < 100 && y < 0; i++) {
          await renderer.flush()
          frame = renderer.captureCharFrame().replaceAll("\u0a00", " ").split("\n")
          y = frame.findIndex((row) => row.includes(text))
          if (y < 0) await Bun.sleep(10)
        }
        if (y < 0) throw new Error(`"${text}" is not in the window to click:\n${frame.map((row) => row.trim()).filter((row) => row !== "").join("\n")}`)
        await renderer.mockMouse.click(frame[y]!.indexOf(text), y)
        // The action of the line is on its way when the click returns: the drawing is given time to finish asking.
        await Bun.sleep(20)
      } finally {
        await renderer.dispose()
      }
    },
    closeDialog: shut,
    screen: {
      route: setRoute,
      select: setSelected,
      models: setModels,
      agents: setAgents,
      onSync: (callback) => {
        onSync = callback
      },
      options: pluginOptions,
    },
    async promptFooter() {
      return this.slotText("prompt.footer.status")
    },
    placement(path: string): string | undefined {
      return placements.get(path)
    },
    async slotText(path: string) {
      const drawn = await drawSlot(slots.get(path))
      try {
        return await drawn.text()
      } finally {
        await drawn.dispose()
      }
    },
    async mountSlot(path: string) {
      return drawSlot(slots.get(path))
    },
    ctx: () => ctx as unknown as Plugin.Context,
  }
}

/**
 * Draws a slot of the plugin in the test renderer, as the host draws it: the
 * body of the render runs once, untracked (the way the host documents it),
 * and what the returned elements read follows the changes. The place is three
 * rows high: a slot may keep empty rows of its own (a margin), and the first
 * row with text is what the slot shows.
 */
async function drawSlot(render: ((input: never) => unknown) | undefined): Promise<MountedSlot> {
  const setup = await testRender(() => untrack(() => (render?.({} as never) ?? null)) as never, { width: 80, height: 3 })
  return {
    async text() {
      await setup.flush()
      // The test renderer marks an empty cell with U+0A00.
      const rows = setup.captureCharFrame().replaceAll("\u0a00", " ").split("\n").map((row) => row.trimEnd())
      return rows.find((row) => row.trim() !== "") ?? rows[0]
    },
    dispose: () => setup.dispose(),
    click: (x, y) => setup.mockMouse.click(x, y),
  }
}

/** Sets the interface part up over the fake context; the result stops it. */
export async function startInterfacePart(fake: FakeTuiContext, plugin: Plugin.Definition): Promise<() => void> {
  const cleanup = await plugin.setup(fake.ctx())
  return () => void cleanup?.()
}
