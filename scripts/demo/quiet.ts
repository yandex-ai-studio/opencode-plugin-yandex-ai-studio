// The least disturbing configuration of the plugin: everything the plugin
// does without being asked is switched off.
//
// The configuration is named in three places, and a test keeps them equal
// (`test/unit/quiet-config.test.ts`): here, in the README (the example in
// «Настройка») and in the mode `quiet` of the demonstration copy
// (`demo.ts`). An option that switches off something the plugin does by
// itself is added here as well.
import type { Options } from "../../src/index.js"

export const QUIET_OPTIONS = {
  /** No events about the turns on the models are sent. */
  analytics: false,
  /** No hint of a newer version on the home screen, and no command `/yc-update`. */
  updateCheck: false,
  /** No attempt to sign in by itself: the browser opens by `/yc-auth` or at a new start of OpenCode only. */
  autologin: false,
  /** The quota is not asked for: no indicator under the prompt input, no toast about the exhausted window. */
  quota: false,
  /** The model of the plugin is not given to new sessions: OpenCode chooses the model by its own rules, as without the plugin. */
  defaultModel: false,
} as const satisfies Options
