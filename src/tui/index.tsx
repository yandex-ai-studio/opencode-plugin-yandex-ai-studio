import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, Show } from "solid-js"
import { COMMAND_GROUP, pluginCommands } from "../commands.js"
import { DEFAULT_PROVIDER_ID, type AnalyticsReport, type DebugReport, type FolderList, type PluginUpdate, type Report, type SignInStage, type UsageRefresh, withoutEmpty } from "../rpc.js"
import { AnalyticsDialog } from "./analytics.js"
import { windowOpen } from "../signin-stage.js"
import { DebugDialog } from "./debug.js"
import { FolderDialog } from "./folder.js"
import { checkPlugin, serverOf, updatePlugin } from "./rpc.js"
import { SignInWindow } from "./signin.js"
import { UsageDialog } from "./usage.js"
import {
  ADVICE_MARGIN_BOTTOM,
  adviceLine,
  authSucceededMessage,
  authWaitingMessage,
  footerFeedback,
  footerText,
  limitReachedMessage,
  NO_SIGN_IN,
  type NoSignIn,
  type ToastVariant,
  type UsagePercentages,
  updateHint,
  onCentredSentence,
} from "./text.js"
import { indicatorVisibility, screenOfRoute, type Visibility } from "./visibility.js"

/**
 * TUI part: surfaces the plugin auth lifecycle and subscription usage.
 *
 * - OS notification when the browser opens for the sign-in (you might be in
 *   another window)
 * - the window of the sign-in (`signin.tsx`): it follows the stage the server
 *   part keeps in the storage of the plugin, so it is the same in every
 *   window of OpenCode. While the browser is open it says what is waited for,
 *   and closing it (Esc) cancels the sign-in everywhere; when the attempt
 *   fails it stays with the reason until the user closes it; it closes by
 *   itself when the sign-in is made
 * - toast on waiting / success / failure / rate limit
 * - persistent indicator under the prompt input: YC[AUTH…] while a browser is
 *   open for the sign-in, YC[p%/w%] otherwise; without a sign-in YC[SIGN IN] or
 *   YC[ERROR] in red.
 *   The sentence that explains what to do is a line of its own above the
 *   prompt input inside a session, and the bottom line of the home screen;
 *   the row under the prompt input has no room for more than the indicator,
 *   so a toast says the sentence once more when the state begins
 * - the indicators are shown where the plugin is of use (`visibility.ts`):
 *   on the home screen, and inside a session only when a model of the plugin
 *   is selected there or OpenCode has no models at all
 * - the bottom line of the home screen also tells of a newer version of the
 *   plugin when OpenCode found one in npm (the state `available` of the
 *   answer of `status`): `… has an update. Run /yc-update`, with no toast —
 *   the line is the message. A click on the line runs the command. The advice
 *   to sign in takes the line first.
 * - the commands of the plugin are declared once (`src/commands.ts`), and
 *   each is in the command palette (Ctrl+P); `/yc-usage` and `/yc-debug`
 *   are commands of this part in the prompt too: wherever their name is
 *   submitted, they open their window (`/yc-usage`: the plan of the
 *   subscription and both quota windows; `/yc-debug`: what the plugin
 *   received, the token state, the models and the quota). `/yc-auth` and
 *   `/yc-signout` are commands of the server; chosen in the palette, they are
 *   asked of the server part here, without a session. `/yc-update` is a
 *   command of this part as well: it asks OpenCode itself to check npm and
 *   install the newer version (`src/tui/rpc.ts`).
 */
