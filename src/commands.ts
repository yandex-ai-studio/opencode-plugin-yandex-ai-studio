/**
 * Every command of the plugin, declared once.
 *
 * The two parts of the plugin register what is theirs from this table, so a
 * new command is added here and appears everywhere it belongs: in the
 * command palette of the terminal (Ctrl+P), in the suggestions of the
 * prompt, and among the commands of the server for the clients that have no
 * interface part (`opencode run`, the web application).
 *
 * A name belongs to one part alone. OpenCode 2.5 lists a name twice in the
 * suggestions of the prompt when both the interface part and the server part
 * have it.
 */
export interface CommandSpec {
  /** The name after the slash in the prompt: `/yc-auth`. */
  readonly name: string
  /**
   * The id of the command of the interface part — in the command palette,
   * and for a keybind the user sets: `yandex-ai-studio.` and the name of
   * the command without `yc-`.
   */
  readonly id: string
  /** The line of the command palette. */
  readonly title: string
  /** The second line of the command palette, and the line of the suggestions of the prompt. */
  readonly description: string
  /**
   * What the command does, and which part owns its name in the prompt.
   *
   * - A window is opened by the interface part. It owns the name there: the
   *   command runs itself wherever its name is submitted, the home screen
   *   and a session alike, and never reaches the model.
   * - An action is done by the server part. It owns the name: the command is
   *   registered with the server for every client of the server, and
   *   OpenCode runs it inside a session (given on the home screen, it opens
   *   one). From the command palette the interface part asks the server part
   *   for the same action, and no session is opened.
   * - The plugin is updated to the version npm has. The server part cannot
   *   update itself: the interface part asks OpenCode itself (`plugin.check`
   *   and `plugin.update`, the way the dialog `/plugins` does), and OpenCode
   *   loads both parts anew from the new version. The name is owned like
   *   that of a window.
   */
  readonly run:
    | { readonly kind: "window"; readonly window: "debug" | "usage" | "analytics" | "folder" }
    | { readonly kind: "action"; readonly method: "signIn" | "signOut" }
    | { readonly kind: "update" }
}

/** The group of the commands of the plugin in the command palette. */
export const COMMAND_GROUP = "Yandex AI Studio"

/**
 * The commands of the plugin, in the order they are declared. Both parts
 * register what is theirs. The interface part must not read the options of
 * the plugin here: they do not reach it.
 */
export function pluginCommands(): readonly CommandSpec[] {
  return [
    {
      name: "yc-auth",
      id: "yandex-ai-studio.auth",
      title: "Yandex AI Studio: sign in",
      description: "Sign in to Yandex AI Studio again (the browser)",
      run: { kind: "action", method: "signIn" },
    },
    {
      name: "yc-signout",
      id: "yandex-ai-studio.signout",
      title: "Yandex AI Studio: sign out",
      description: "Sign out of Yandex AI Studio: revoke its tokens",
      run: { kind: "action", method: "signOut" },
    },
    {
      name: "yc-debug",
      id: "yandex-ai-studio.debug",
      title: "Yandex AI Studio: debug",
      description: "Options, token, models and quota",
      run: { kind: "window", window: "debug" },
    },
    {
      name: "yc-usage",
      id: "yandex-ai-studio.usage",
      title: "Yandex AI Studio: usage",
      description: "Show Yandex AI Studio subscription usage and limits",
      run: { kind: "window", window: "usage" },
    },
    {
      name: "yc-analytics",
      id: "yandex-ai-studio.analytics",
      title: "Yandex AI Studio: analytics",
      description: "What the plugin sent about the turns on its models",
      run: { kind: "window", window: "analytics" },
    },
    {
      name: "yc-switch-folder",
      id: "yandex-ai-studio.switch-folder",
      title: "Yandex AI Studio: switch folder",
      description: "Choose the folder Yandex AI Studio works with",
      run: { kind: "window", window: "folder" },
    },
    {
      name: "yc-update",
      id: "yandex-ai-studio.update",
      title: "Yandex AI Studio: update",
      description: "Update the Yandex AI Studio plugin",
      run: { kind: "update" },
    },
  ]
}
