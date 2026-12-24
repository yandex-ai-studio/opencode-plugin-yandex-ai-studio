import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { DEFAULT_INTERACTIVE_TIMEOUT_MS } from "../token.js"
import { YandexAuth, type DebugReport, type UsageRefresh } from "../rpc.js"
import { DebugDialog } from "./debug.js"
import { SignInWindow } from "./signin.js"
import { UsageDialog } from "./usage.js"
import {
  ADVICE_MARGIN_BOTTOM,
  adviceLine,
  authSucceededMessage,
  authWaitingMessage,
  footerFeedback,
  footerText,
  askUntil,
  limitReachedMessage,
  NO_SIGN_IN,
  type NoSignIn,
  type UsagePercentages,
} from "./text.js"

/**
 * TUI part: surfaces the plugin auth lifecycle and subscription usage.
 *
 * - OS notification when `yc` opens the browser (you might be in another window)
 * - a window while the browser waits for the sign-in (`signin.tsx`): says what
 *   is waited for, and closing it (Esc) cancels the sign-in; it closes by
 *   itself when the attempt ends
 * - toast on waiting / success / failure / rate limit
 * - persistent indicator under the prompt input: YC[AUTH…] while logging in,
 *   YC[p%/w%] otherwise; without a sign-in YC[SIGN IN] or YC[ERROR] in red.
 *   The sentence that explains what to do is a line of its own above the
 *   prompt input inside a session, and the bottom line of the home screen;
 *   the row under the prompt input has no room for more than the indicator,
 *   so a toast says the sentence once more when the state begins
 * - `/yc-usage` (and the same command in the command palette): a window with
 *   the plan of the subscription and both quota windows
 * - `/yc-debug` (and the same command in the command palette): a window with
 *   what the plugin received, the token state, the models and the quota
 */
