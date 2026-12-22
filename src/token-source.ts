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
   * The fields of the lifecycle events that tell which way the sign-in goes,
   * such as the profile of `yc`.
   */
  readonly event: { readonly profile?: string }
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
  ) {
    super(message)
    this.name = "TokenSourceError"
  }
}
