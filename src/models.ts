/**
 * HTTP error from a Yandex AI Studio endpoint. Carries the status so callers
 * (auth self-heal, 429 backoff) can branch on it instead of parsing the text.
 */
import type { Logger } from "./log.js"

export class ApiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = "ApiHttpError"
  }
}

/**
 * Normalized model entry from the Codex catalog
 * (`GET {baseURL}/models-codex`, folder via `x-folder-id` header).
 */
export interface CodexCatalogModel {
  /** Full modelID, constructed as `gpt://<folder>/<slug>/latest`. */
  readonly id: string
  readonly slug: string
  /** Human-readable name (`display_name`), falls back to the slug. */
  readonly name: string
  /** Context window in tokens, when reported. */
  readonly context?: number
  /** The model accepts image input. */
  readonly vision: boolean
  /** `visibility == "list"` — should appear in pickers. */
  readonly visible: boolean
  /** The model can be called via the API (in chat requests). */
  readonly supportedInApi: boolean
  /** Thinking efforts supported by the model (`supported_reasoning_levels`). */
  readonly efforts: readonly { effort: string; description: string }[]
  /** The catalog's default thinking effort, when reported. */
  readonly defaultEffort?: string
}

/**
 * Subscription usage/rate limits from the Codex endpoint
 * (`GET {baseURL}/api/codex/usage`, folder via `x-folder-id`).
 */
export interface CodexUsage {
  readonly planType: string
  readonly primaryPercent: number
  readonly secondaryPercent: number
  readonly primaryResetAt?: number
  readonly secondaryResetAt?: number
  /** True when a rate limit window is exhausted (requests will 429). */
  readonly limitReached: boolean
  /** Seconds until the exhausted window resets; for the retry backoff. */
  readonly resetAfterSeconds?: number
}

/**
 * Fetch the subscription usage snapshot. Used for quota display and to
 * schedule a smart retry after a 429.
 */

/** What the requests to AI Studio and to Resource Manager report to the log. */
export type RequestLog = Pick<Logger, "debug" | "warn">

/** The options every request to AI Studio takes. */
type FetchOptions = { timeoutMs?: number; signal?: AbortSignal; log?: RequestLog }

/**
 * The servers the requests go to, as the log names them. `api` is AI Studio
 * (the default), `oauth` the servers of the OAuth sign-in (`src/oauth.ts`), the
 * rest are the services of Yandex Cloud (`src/yandex-cloud.ts`). Any other
 * name is accepted: a new server needs no change here.
 */
export type RequestKind = "api" | "oauth" | (string & Record<never, never>)

/**
 * One request, for the log: the address (it holds no secret), the status and
 * the time it took. An answer that is not a success is a warning, so that it
 * is found without the DEBUG level. The headers and the body are never
 * written: the headers carry the token.
 */
export async function request(
  log: RequestLog | undefined,
  endpoint: string,
  init: RequestInit,
  kind: RequestKind = "api",
): Promise<Response> {
  const started = Date.now()
  try {
    const res = await fetch(endpoint, init)
    const fields = { endpoint, status: res.status, tookMs: Date.now() - started }
    if (res.ok) log?.debug(`${kind} request answered`, fields)
    else log?.warn(`${kind} request rejected`, fields)
    return res
  } catch (err) {
    log?.warn(`${kind} request did not complete`, { endpoint, tookMs: Date.now() - started, error: (err as Error).message })
    throw err
  }
}

export async function fetchCodexUsage(
  endpoint: string,
  token: string,
  opts: FetchOptions & { folderId?: string } = {},
): Promise<CodexUsage> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5_000)
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener("abort", onAbort)
  try {
    const res = await request(opts.log, endpoint, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(opts.folderId ? { "x-folder-id": opts.folderId } : {}),
      },
      signal: controller.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => "<no body>")
      throw new ApiHttpError(`${endpoint} → HTTP ${res.status}: ${body.slice(0, 300)} (token=${token.slice(0, 6)}…)`, res.status)
    }
    interface Window {
      used_percent?: number
      reset_after_seconds?: number
      reset_at?: number
    }
    interface Raw {
      plan_type?: string
      rate_limit?: {
        allowed?: boolean
        limit_reached?: boolean
        primary_window?: Window
        secondary_window?: Window
      }
    }
    const body = (await res.json()) as Raw
    const rate = body.rate_limit
    const pct = (w?: Window) => (typeof w?.used_percent === "number" ? Math.max(0, Math.min(100, w.used_percent)) : 0)
    const limitReached = rate?.limit_reached === true || rate?.allowed === false
    // Prefer the window that is exhausted; otherwise the stricter (larger) one.
    const resetSource =
      rate?.primary_window?.reset_after_seconds && rate?.primary_window.used_percent === 100
        ? rate.primary_window
        : rate?.secondary_window
    return {
      planType: body.plan_type ?? "unknown",
      primaryPercent: pct(rate?.primary_window),
      secondaryPercent: pct(rate?.secondary_window),
      primaryResetAt:
        typeof rate?.primary_window?.reset_at === "number" ? rate.primary_window.reset_at * 1000 : undefined,
      secondaryResetAt:
        typeof rate?.secondary_window?.reset_at === "number" ? rate.secondary_window.reset_at * 1000 : undefined,
      limitReached,
      resetAfterSeconds:
        typeof resetSource?.reset_after_seconds === "number" ? resetSource.reset_after_seconds : undefined,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", onAbort)
  }
}

