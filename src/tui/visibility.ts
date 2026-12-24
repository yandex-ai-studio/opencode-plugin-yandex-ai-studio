/**
 * Where the indicators of the plugin are shown: one decision for every place
 * they can take.
 *
 * The plugin is one provider of OpenCode among others, and a session may be
 * on a model of another one. There the state of the plugin is of no use —
 * that model spends none of the quota and needs none of the sign-ins — so the
 * indicators and the advice to sign in stay out of such a session. They are
 * shown:
 *
 * - on the home screen, whatever model is selected there for a new session;
 * - inside a session only when a model of the provider of the plugin is
 *   selected in the prompt, or when OpenCode has no models at all: then the
 *   sign-in to the plugin is the way to get any.
 *
 * Every indicator of the plugin goes through `indicatorVisibility` and
 * through nothing else: the indicator under the prompt input (the quota, the
 * sign-in waited for, the state without a sign-in), the advice above the
 * prompt input inside a session and the bottom line of the home screen. The
 * decision is a pure function of what is on the screen, so it is checked
 * without the interface and can be explained in the window of `/yc-debug`.
 *
 * Toasts and notifications are not indicators: they report an event of the
 * sign-in the moment it happens, wherever the user is, and are not decided
 * here.
 *
 * The module is pure: it knows nothing of Solid or of OpenTUI, like the
 * texts in `text.ts`.
 */

/** The screen that is on: the home screen, a session, or another route (a page of a plugin). */
export type Screen = "home" | "session" | "other"

/**
 * A model as far as this decision goes: whose it is. The prompt tells more
 * about it (the model, the variant); none of that matters here.
 */
export type AnyModel = { readonly providerID: string; readonly [name: string]: unknown }

/** A route as far as this decision goes: its type; a session route carries its id, a plugin page its name. */
export type AnyRoute = { readonly type: string; readonly [name: string]: unknown }

/** What the screen is, as far as the indicators of the plugin go. */
export interface ScreenFacts {
  /** The route of OpenCode as it is now (see `screenOfRoute`). */
  readonly screen: Screen
  /** The model selected in the prompt, if any. */
  readonly selected: AnyModel | undefined
  /**
   * The models OpenCode offers in the prompt, if it has told them: undefined
   * until then, and an empty list when there are none.
   */
  readonly models: readonly unknown[] | undefined
  /**
   * The id under which the plugin registered its provider (`providerIdOf` in
   * `rpc.ts`): the interface part takes it from the answer of `status`, for
   * the options of the plugin do not reach it.
   */
  readonly providerID: string
}

/** Why the indicators are shown. */
export type ShownBecause = "home screen" | "model of the plugin" | "no models"

/** Why the indicators are hidden. */
export type HiddenBecause = "another screen" | "model of another provider" | "models not known yet" | "no model selected"

/** The decision about the indicators of the plugin on the screen that is on, with the reason. */
export type Visibility = { readonly shown: true; readonly because: ShownBecause } | { readonly shown: false; readonly because: HiddenBecause }

/**
 * The screen as the router of OpenCode tells it: the home screen and a
 * session are themselves, and every other route — a page of a plugin — is
 * `other`.
 */
export function screenOfRoute(route: AnyRoute): Screen {
  return route.type === "home" || route.type === "session" ? route.type : "other"
}

/**
 * Whether the indicators of the plugin are shown on the screen that is on,
 * and why.
 *
 * Nothing is concluded from what is not known: until OpenCode has told its
 * models there may be some, so a session where no model of the plugin is
 * selected shows nothing, rather than the advice to sign in for a moment.
 * A model of the plugin is known without the list — a session remembers its
 * model — so a session on such a model shows the indicators at once.
 */
export function indicatorVisibility(facts: ScreenFacts): Visibility {
  // The home screen is where a session is started and a provider is chosen for it: the plugin is to be seen there.
  if (facts.screen === "home") return { shown: true, because: "home screen" }
  // The other routes of OpenCode (the pages of plugins) are neither: nothing of the plugin is shown there.
  if (facts.screen !== "session") return { shown: false, because: "another screen" }
  if (facts.selected?.providerID === facts.providerID) return { shown: true, because: "model of the plugin" }
  // Without a model in OpenCode nothing can be done until a provider is signed in to; the plugin tells how.
  if (facts.models?.length === 0) return { shown: true, because: "no models" }
  if (facts.selected !== undefined) return { shown: false, because: "model of another provider" }
  if (facts.models === undefined) return { shown: false, because: "models not known yet" }
  return { shown: false, because: "no model selected" }
}
