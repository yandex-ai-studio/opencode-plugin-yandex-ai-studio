/**
 * Where the token comes from. The manager of the token (`src/token.ts`)
 * owns the life of the sign-in: the states, the lock, the events and the
 * retries. A source only knows how to ask for a token. The Yandex Cloud CLI
 * is one (`src/token-yc.ts`); the sign-in of the browser is to become
 * another.
 */
/** Never log a raw IAM token; use this instead. */
export function redact(token: string): string {
  return `${token.slice(0, 6)}…(${token.length})`
}

export interface TokenSource {
  /**
   * Asks for a token and resolves with it. When there is none, rejects with
   * a `TokenSourceError`.
   */
  acquire(handlers: TokenSourceHandlers): Promise<string>
  /**
   * The fields of the lifecycle events that tell which way the sign-in goes:
   * the profile of `yc`, or the way itself (`method`) when it is not `yc`.
   */
  readonly event: { readonly profile?: string; readonly method?: "yc" | "oauth" }
  /**
   * What the source knows about its own way of signing in, for the window of
   * `/yc-debug`: of the OAuth sign-in, the refresh token, when it was last
   * used, and its key. Nothing to show for `yc`.
   */
  details?(): Promise<TokenSourceDetails>
  /**
   * The user signs out. The manager has forgotten the token it knew and
   * passes it; the source revokes what the server would keep without it and
   * forgets what it kept itself. A source that keeps nothing (`yc`: its
   * sign-in belongs to `yc`) has no sign-out.
   */
  signOut?(accessToken: string | undefined): Promise<SignOutResult>
}

/**
 * What a sign-out came to. What the source kept is forgotten whatever the
 * server answered: a token the server did not revoke ends by itself.
 */
export interface SignOutResult {
  /** `revoked`: the server took the request; `none`: there was nothing to revoke; `not revoked`: the server refused or could not be reached. */
  readonly refresh: "revoked" | "none" | "not revoked"
  /** The access token, named the same way. */
  readonly access: "revoked" | "none" | "not revoked"
  /** Why a token was not revoked; never a token itself. */
  readonly problems: string[]
}

/** What a source tells about itself; every field is optional, as only some sources have it. */
export interface TokenSourceDetails {
  /** `present`: a refresh token is saved; `none`: the account gets none, so the sign-in is repeated when the token ends; `rejected`: the server refused it for good. */
  readonly refresh?: "present" | "none" | "rejected"
  /** When the token was last refreshed with the refresh token. */
  readonly refreshedAt?: number
  /** The key the requests of the sign-in are signed with. */
  readonly key?: "present" | "not created yet" | "unreadable"
}

export interface TokenSourceHandlers {
  /**
   * The source calls it as soon as the browser opens for the sign-in. The
   * function it is given stops the attempt: that is what the user's cancel
   * does.
   */
  browserOpen(stop: () => void): void
}

/**
 * A failed attempt of the source: whether its browser was open, and what
 * happened without the advice to the user.
 */
export class TokenSourceError extends Error {
  constructor(
    message: string,
    /** True when the browser was open before the attempt failed. */
    readonly interactive: boolean,
    /** What happened, without the advice to the user. */
    readonly detail: string = message,
    /** True when the attempt ended because a time limit was over. */
    readonly timedOut: boolean = false,
    /** True when the user stopped the sign-in: the window of the sign-in was closed, or the browser said the sign-in was cancelled. */
    readonly cancelled: boolean = false,
    /**
     * True when the request that failed is to be asked again (only for the
     * account of a token, `TokenManagerHost.account`): the failure may pass,
     * like an answer 5xx or a network that is down.
     */
    readonly again: boolean = false,
  ) {
    super(message)
    this.name = "TokenSourceError"
  }
}
