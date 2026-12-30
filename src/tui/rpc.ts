import type { Plugin } from "@opencode/plugin/tui"
import { listedAs, PLUGIN_ID, updateOf, type ListedPlugin } from "../plugin-update.js"
import { YandexAuth, type PluginUpdate } from "../rpc.js"

/**
 * How the interface part speaks to the server part of the plugin: through
 * `serverOf(context)` and through nothing else (a test keeps it so). A call
 * waits while the server part is not there yet.
 *
 * The server of OpenCode keeps a copy of the server part for every directory,
 * and that copy is not always there. It is still loading when OpenCode starts
 * and when a window opens in a directory; it is loaded anew when a file of the
 * plugin is saved. And OpenCode unloads the copy of a directory that saw no
 * session activity for an hour, while the window of that directory stays
 * open: the first request after that loads the copy again, but is answered
 * before the copy is there (checked live on 2.5.1: `POST /api/rpc/…` is
 * answered with 400 a millisecond or two after `location services booted`,
 * and the plugins of the directory start loading some ten milliseconds
 * after it). So the window of `/yc-usage` opened after an hour showed "RPC
 * is unavailable" once.
 *
 * Such a request is refused with `rpc.unavailable`, and the next one is
 * answered. So one refusal is not a failure: the call is made again until the
 * copy answers or the limit passes.
 */

/** The pause before the second attempt, the third one and so on; the last one is repeated. */
export const RPC_WAIT_PAUSES_MS: readonly number[] = [250, 500, 1_000, 2_000]
/** How long to keep asking in total before the last answer is returned as it is. */
export const RPC_WAIT_LIMIT_MS = 20_000

/** The outcome of `waitForRpc`: the value, or the text of the last refusal. */
export type Attempt<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

/** How a wait asks: how long in total, with which pauses, whether what waits is still there, and which answers are not final yet. */
export interface WaitOptions<T> {
  readonly limitMs?: number
  readonly pausesMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
  readonly alive?: () => boolean
  /**
   * An answer that is not final yet: the server part is there and answered,
   * but the answer is "not known yet" (`usage` answers `null` until the quota
   * is fetched). It is asked for again the way a refusal is, and when the
   * limit passes, that answer is returned.
   */
  readonly until?: (value: T) => boolean
}

/**
 * Whether the server part is not there yet, by the shape of the refusal as
 * the client gives it (seen live in the interface on 2.5.1). The shape is
 * read off any value, an `Error` or not: the class decides nothing.
 *
 * - `rpc.unavailable` carries its `type` on a plain object `{ type, message }`:
 *   the domain of the plugin is not registered for this directory. That is so
 *   while its copy is still loading: a cold start, the wake-up of a directory
 *   OpenCode unloaded, a reload of the plugin.
 * - `ClientError` with the reason `Transport` is an `Error` of the client
 *   itself: the server was not reached at all. Seen live with a request
 *   aborted before it was sent; a server that is down takes the same way by
 *   the code of the client (`not seen live`).
 *
 * Anything else is a final answer: a method that failed (`rpc.internal`) is
 * not asked for again.
 */
export function serverAbsent(error: unknown): boolean {
  const refusal = error as { type?: unknown; name?: unknown; reason?: unknown } | null | undefined
  return refusal?.type === "rpc.unavailable" || (refusal?.name === "ClientError" && refusal?.reason === "Transport")
}

/** The message of a refusal of any shape: the client of the RPC gives plain objects as well as `Error`s. */
export function refusalText(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message
  return typeof message === "string" ? message : String(error)
}

/**
 * Calls the server part; while it is not there yet, calls again after a
 * growing pause. Anything else is final at once: a refusal that says
 * something else, and every answer — except an answer that `until` calls not
 * final, which is asked for again. After `limitMs` in total the last answer
 * is returned as it is: the value, or the text of the last refusal. Nothing
 * more is asked once `alive` says what waited is gone.
 */
