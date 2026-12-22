/**
 * The way the plugin gets its token: through the Yandex Cloud CLI (`yc`),
 * or through the sign-in of the browser (OAuth).
 */
export type AuthMethod = "yc" | "oauth"

export interface AuthMethodChoice {
  readonly method: AuthMethod
  /** Why the value of the option was not taken, when it was not. */
  readonly problem?: string
}

/**
 * Reads the option `authMethod`. Without the option the token comes from
 * `yc`. A value this version does not know is not taken: the plugin signs in
 * with `yc`, and the log says so.
 */
export function chooseAuthMethod(value: unknown): AuthMethodChoice {
  if (value === undefined) return { method: "yc" }
  if (value === "yc" || value === "oauth") return { method: value }
  return {
    method: "yc",
    problem: `authMethod is set to ${JSON.stringify(value)}; this version knows "yc" and "oauth"`,
  }
}
