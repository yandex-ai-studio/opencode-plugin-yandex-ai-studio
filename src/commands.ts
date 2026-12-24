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
   */
  readonly run:
    | { readonly kind: "window"; readonly window: "debug" | "usage" }
    | { readonly kind: "action"; readonly method: "signIn" | "signOut" }
}

/** The group of the commands of the plugin in the command palette. */
export const COMMAND_GROUP = "Yandex AI Studio"

/**
 * The commands of the plugin, in the order they are declared, for the way
 * the plugin signs in. The sign-out exists with the OAuth sign-in alone:
 * only its tokens are the ones the plugin can revoke; the sign-in of `yc`
 * belongs to `yc`. The description of the sign-in says what it does with
 * that way: a new IAM token, or the browser.
 *
 * Both parts pass what they know. The server part knows the way from its
 * options. The interface part learns it from the answer of the method
 * `status`: the options of the plugin do not reach it, so it must not read
 * them here.
 */
export function pluginCommands(method: "yc" | "oauth" = "yc"): readonly CommandSpec[] {
  const commands: CommandSpec[] = [
    {
      name: "yc-auth",
      id: "yandex-ai-studio.auth",
      title: "Yandex AI Studio: sign in",
      description: method === "oauth" ? "Sign in to Yandex AI Studio again (the browser)" : "Refresh the Yandex Cloud IAM token (yc iam create-token)",
      run: { kind: "action", method: "signIn" },
    },
  ]
  if (method === "oauth") {
    commands.push({
      name: "yc-signout",
      id: "yandex-ai-studio.signout",
      title: "Yandex AI Studio: sign out",
      description: "Sign out of Yandex AI Studio: revoke its tokens",
      run: { kind: "action", method: "signOut" },
    })
  }
  commands.push(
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
      description: "Show Yandex AI Studio subscription usage and rate limits",
      run: { kind: "window", window: "usage" },
    },
  )
  return commands
}