export async function waitForRpc<T>(call: () => Promise<T>, options: WaitOptions<T> = {}): Promise<Attempt<T>> {
  const limitMs = options.limitMs ?? RPC_WAIT_LIMIT_MS
  const pausesMs = options.pausesMs ?? RPC_WAIT_PAUSES_MS
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const alive = options.alive ?? (() => true)
  const startedAt = now()
  for (let attempt = 0; ; attempt++) {
    let outcome: Attempt<T>
    let again: boolean
    try {
      const value = await call()
      outcome = { ok: true, value }
      again = options.until !== undefined && !options.until(value)
    } catch (caught) {
      outcome = { ok: false, error: refusalText(caught) }
      again = serverAbsent(caught)
    }
    // Without a pause there is no asking again.
    const pauseMs = pausesMs[Math.min(attempt, pausesMs.length - 1)]
    if (!again || pauseMs === undefined || !alive() || now() + pauseMs - startedAt > limitMs) return outcome
    await sleep(pauseMs)
    // What waited may be gone by the end of the pause.
    if (!alive()) return outcome
  }
}

type MethodName = keyof typeof YandexAuth.methods

/**
 * The server part of this directory, as the interface part sees it.
 *
 * - `call<Answer>(method, input, options)` asks a method and waits while the
 *   server part is not there yet (`waitForRpc`). What waits passes `alive`,
 *   so that nothing more is asked once it is gone. The schemas of the
 *   contract are plain JSON, so they carry no TypeScript types: the type of
 *   the answer is the one the caller names.
 * - `events` are the events of the contract.
 *
 * The client is read at every attempt, the way the SDK asks: it is new
 * after the server restarts.
 */
export function serverOf(context: Plugin.Context) {
  const client = () => context.client.rpc(YandexAuth)
  return {
    call<Answer>(method: MethodName, input: object, options?: WaitOptions<Answer>): Promise<Attempt<Answer>> {
      // A method is taken by its name here; the client of the SDK types each of them on its own.
      const methods = () => client() as unknown as Record<string, (input: object) => Promise<unknown>>
      return waitForRpc(() => methods()[method](input) as Promise<Answer>, options)
    },
    get events() {
      return client().events
    },
  }
}

/**
 * The calls to OpenCode itself, for the command `/yc-update`: the one place
 * of the interface part where the client of OpenCode is taken for anything
 * but the server part of the plugin. The server part cannot update itself —
 * it only reads the list of the plugins — so the interface part asks OpenCode
 * the way its dialog `/plugins` does (seen live on 2.5.1, the stand
 * `docs/plans/update-probe`):
 *
 * - `plugin.check` makes OpenCode ask npm right now whether the package has
 *   a newer version; otherwise its answer is a day old at most. The answer
 *   is the list of the plugins with fresh marks, and the entry of the plugin
 *   is read out of it as the server part reads it (`updateOf`);
 * - `plugin.update` installs the newer version. OpenCode loads both parts of
 *   the plugin anew from it — this part included, which is why nothing can
 *   be told of the success from here: the hint goes away with the reload.
 *
 * A refusal is returned as text, like a refusal of the server part
 * (`Attempt`); the calls are not repeated — OpenCode is there when its
 * interface part is.
 */
export async function checkPlugin(context: Plugin.Context, target: string): Promise<Attempt<PluginUpdate>> {
  try {
    const result = await context.client.plugin.check({ location: locationOf(context), target })
    return { ok: true, value: updateOf(listedAs(result.data as readonly ListedPlugin[], PLUGIN_ID), { updateCheck: true }) }
  } catch (caught) {
    return { ok: false, error: refusalText(caught) }
  }
}

export async function updatePlugin(context: Plugin.Context, target: string): Promise<Attempt<void>> {
  try {
    await context.client.plugin.update({ location: locationOf(context), targets: [target] })
    return { ok: true, value: undefined }
  } catch (caught) {
    return { ok: false, error: refusalText(caught) }
  }
}

/** The directory this window of OpenCode works with: the way the dialog `/plugins` of OpenCode names it. */
const locationOf = (context: Plugin.Context) => context.location ?? context.data.location.default()
