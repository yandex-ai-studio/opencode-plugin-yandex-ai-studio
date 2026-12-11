import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { YandexAuth, type DebugReport, type UsageRefresh } from "../rpc.js"
import { DebugDialog } from "./debug.js"
import { UsageDialog } from "./usage.js"
import {
  authSucceededMessage,
  authWaitingMessage,
  footerFeedback,
  footerText,
  askUntil,
  limitReachedMessage,
  type UsagePercentages,
} from "./text.js"

/**
 * TUI part: surfaces the plugin auth lifecycle and subscription usage.
 *
 * - OS notification when `yc` opens the browser (you might be in another window)
 * - toast on waiting / success / failure / rate limit
 * - persistent footer indicator: YC[AUTH…] while logging in, YC[p%/w%] otherwise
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

    const notify = (title: string, message: string) =>
      void context.attention
        .notify({ title, message, notification: { when: "always" } })
        .catch(() => {})

    const stop = auth.events.on("auth.waiting", (event) => {
      const data = event.data as { profile?: string; timeoutMs: number }
      setWaiting(true)
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: authWaitingMessage(data.profile, data.timeoutMs),
        variant: "warning",
      })
      notify("OpenCode is waiting for a sign-in to Yandex Cloud", "yc opened a browser for you to log in")
    })

    const stopSucceeded = auth.events.on("auth.succeeded", (event) => {
      const data = event.data as { expiresAt: number }
      setWaiting(false)
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: authSucceededMessage(data.expiresAt),
        variant: "success",
        duration: 3000,
      })
    })

    const stopFailed = auth.events.on("auth.failed", (event) => {
      const data = event.data as { reason: string; timedOut: boolean }
      setWaiting(false)
      context.ui.toast.show({
        title: "Yandex AI Studio",
        message: data.reason,
        variant: "error",
      })
      if (data.timedOut) {
        notify("Could not refresh the YC token", "The browser sign-in was not completed in time")
      }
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
    })

    // The footer learns the usage from the event `usage.updated`, and an event
    // is not repeated: when this part starts after the server part has sent it
    // (a new window, a reload of the plugin), the indicator would stay empty
    // until the next fetch. So the current snapshot is asked for as well, calmly.
    let alive = true
    void askUntil(() => auth.usage({}) as Promise<UsagePercentages | null>, { alive: () => alive }).then((snapshot) => {
      if (snapshot) setUsage({ primaryPercent: snapshot.primaryPercent, secondaryPercent: snapshot.secondaryPercent })
    })

    // Persistent status in the footer: waiting for the browser login, or the
    // usage snapshot once known (primary window % / weekly window %).
    // Two claims: the home screen footer and the in-session prompt footer.
    // The colours are the theme's: `context.theme` gives the current theme,
    // and it is read on every render, so a change of theme reaches the indicator.
    const renderStatus = () => {
      const feedback = context.theme.text.feedback
      if (waiting()) return <text fg={feedback.warning.base}>YC[AUTH…]</text>
      const u = usage()
      if (!u) return null
      return (
        <text fg={feedback[footerFeedback(u)].base}>{footerText(u)}</text>
      )
    }
    context.ui.slot({ append: "home.footer.status", render: renderStatus })
    context.ui.slot({ append: "prompt.footer.status", render: renderStatus })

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
            context.ui.dialog.set({ size: "xlarge" })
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
            context.ui.dialog.set({ size: "large" })
          },
        },
      ],
    }))

    return () => {
      stop()
      stopSucceeded()
      stopFailed()
      stopUsage()
      stopReport()
      setWaiting(false)
      alive = false
    }
  },
})