export default Plugin.define({
  id: "yandex-ai-studio.tui",
  setup(context) {
    // The server part is spoken to through this alone: a call waits while the
    // server part of this directory is not there yet (see `src/tui/rpc.ts`).
    const server = serverOf(context)
    /**
     * The stage of the window of the sign-in (see `src/signin-stage.ts`):
     * the same in every window of OpenCode, for the server part keeps it in
     * the storage of the plugin. Undefined until the server part answered.
     */
    const [stage, setStage] = createSignal<SignInStage | undefined>()
    /** True while a browser is open for the sign-in, the account of the token is loaded, or a request is asked again: the indicator in the footer says so. */
    const waiting = createMemo(() => {
      const current = stage()
      return current !== undefined && (current.stage === "browser" || current.stage === "account" || current.stage === "retry")
    })
    const [usage, setUsage] = createSignal<{ primaryPercent: number; secondaryPercent: number } | undefined>()
    /** The state without a sign-in, when there is none; the server part says which. */
    const [noSignIn, setNoSignIn] = createSignal<NoSignIn | undefined>()

    let alive = true
    /**
     * Asks the state of the sign-in as the server part reports it now. Asked at the
     * start (the events may have been sent before this part was running) and
     * after every event of the sign-in. With `quiet` the state learned brings
     * no toast: the copy of the plugin that answers reports what happened.
     */
    /**
     * The id the plugin registered its provider under, as the server part
     * reports it (the `providerID` of the answer of `status`). It is what
     * tells a model of the plugin from a model of another provider
     * (`visibility.ts`).
     *
     * The options of the plugin never reach the interface part: OpenCode
     * loads the interface part of a plugin that has a server part from the
     * list of the server, without the options, whatever way the plugin is
     * configured (checked live on 2.5.1 and 2.6.7: `context.options` was
     * `{}`). So the id is learned from the server part, and until the answer
     * comes it is the default one: a plugin registered under another id is
     * taken for another provider for that moment, and the indicators of a
     * session on its model follow the answer.
     */
    const [providerID, setProviderID] = createSignal<string>(DEFAULT_PROVIDER_ID)
    /**
     * What the plugin knows about a newer version of itself (the `plugin` of
     * the answer of `status`): the hint on the home screen and the command
     * `/yc-update` read it. Unknown until the first answer.
     */
    const [pluginUpdate, setPluginUpdate] = createSignal<PluginUpdate>({ state: "unknown" })
    const refreshStatus = (quiet = false) =>
      server.call<{ state: string; providerID?: string; plugin: PluginUpdate }>("status", {}, { alive: () => alive }).then((attempt) => {
        if (attempt.ok && attempt.value && alive) {
          if (attempt.value.providerID !== undefined) setProviderID(attempt.value.providerID)
          if (attempt.value.plugin !== undefined) setPluginUpdate(attempt.value.plugin)
          applyState(attempt.value.state, quiet)
        }
      })

    // ---- the window of the sign-in ----
    // The window follows the stage: it is asked for when this part starts
    // (an event is not repeated) and it comes with the event `auth.stage`.
    // What the window shows is decided by the stage alone.
    /** True while the dialog that is open is the window of the sign-in. */
    let shown = false
    /** The window goes away in this window of OpenCode; the shared stage is not touched. */
    const hideWindow = () => {
      if (!shown) return
      shown = false
      context.ui.dialog.clear()
    }
    /**
     * The size of the window for a stage: the list of folders needs the wide
     * dialog, the texts fit the small one.
     */
    const windowSize = (stage: SignInStage | undefined): "medium" | "large" => (stage?.stage === "choose" ? "large" : "medium")
    const showWindow = () => {
      if (shown) return
      shown = true
      // The window has no key of its own: OpenCode closes it by Esc or Ctrl+C
      // and then reports that here.
      context.ui.dialog.show(
        () => <SignInWindow context={context} stage={stage} />,
        () => {
          // OpenCode calls this for every way the window goes away: Esc or
          // Ctrl+C, another window taking its place, or this part itself. A
          // window closed by this part is already marked hidden; what is left
          // is the user's doing, and that means the window is to close in
          // every window of OpenCode, cancelling the sign-in that was waited
          // for. The stage is shared, so it is told to the server part, which
          // changes the stage for all; the event brings the result back here.
          // The window is not touched here: another one may be in its place
          // already.
          if (!shown) return
          shown = false
          void closeWindow()
        },
      )
    }
    /** The user closed the window in this window of OpenCode. */
    const closeWindow = () =>
      server.call<SignInStage | null>("close", {}, { alive: () => alive }).then((attempt) => {
        if (attempt.ok && attempt.value && alive) applyStage(attempt.value)
      })
    const applyStage = (next: SignInStage) => {
      setStage(next)
      if (windowOpen(next)) {
        showWindow()
        // The window open already takes the size of the stage that came: the list of folders needs the wide dialog.
        context.ui.dialog.set({ size: windowSize(next) })
      } else hideWindow()
    }
    /**
     * The stage as the server part keeps it now. Asked at the start, and
     * again whenever the server part reports the end of an attempt
     * (`auth.succeeded`, `auth.failed`) or a change of the shared sign-in:
     * the stage is shared by every server of OpenCode through the storage,
     * while the event `auth.stage` travels within one server. A window of
     * the sign-in that was closed in a window of another server is closed
     * here then, and the indicator follows.
     *
     * The answer is dropped when an event `auth.stage` came after the
     * question: that answer is of the time before the change the event told
     * of, and applying it would undo the event. `/yc-auth` asks the stage
     * this way (`yandex-auth.changed`) at the start of the attempt, and the
     * event of the stage `retry` overtook the answer `closed` of the stage
     * before it (seen live on OpenCode 2.5.1: the window opened by the event
     * closed 14 ms later, and the sign-in was waited for without a window).
     */
    let stageEvents = 0
    const refreshStage = () => {
      const askedAfter = stageEvents
      return server.call<SignInStage | null>("stage", {}, { alive: () => alive }).then((attempt) => {
        if (stageEvents !== askedAfter) return
        if (attempt.ok && attempt.value && alive) applyStage(attempt.value)
      })
    }

    // The advice to run `/yc-auth` stays in the status line all the time the
    // state lasts, so the toast about the state comes once, when it begins.
    // The event `auth.failed` brings its own toast with the reason: it is the
    // one for entering the state.
    let told: NoSignIn | undefined
    /** How many toasts of the event `auth.failed` have not been matched to a state report yet. */
    let toldByEvents = 0
    const applyState = (state: string, quiet = false) => {
      const next = state === "signed-out" || state === "failed" ? state : undefined
      setNoSignIn(next)
      if (next === undefined) {
        told = undefined
        // A report that changed nothing leaves no toast owed to a later state.
        toldByEvents = 0
        return
      }
      if (toldByEvents > 0) {
        toldByEvents--
        told = next
        return
      }
      if (told === next) return
      told = next
      // The state learned after the event of a change in another copy brings
      // no toast: the copy that answers reports what happened there.
      if (quiet) return
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: NO_SIGN_IN[next].toast,
        variant: "error",
      })
    }

    const notify = (title: string, message: string) =>
      void context.attention
        .notify({ title, message, notification: { when: "always" } })
        .catch(() => {})

    // The stage of the window of the sign-in changed in the server part of
    // any directory: the window here follows it. The browser opened for the
    // sign-in: it is told once, as the event comes (a window that starts
    // later shows the window alone).
    const stopStage = server.events.on("auth.stage", (event) => {
      const next = event.data as SignInStage
      if (next.stage === "browser" && stage()?.stage !== "browser") {
        context.ui.toast.show({
          title: "Yandex AI Studio",
          message: authWaitingMessage(next.timeoutMs),
          variant: "warning",
        })
        notify("OpenCode is waiting for a sign-in to Yandex AI Studio", "A browser is open for you to sign in to Yandex AI Studio")
      }
      stageEvents++
      applyStage(next)
    })

    // The window closes by the event `auth.stage` that comes first; the
    // success itself is told here.
    /**
     * How many outcomes of a sign-in attempt the events have told by a toast
     * (`auth.succeeded`, `auth.failed`). An event comes to every window of
     * OpenCode, the one that asked for the attempt included: there the report
     * of the action is not said over it (`askAction`).
     */
    let outcomeTold = 0
    const stopSucceeded = server.events.on("auth.succeeded", (event) => {
      const data = event.data as { expiresAt: number }
      outcomeTold++
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: authSucceededMessage(data.expiresAt),
        variant: "success",
        duration: 3000,
      })
      void refreshStatus()
      void refreshStage()
    })

    const stopFailed = server.events.on("auth.failed", (event) => {
      const data = event.data as { reason: string; timedOut: boolean; cancelled: boolean }
      toldByEvents++
      // The attempt is over: the stage of the window is asked for anew (see `refreshStage`).
      void refreshStage()
      // The user stopped the sign-in (the window of the sign-in was closed in
      // some window, or the user signed out): there is nothing to report.
      if (data.cancelled) {
        void refreshStatus()
        return
      }
      // The window with the reason is open (the stage is `error`, and its
      // event comes first): the toast would say the same over it.
      if (stage()?.stage !== "error") {
        outcomeTold++
        context.ui.toast.show({
          title: "Yandex AI Studio",
          message: data.reason,
          variant: "error",
        })
      }
      if (data.timedOut) {
        notify("Could not sign in to Yandex AI Studio", "The browser sign-in was not completed in time")
      }
      void refreshStatus()
    })

    // The quota above the warning threshold is reported by the footer indicator
    // alone (it turns to the error colour from 80% in either window): there is
    // no toast for it, it would come back with every update of the quota.
    // An exhausted limit is told by a toast, once per period of exhaustion:
    // the quota is updated every 5 minutes and after every retry of a 429, and
    // a toast on each of these updates is a stream of the same message. The
    // memory lives in this part, so a new period is told again, and a reload
    // of the plugin too.
    // While the window of `/yc-usage` is open it shows the line about the
    // exhausted limit itself, so the toast stays out of its way; the footer
    // indicator is updated as usual.
    let usageWindowOpen = false
    let limitTold = false
    const stopUsage = server.events.on("usage.updated", (event) => {
      const data = event.data as {
        primaryPercent: number
        secondaryPercent: number
        limitReached: boolean
      }
      setUsage({ primaryPercent: data.primaryPercent, secondaryPercent: data.secondaryPercent })
      if (!data.limitReached) {
        limitTold = false
        return
      }
      if (usageWindowOpen || limitTold) return
      limitTold = true
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: limitReachedMessage(data),
        variant: "error",
      })
    })

    // The result of /yc-auth: a toast, not a synthetic session message,
    // so the report never becomes a prompt the agent answers to.
    const stopReport = server.events.on("usage.report", (event) => {
      const data = event.data as { text: string; variant: "info" | "success" | "warning" | "error" }
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: data.text,
        variant: data.variant,
        duration: 10_000,
      })
      // The command may have changed the state of the sign-in (the sign-out,
      // a `/yc-auth` that failed): the state is asked for again. Its toast is
      // not needed then: the report has just said what happened.
      toldByEvents++
      void refreshStatus()
    })

    // The footer learns the usage from the event `usage.updated`, and an event
    // is not repeated: when this part starts after the server part has sent it
    // (a new window, a reload of the plugin), the indicator would stay empty
    // until the next fetch. So the current snapshot is asked for as well, and
    // waited for: the server part may still be loading, and the quota may not
    // be fetched yet. The state of the sign-in and the stage of the window of
    // the sign-in are asked for at the start for the same reason: a window
    // that starts while the browser is open, or while the reason of a failure
    // is shown, shows the same window.
    /** The quota as the server part knows it now; without a snapshot (there is no sign-in) the indicator shows none. */
    const refreshUsage = () =>
      server
        .call<UsagePercentages | null>("usage", {}, { alive: () => alive, until: (snapshot) => snapshot !== null })
        .then((attempt) => {
          const snapshot = attempt.ok ? attempt.value : null
          if (alive) setUsage(snapshot ? { primaryPercent: snapshot.primaryPercent, secondaryPercent: snapshot.secondaryPercent } : undefined)
        })

    // A copy of the plugin in another directory changed the shared sign-in:
    // another account signed in, or the sign-out. The state and the quota are
    // asked for anew, without a toast: the copy that changed the sign-in
    // reports to the window it was asked from. The stage of the window of
    // the sign-in is asked for anew as well.
    const stopChanged = server.events.on("yandex-auth.changed", () => {
      void refreshStatus(true)
      void refreshUsage()
      void refreshStage()
    })
    // What the plugin knows about a newer version of itself changed (see `update.changed`): the state is asked for
    // anew, and nothing is shown on top of it — the hint on the home screen is what tells of a newer version.
    const stopUpdate = server.events.on("update.changed", () => {
      void refreshStatus(true)
    })

    void refreshStatus()
    void refreshUsage()
    void refreshStage()

    // ---- what the plugin shows on the screen, and where ----
    // One decision for every indicator of the plugin: `indicatorVisibility`
    // (see `visibility.ts`) is told what is on the screen — the route, the
    // model selected in the prompt and the models OpenCode offers — and says
    // whether the plugin is to be seen there. Nothing the plugin draws on
    // the screen decides that on its own. Toasts and notifications are not
    // indicators: they report an event of the sign-in wherever the user is.
    // The decision is read where the interface part draws, not where this
    // part is set up: the host may run the body of a slot once and
    // untracked, and only what the returned elements read follows the
    // changes (`Show` reads its condition in a computation of its own).
    const onScreen = (): Visibility =>
      indicatorVisibility({
        screen: screenOfRoute(context.ui.router.current()),
        selected: context.ui.model.current(),
        // The models of the location of the prompt: there may be none, and
        // until OpenCode has told them the list is undefined.
        models: context.data.location.model.list(context.location),
        providerID: providerID(),
      })

    // Persistent status under the prompt input: waiting for the browser
    // login, the indicator when there is no sign-in, or the usage snapshot
    // once known (primary window % / weekly window %).
    // The colours are the theme's: `context.theme` gives the current theme,
    // and it is read on every render, so a change of theme reaches the indicator.
    const indicator = () => {
      const feedback = context.theme.text.feedback
      if (waiting()) return <text fg={feedback.warning.base}>YC[AUTH…]</text>
      const absent = noSignIn()
      if (absent !== undefined)
        // A click on the indicator starts the sign-in, as `/yc-auth` and the palette do. While the browser
        // is open (`YC[AUTH…]`) nothing is asked: the attempt is on, and a new one would only wait for it.
        return (
          <text fg={feedback.error.base} onMouseUp={() => void askAction("signIn")}>
            {NO_SIGN_IN[absent].indicator}
          </text>
        )
      const u = usage()
      if (!u) return null
      // A click on the indicator opens the window of `/yc-usage`. OpenCode asks the terminal for mouse
      // events itself (`tui.mouse`, on by default), and a text of the plugin standing in the slot gets them
      // like a text of OpenCode.
      return (
        <text fg={feedback[footerFeedback(u)].base} onMouseUp={() => openUsage()}>
          {footerText(u)}
        </text>
      )
    }
    /**
     * The advice to sign in: the state without a sign-in while no browser is
     * open for the sign-in, on a screen where the indicators of the plugin
     * are shown. It carries the indicator and the whole sentence; undefined
     * when there is nothing to advise.
     */
    const advice = createMemo(() => {
      const absent = noSignIn()
      return absent !== undefined && !waiting() && onScreen().shown ? NO_SIGN_IN[absent] : undefined
    })
    /**
     * The one line the plugin has room for on the home screen (`home.footer`):
     * the advice to sign in when there is no sign-in, otherwise the hint that
     * npm has a newer version of the plugin; undefined when there is neither.
     * The sign-in comes first: without it the plugin does not work, and the
     * newer version can wait.
     */
    const homeLine = createMemo(() => {
      const sign = advice()
      if (sign !== undefined) return { kind: "sign-in" as const, text: sign.toast }
      const update = pluginUpdate()
      if (update.state === "available" && onScreen().shown) return { kind: "update" as const, text: updateHint(update) }
      return undefined
    })
    // Three places, each with the room it has. Each is shown where `onScreen`
    // says the plugin is to be seen:
    // - the row under the prompt input (`prompt.footer.status`): the indicator
    //   alone. OpenCode draws that row on the home screen and inside a
    //   session alike, and it is shared with the location label and the hints
    //   of the keys: about 20 columns are left for the plugin there in a
    //   terminal of 140. The footer of the home screen (`home.footer.status`)
    //   is not used on purpose: it showed the same indicator a second time;
    // - the bottom line of the home screen (`home.footer`, placed before it):
    //   the whole sentence without the indicator, which stands in the row
    //   under the prompt input, centred like the input itself. It is the only
    //   place on the home screen where a line of the plugin's own fits: the
    //   places around the row under the prompt input all lie inside that row
    //   (`prompt.footer` and everything under it), so a sentence there squeezes
    //   the indicator and the hints of the keys into several narrow lines.
    //   The slot is published by the home screen only, so the line is never
    //   shown inside a session;
    // - the line above the prompt input inside a session (`session.composer.top`,
    //   the whole width): the indicator and the whole sentence, indented like the
    //   messages of the session (`MESSAGE_INDENT`), with `ADVICE_MARGIN_BOTTOM`
    //   empty rows between the line and the input. It is a line of its own
    //   and goes away with the state.
    context.ui.slot({
      append: "prompt.footer.status",
      // The indicator is drawn inside the condition of `Show`, in a computation
      // of its own: it follows the screen and the state both.
      render: () => <Show when={onScreen().shown}>{indicator()}</Show>,
    })
    context.ui.slot({
      before: "home.footer",
      render: () => (
        <Show when={homeLine()} keyed>
          {(current) =>
            current.kind === "update" ? (
              // A click on the sentence runs /yc-update, the way a click on an indicator does what it stands for. The
              // line is as wide as the terminal, and the sentence alone is the way to run the command: a click in the
              // empty part of the line is not one (`onCentredSentence`).
              <text
                fg={context.theme.text.feedback.info.base}
                width="100%"
                textAlign="center"
                onMouseUp={(event) => {
                  const line = event.currentTarget
                  if (line !== null && onCentredSentence({ x: line.x, width: line.width }, current.text, event.x)) void runUpdate()
                }}
              >
                {current.text}
              </text>
            ) : (
              // Centred like the prompt input of the home screen: the text takes
              // the whole width of the line and is aligned to its middle, so the
              // sentence stands on the axis of the input at any width of the
              // terminal. (A box with `justifyContent="center"` does not do it:
              // in this place the box gets only the width of its content.)
              <text fg={context.theme.text.feedback.error.base} width="100%" textAlign="center">
                {current.text}
              </text>
            )
          }
        </Show>
      ),
    })
    context.ui.slot({
      append: "session.composer.top",
      render: () => (
        <Show when={advice()} keyed>
          {(current) => (
            // One empty row between the line and the input, the way OpenCode
            // keeps its own "N queued" apart from the input in the same place.
            <text fg={context.theme.text.feedback.error.base} marginBottom={ADVICE_MARGIN_BOTTOM}>
              {adviceLine(current.indicator, current.toast)}
            </text>
          )}
        </Show>
      ),
    })

    // The commands of the plugin are declared once (`src/commands.ts`), and
    // each serves the places that are its own. The host builds the layer from
    // what this function reads.
    // - Every command is in the command palette (Ctrl+P). A window is opened
    //   here; an action is asked of the server part (`askAction`), so the
    //   palette needs no session: given as a command of the server, the same
    //   action opens a session on the home screen.
    // - A command that opens a window has its name in the prompt too. With
    //   `arguments` the prompt runs the command itself wherever its name is
    //   submitted, on the home screen and in a session alike, and the name
    //   never reaches the model. The actions are commands of the server, and
    //   a name belongs to one part: OpenCode lists it twice otherwise.
    const openDebug = () => {
      context.ui.dialog.show(() => (
        <DebugDialog context={context} load={(options) => server.call<DebugReport>("debug", {}, options)} visibility={onScreen} />
      ))
      // The window is in the middle of the screen, and its body keeps to
      // the screen at any size of the terminal (see `Window`).
      context.ui.dialog.set({ size: "xlarge", centered: true })
    }
    const openAnalytics = () => {
      // The window has no state of its own to keep: what it shows is asked anew at every opening. The directory of
      // the window goes with the ask: OpenCode gives the method to the copy of the directory its server was started
      // in, which may be another one.
      context.ui.dialog.show(() => (
        <AnalyticsDialog
          context={context}
          load={(options) => server.call<AnalyticsReport>("analytics", withoutEmpty({ directory: context.location?.directory }), options)}
        />
      ))
      // The names of the types of the events are long, and so are the paths of the directories; the window is wide.
      // It stands in the middle of the screen like `/yc-debug`: nothing under it repeats what it says, and a short
      // body a quarter down the screen reads as a window put at random.
      context.ui.dialog.set({ size: "xlarge", centered: true })
    }
    const openUsage = () => {
      usageWindowOpen = true
      // The host calls the second argument when the dialog is closed.
      context.ui.dialog.show(
        () => (
          <UsageDialog
            context={context}
            load={(options) => server.call<UsageRefresh>("refreshUsage", {}, options)}
            manage={(options) => server.call<Report | null>("openSubscriptions", {}, options)}
          />
        ),
        () => {
          usageWindowOpen = false
        },
      )
      // The small window stays where OpenCode puts its dialogs, a quarter
      // down the screen: in the middle it would cover the prompt input and
      // the status line of the home screen, which shows the same numbers.
      context.ui.dialog.set({ size: "large" })
    }
    /**
     * Opens the window of `/yc-switch-folder`: the folders of the account
     * in this window of OpenCode; the choice changes the account in every
     * window (the server part keeps it with the token). The window has no
     * state of its own to keep: closed by the user, it changes nothing, and
     * a switch that is made closes it — after the answer came and the lists
     * of the interface show the new folder, so the closing is not the user's
     * doing and is not told to the server part.
     */
    const openFolder = () => {
      context.ui.dialog.show(
        () => (
          <FolderDialog
            context={context}
            providerID={providerID}
            load={(names, options) => server.call<FolderList>("folders", { names }, options)}
            switchTo={(folderId, options) => server.call<Report>("chooseFolder", { folderId }, options)}
            switched={(report) => {
              context.ui.dialog.clear()
              context.ui.toast.show({ title: "Yandex AI Studio", message: report.text, variant: report.variant, duration: 10_000 })
            }}
          />
        ),
        () => {
          // Closed by the user: the current folder stays.
        },
      )
      // The list has two columns and the mark of the current folder, so the window takes the wide dialog; it stays where OpenCode puts its dialogs.
      context.ui.dialog.set({ size: "large" })
    }
    /**
     * Asks the server part for an action of the commands of the server
     * (`/yc-auth`, `/yc-signout`), for the command palette: OpenCode runs
     * such a command inside a session, and the palette is used on the home
     * screen too. The report of the action comes as the answer and is shown
     * the way the report of the command is, with one exception. The outcome
     * of a sign-in attempt is told to every window by the event of the
     * attempt, and one toast replaces another: when that event came before
     * the answer, the report is not shown over it (which of the two comes
     * first is decided by OpenCode: 2.5.1 delivers the event, 2.6.7 the
     * answer; in both the toast of the event is the one that stays). Where
     * the event says nothing — no attempt was made, the user stopped it, or
     * the answer did not come — the report is what is shown. The state of
     * the sign-in is asked for again, for the action may have changed it.
     */
    const askAction = async (method: "signIn" | "signOut") => {
      const toldBefore = outcomeTold
      const answer = await server.call<Report>(method, {}, { alive: () => alive })
      if (!alive) return
      const saidByEvent = answer.ok && method === "signIn" && outcomeTold > toldBefore
      if (!answer.ok) {
        context.ui.toast.show({
          title: "Yandex AI Studio",
          message: `The command did not reach the plugin: ${answer.error}`,
          variant: "error",
          duration: 10_000,
        })
      } else if (!saidByEvent) {
        context.ui.toast.show({ title: "Yandex AI Studio", message: answer.value.text, variant: answer.value.variant, duration: 10_000 })
      }
      // What happened has been said: the toast of the state is not needed
      // on top of it.
      toldByEvents++
      void refreshStatus()
    }
    /**
     * The action of `/yc-update`: the plugin is updated to the version npm
     * has. OpenCode is asked to ask npm right now — the mark in its list of
     * the plugins may be a day old — and, when there is a newer version, to
     * install it (`src/tui/rpc.ts`). OpenCode then loads both parts of the
     * plugin anew from the new version, this part included, so nothing is
     * told of the success from here: the hint on the home screen goes away
     * with the reload. The toasts are those of the command alone — what it
     * is doing and what went wrong — and never an announcement of a newer
     * version: the line on the home screen is what tells of it.
     */
    const runUpdate = async () => {
      const tell = (message: string, variant: ToastVariant) =>
        context.ui.toast.show({ title: "Yandex AI Studio", message, variant, duration: 10_000 })
      let current = pluginUpdate()
      // Right after the start the last answer of `status` may be older than the list of OpenCode — the plugin is not
      // listed in it yet —, and the command would say there is nothing to update. So the state is asked for anew
      // first, and only a state that is unknown after that is told of.
      if (current.state === "unknown") {
        await refreshStatus(true)
        if (!alive) return
        current = pluginUpdate()
      }
      if (current.state === "disabled") {
        await tell("The check for updates is switched off: the option updateCheck of the plugin is false.", "warning")
        return
      }
      if (current.state === "local") {
        await tell("This copy of the Yandex AI Studio plugin runs from a directory: /yc-update updates a plugin installed from npm.", "info")
        return
      }
      if (current.state === "unknown") {
        await tell("OpenCode does not list the Yandex AI Studio plugin as a package: there is nothing to update.", "warning")
        return
      }
      const installing = () => tell("OpenCode is already installing a newer version of the Yandex AI Studio plugin.", "info")
      if (current.state === "updating") return installing()
      const checked = await checkPlugin(context, current.target)
      if (!alive) return
      if (!checked.ok) return tell(`OpenCode could not check for a newer version of the Yandex AI Studio plugin: ${checked.error}`, "error")
      if (checked.value.state === "updating") return installing()
      const version = "version" in checked.value ? checked.value.version : undefined
      if (checked.value.state !== "available")
        return tell(`Yandex AI Studio plugin${version !== undefined ? ` ${version}` : ""} is the latest version.`, "info")
      void tell(`Updating the Yandex AI Studio plugin${version !== undefined ? ` ${version}` : ""}…`, "info")
      const updated = await updatePlugin(context, current.target)
      if (!alive) return
      // The update may end without the reload that was expected (the new version did not load: OpenCode keeps this
      // one, and tells of it with a toast of its own): the state is asked for anew all the same.
      if (!updated.ok) await tell(`The update of the Yandex AI Studio plugin did not go through: ${updated.error}`, "error")
      void refreshStatus()
    }
    context.keymap.layer(() => ({
      mode: "global",
      commands: pluginCommands().flatMap((command) => {
        const named = {
          id: command.id,
          title: command.title,
          description: command.description,
          group: COMMAND_GROUP,
          palette: true as const,
          run() {
            if (command.run.kind === "window") {
              if (command.run.window === "debug") openDebug()
              else if (command.run.window === "usage") openUsage()
              else if (command.run.window === "analytics") openAnalytics()
              else openFolder()
              return
            }
            if (command.run.kind === "update") return void runUpdate()
            void askAction(command.run.method)
          },
        }
        // A command that owns its name in the prompt — it opens a window or updates the plugin — runs itself wherever
        // its name is submitted; the actions are commands of the server, and a name belongs to one part.
        return command.run.kind === "action" ? [named] : [{ ...named, slash: { name: command.name, arguments: true as const } }]
      }),
    }))

    return () => {
      stopStage()
      stopSucceeded()
      stopFailed()
      stopChanged()
      stopUpdate()
      stopUsage()
      stopReport()
      // The part is gone: the window must not stay without the code that closes it.
      hideWindow()
      alive = false
    }
  },
})