/**
 * User's active AI Studio subscriptions (`GET {baseURL}/subscriptions`,
 * Bearer IAM token; no folder header — the handle resolves the caller).
 * The current Codex client picks the first subscription the same way.
 */
export interface UserSubscription {
  readonly id: string
  readonly cloudId: string
  readonly folderId: string
  readonly organizationId?: string
  readonly tariffId?: string
  /** Every field of the answer as it came; for the debug window. */
  readonly raw: Readonly<Record<string, string>>
}

export async function fetchSubscriptions(
  endpoint: string,
  token: string,
  opts: FetchOptions = {},
): Promise<readonly UserSubscription[]> {
  // The endpoint is flaky upstream: intermittent `500 internal server error`
  // responses were observed in production (roughly 1 in 4 calls). A single
  // failure during startup would leave the provider without a folder — and
  // therefore without models — until the next inventory tick, so retry 5xx a
  // couple of times with a short backoff. Other statuses (401/403/404) are
  // real answers and are surfaced immediately.
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, attempt * 500))
    try {
      return await fetchSubscriptionsOnce(endpoint, token, opts)
    } catch (err) {
      lastError = err
      if (!(err instanceof ApiHttpError) || err.status < 500) throw err
    }
  }
  throw lastError
}

async function fetchSubscriptionsOnce(
  endpoint: string,
  token: string,
  opts: FetchOptions,
): Promise<readonly UserSubscription[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5_000)
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener("abort", onAbort)
  try {
    const res = await request(opts.log, endpoint, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      signal: controller.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => "<no body>")
      throw new ApiHttpError(`${endpoint} → HTTP ${res.status}: ${body.slice(0, 300)} (token=${token.slice(0, 6)}…)`, res.status)
    }
    interface Raw {
      id?: string
      cloud_id?: string
      folder_id?: string
      organization_id?: string
      tariff_id?: string
    }
    const body = (await res.json()) as { subscriptions?: Raw[] }
    return (body.subscriptions ?? [])
      .map((s) => ({
        id: String(s.id ?? ""),
        cloudId: String(s.cloud_id ?? ""),
        folderId: String(s.folder_id ?? ""),
        organizationId: s.organization_id ?? undefined,
        tariffId: s.tariff_id ?? undefined,
        raw: Object.fromEntries(
          Object.entries(s ?? {}).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]),
        ),
      }))
      .filter((s) => s.id.length > 0)
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", onAbort)
  }
}

/**
 * Fetch the curated model catalog from the Codex-compatible endpoint
 * (`GET {endpoint}` with `Authorization: Bearer <token>` and `x-folder-id`).
 * Response shape: `{ models: [{ slug, display_name, ... }] }`.
 * The endpoint lists only chat-capable models and carries rich metadata
 * (context window, input modalities). It returns slugs, not full modelID
 * URIs, so the `gpt://<folder>/<slug>/latest` id is constructed here.
 */
export async function fetchCodexModels(
  endpoint: string,
  token: string,
  opts: FetchOptions & { folderId?: string } = {},
): Promise<readonly CodexCatalogModel[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5_000)
  const onAbort = () => controller.abort()
  opts.signal?.addEventListener("abort", onAbort)
  try {
    const res = await request(opts.log, endpoint, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        // The Codex endpoint takes the folder from this header (not OpenAI-Project).
        ...(opts.folderId ? { "x-folder-id": opts.folderId } : {}),
      },
      signal: controller.signal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => "<no body>")
      // Never log the raw token: only its redacted prefix goes into the error.
      throw new ApiHttpError(`${endpoint} → HTTP ${res.status}: ${body.slice(0, 300)} (token=${token.slice(0, 6)}…)`, res.status)
    }
    interface Raw {
      slug?: string
      display_name?: string
      context_window?: number
      input_modalities?: string[]
      visibility?: string
      supported_in_api?: boolean
      supported_reasoning_levels?: { effort?: string; description?: string }[]
      default_reasoning_level?: string
    }
    const body = (await res.json()) as { models?: Raw[] }
    return (body.models ?? [])
      .filter((m) => (m.slug ?? "").length > 0)
      .map((m) => ({
        // The endpoint exposes only the slug; the modelID URI format is
        // gpt://<folder>/<slug>/latest.
        id: `gpt://${opts.folderId}/${m.slug}/latest`,
        slug: String(m.slug),
        name: m.display_name ?? String(m.slug),
        context: typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : undefined,
        vision: (m.input_modalities ?? []).includes("image"),
        visible: m.visibility !== "hidden",
        supportedInApi: m.supported_in_api !== false,
        efforts: (m.supported_reasoning_levels ?? [])
          .filter((lvl) => (lvl.effort ?? "").length > 0)
          .map((lvl) => ({ effort: String(lvl.effort), description: lvl.description ?? "" })),
        defaultEffort: m.default_reasoning_level ?? undefined,
      }))
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener("abort", onAbort)
  }
}
