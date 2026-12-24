/**
 * The one decision about where the indicators of the plugin are shown
 * (`indicatorVisibility` in `src/tui/visibility.ts`), without the interface:
 * every indicator of the plugin goes through it, so these cases are the rule
 * itself.
 */
import { describe, expect, test } from "bun:test"
import { DEFAULT_PROVIDER_ID, providerIdOf } from "../../src/rpc.js"
import { indicatorVisibility, screenOfRoute, type HiddenBecause, type ScreenFacts, type ShownBecause } from "../../src/tui/visibility.js"

/** A model of the provider of the plugin, as the prompt tells the selected model. */
const OURS = { providerID: DEFAULT_PROVIDER_ID, modelID: "gpt://b1gfolder000000000/aliceai-llm-flash/latest" }
/** A model of another provider of OpenCode. */
const THEIRS = { providerID: "opencode", modelID: "big-pickle" }
/** The models OpenCode offers when it has some: both providers. */
const MODELS = [THEIRS, OURS]

/** The facts of a session on a model of another provider; a test changes what it needs. */
const session = (changes: Partial<ScreenFacts> = {}): ScreenFacts => ({
  screen: "session",
  selected: THEIRS,
  models: MODELS,
  providerID: DEFAULT_PROVIDER_ID,
  ...changes,
})

const shown = (facts: ScreenFacts, because: ShownBecause) => expect(indicatorVisibility(facts)).toEqual({ shown: true, because })
const hidden = (facts: ScreenFacts, because: HiddenBecause) => expect(indicatorVisibility(facts)).toEqual({ shown: false, because })

describe("screenOfRoute: the route as the host tells it", () => {
  test("the home screen and a session are themselves; every other route is another screen", () => {
    expect(screenOfRoute({ type: "home" })).toBe("home")
    expect(screenOfRoute({ type: "session", sessionID: "ses_123" })).toBe("session")
    expect(screenOfRoute({ type: "plugin", id: "story", name: "Storybook" })).toBe("other")
  })
})

describe("on the home screen the indicators are always shown", () => {
  test("whatever model is selected for a new session", () => {
    shown({ screen: "home", selected: THEIRS, models: MODELS, providerID: DEFAULT_PROVIDER_ID }, "home screen")
    shown({ screen: "home", selected: OURS, models: MODELS, providerID: DEFAULT_PROVIDER_ID }, "home screen")
  })

  test("with no model selected and before OpenCode has told its models", () => {
    shown({ screen: "home", selected: undefined, models: undefined, providerID: DEFAULT_PROVIDER_ID }, "home screen")
  })
})

describe("inside a session", () => {
  test("shown when a model of the plugin is selected", () => {
    shown(session({ selected: OURS }), "model of the plugin")
  })

  test("a model of the plugin selected is enough: the session remembers it before OpenCode has told its models", () => {
    shown(session({ selected: OURS, models: undefined }), "model of the plugin")
  })

  test("hidden when a model of another provider is selected, though the plugin has models too", () => {
    hidden(session(), "model of another provider")
  })

  test("shown when OpenCode has no models at all: a sign-in to the plugin is the way to get any", () => {
    shown(session({ selected: undefined, models: [] }), "no models")
  })

  test("hidden while OpenCode has not told its models: nothing is concluded from what is not known", () => {
    hidden(session({ selected: undefined, models: undefined }), "models not known yet")
  })

  test("hidden when no model is selected and OpenCode has models", () => {
    hidden(session({ selected: undefined }), "no model selected")
  })
})

describe("on another route", () => {
  test("nothing is shown, even with a model of the plugin selected", () => {
    hidden(session({ screen: "other", selected: OURS }), "another screen")
  })
})

describe("the id of the provider", () => {
  test("is the option `providerID`, or the default", () => {
    expect(providerIdOf(undefined)).toBe(DEFAULT_PROVIDER_ID)
    expect(providerIdOf({})).toBe(DEFAULT_PROVIDER_ID)
    expect(providerIdOf({ providerID: "my-studio" })).toBe("my-studio")
  })

  test("a model counts as the plugin's by the id of its provider", () => {
    shown(session({ selected: { providerID: "my-studio", modelID: OURS.modelID }, providerID: "my-studio" }), "model of the plugin")
    // The model of the plugin registered under another id is a model of another provider.
    hidden(session({ selected: { providerID: "my-studio", modelID: OURS.modelID }, providerID: DEFAULT_PROVIDER_ID }), "model of another provider")
    hidden(session({ selected: OURS, providerID: "my-studio" }), "model of another provider")
  })
})