export default Plugin.define({
  id: "yandex-ai-studio.tui",
  setup(context) {
    const auth = context.client.rpc(YandexAuth)
    const [waiting, setWaiting] = createSignal(false)
    const [usage, setUsage] = createSignal<{ primaryPercent: number; secondaryPercent: number } | undefined>()
    /** The state without a sign-in, when there is none; the server part says which. */
    const [noSignIn, setNoSignIn] = createSignal<NoSignIn | undefined>()

    /**
     * Asks the state of the sign-in as the server part reports it now. Asked at the
     * start (the events may have been sent before this part was running) and
     * after every event of the sign-in. With `quiet` the state learned brings
     * no toast: the copy of the plugin that answers reports what happened.
     */
    let alive = true
    const refreshStatus = (quiet = false) =>
      askUntil(() => auth.status({}) as Promise<{ state: string; method?: "yc" | "oauth"; profile?: string; timeoutMs?: number }>, {
        alive: () => alive,
      }).then((status) => {
        if (status && alive) applyState(status.state, status, quiet)
      })

    // ---- the window of attention ----
    // A browser is open for the sign-in (`yc` opened it, or it is the OAuth
    // sign-in): the window says so and offers to cancel. It closes by itself
    // when the attempt ends.
    let attentionOpen = false
    /** Asks the server part to stop the sign-in; the state then becomes `signed-out`. */
    const cancelSignIn = () => {
      if (!attentionOpen) return
      attentionOpen = false
      void auth.cancel({}).catch(() => {})
    }
    /** Closes the window because the attempt has ended: that is not a cancel. */
    const closeAttention = () => {
      if (!attentionOpen) return
      attentionOpen = false
      context.ui.dialog.clear()
    }
    const openAttention = (profile: string | undefined, timeoutMs: number, method: "yc" | "oauth") => {
      if (attentionOpen) return
      attentionOpen = true
      // The window has no key of its own: OpenCode closes it by Esc or Ctrl+C
      // and then reports that here.
      context.ui.dialog.show(
        () => <SignInWindow context={context} profile={profile} timeoutMs={timeoutMs} method={method} />,
        () => {
          // OpenCode calls this for every way the window goes away: Esc or
          // Ctrl+C, another window taking its place, or this part itself. A
          // window closed by this part is already marked closed; what is left
          // is the user's doing, and that means cancel. The window is not
          // touched here: another one may be in its place already.
          if (attentionOpen) cancelSignIn()
        },
      )
      context.ui.dialog.set({ size: "medium" })
    }
    /** The browser is open and waits for the sign-in. */
    const beginWaiting = (profile: string | undefined, timeoutMs: number, method: "yc" | "oauth") => {
      setWaiting(true)
      openAttention(profile, timeoutMs, method)
    }
    /** The attempt is over, well or badly: there is nothing to wait for. */
    const endWaiting = () => {
      setWaiting(false)
      closeAttention()
    }

    // The advice to run `/yc-auth` stays in the status line all the time the
    // state lasts, so the toast about the state comes once, when it begins.
    // The event `auth.failed` brings its own toast with the reason: it is the
    // one for entering the state.
    let told: NoSignIn | undefined
    /** How many toasts of the event `auth.failed` have not been matched to a state report yet. */
    let toldByEvents = 0
    const applyState = (state: string, status: { method?: "yc" | "oauth"; profile?: string; timeoutMs?: number } = {}, quiet = false) => {
      // A browser that was opened before this part was running is known by the state alone.
      if (state === "interactive") beginWaiting(status.profile, status.timeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS, status.method ?? "yc")
      // The attempt is over: the browser is closed, if it was. An attempt that goes on (`refreshing`)
      // says nothing of a browser: the state is answered by the copy of the directory the server was
      // started from, and it may be a copy that waits for the attempt of the window whose browser is open.
      else if (state !== "refreshing") endWaiting()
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

    const stop = auth.events.on("auth.waiting", (event) => {
      const data = event.data as { profile?: string; method?: "yc" | "oauth"; timeoutMs: number }
      beginWaiting(data.profile, data.timeoutMs, data.method ?? "yc")
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: authWaitingMessage(data.profile, data.timeoutMs, data.method),
        variant: "warning",
      })
      notify(
        "OpenCode is waiting for a sign-in to Yandex Cloud",
        data.method === "oauth" ? "A browser is open for you to sign in to Yandex AI Studio" : "yc opened a browser for you to log in",
      )
    })

    const stopSucceeded = auth.events.on("auth.succeeded", (event) => {
      const data = event.data as { expiresAt: number; method?: "yc" | "oauth" }
      endWaiting()
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: authSucceededMessage(data.expiresAt, data.method ?? "yc"),
        variant: "success",
        duration: 3000,
      })
      void refreshStatus()
    })

    const stopFailed = auth.events.on("auth.failed", (event) => {
      const data = event.data as { reason: string; timedOut: boolean; method?: "yc" | "oauth" }
      endWaiting()
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: data.reason,
        variant: "error",
      })
      if (data.timedOut) {
        // The OAuth sign-in is no token of the CLI: the title speaks of the sign-in.
        notify(
          data.method === "oauth" ? "Could not sign in to Yandex AI Studio" : "Could not refresh the YC token",
          "The browser sign-in was not completed in time",
        )
      }
      toldByEvents++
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
    const stopUsage = auth.events.on("usage.updated", (event) => {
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
    const stopReport = auth.events.on("usage.report", (event) => {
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
    // until the next fetch. So the current snapshot is asked for as well, calmly.
    // The state of the sign-in is asked for the same way.
    /** The quota as the server part knows it now; without a snapshot (there is no sign-in) the indicator shows none. */
    const refreshUsage = () =>
      askUntil(() => auth.usage({}) as Promise<UsagePercentages | null>, { alive: () => alive }).then((snapshot) => {
        if (alive) setUsage(snapshot ? { primaryPercent: snapshot.primaryPercent, secondaryPercent: snapshot.secondaryPercent } : undefined)
      })

    // A copy of the plugin in another directory changed the shared sign-in:
    // another account signed in, or the sign-out. The state and the quota are
    // asked for anew, without a toast: the copy that changed the sign-in
    // reports to the window it was asked from.
    const stopChanged = auth.events.on("yandex-auth.changed", () => {
      void refreshStatus(true)
      void refreshUsage()
    })

    void refreshStatus()
    void refreshUsage()

    // Persistent status under the prompt input: waiting for the browser
    // login, the indicator when there is no sign-in, or the usage snapshot
    // once known (primary window % / weekly window %).
    // The colours are the theme's: `context.theme` gives the current theme,
    // and it is read on every render, so a change of theme reaches the indicator.
    const renderStatus = () => {
      const feedback = context.theme.text.feedback
      if (waiting()) return <text fg={feedback.warning.base}>YC[AUTH…]</text>
      const absent = noSignIn()
      if (absent !== undefined) return <text fg={feedback.error.base}>{NO_SIGN_IN[absent].indicator}</text>
      const u = usage()
      if (!u) return null
      return <text fg={feedback[footerFeedback(u)].base}>{footerText(u)}</text>
    }
    // Three places, each with the room it has:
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
    context.ui.slot({ append: "prompt.footer.status", render: renderStatus })
    context.ui.slot({
      before: "home.footer",
      render() {
        const absent = noSignIn()
        if (absent === undefined || waiting()) return null
        // Centred like the prompt input of the home screen: the text takes
        // the whole width of the line and is aligned to its middle, so the
        // sentence stands on the axis of the input at any width of the
        // terminal. (A box with `justifyContent="center"` does not do it:
        // in this place the box gets only the width of its content.)
        return (
          <text fg={context.theme.text.feedback.error.base} width="100%" textAlign="center">
            {NO_SIGN_IN[absent].toast}
          </text>
        )
      },
    })
    context.ui.slot({
      append: "session.composer.top",
      render() {
        const absent = noSignIn()
        if (absent === undefined || waiting()) return null
        const feedback = context.theme.text.feedback
        return (
          // One empty row between the line and the input, the way OpenCode
          // keeps its own "N queued" apart from the input in the same place.
          <text fg={feedback.error.base} marginBottom={ADVICE_MARGIN_BOTTOM}>
            {adviceLine(NO_SIGN_IN[absent].indicator, NO_SIGN_IN[absent].toast)}
          </text>
        )
      },
    })

    // The windows. Each command serves two places: `/yc-…` in the prompt
    // and the command palette (Ctrl+P).
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "yandex-ai-studio.debug",
          title: "Yandex AI Studio: debug",
          description: "Options, token, models and quota",
          group: "Yandex AI Studio",
          slash: { name: "yc-debug" },
          palette: true,
          run() {
            context.ui.dialog.show(() => <DebugDialog context={context} load={() => auth.debug({}) as Promise<DebugReport>} />)
            // The window is in the middle of the screen, and its body keeps to
            // the screen at any size of the terminal (see `Window`).
            context.ui.dialog.set({ size: "xlarge", centered: true })
          },
        },
        {
          id: "yandex-ai-studio.usage",
          title: "Yandex AI Studio: usage",
          description: "Show Yandex AI Studio subscription usage and rate limits",
          group: "Yandex AI Studio",
          slash: { name: "yc-usage" },
          palette: true,
          run() {
            usageWindowOpen = true
            // The host calls the second argument when the dialog is closed.
            context.ui.dialog.show(
              () => <UsageDialog context={context} load={() => auth.refreshUsage({}) as Promise<UsageRefresh>} />,
              () => {
                usageWindowOpen = false
              },
            )
            // The small window stays where OpenCode puts its dialogs, a quarter
            // down the screen: in the middle it would cover the prompt input and
            // the status line of the home screen, which shows the same numbers.
            context.ui.dialog.set({ size: "large" })
          },
        },
      ],
    }))

    return () => {
      stop()
      stopSucceeded()
      stopFailed()
      stopChanged()
      stopUsage()
      stopReport()
      // The part is gone: the window must not stay without the code that closes it.
      closeAttention()
      setWaiting(false)
      alive = false
    }
  },
})
