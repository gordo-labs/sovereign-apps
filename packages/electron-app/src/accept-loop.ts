/** Keeps an Iroh endpoint accepting sessions when individual callers fail. */

export type AcceptLoopOptions = {
  isStopped: () => boolean;
  onError?: (error: unknown) => void;
  /** The endpoint itself stopped accepting; only a new endpoint can recover. */
  onTerminated?: (error: Error) => void;
  retryDelayMs?: number;
};

/**
 * One caller's handshake failed (wrong protocol, gave up, aborted). The endpoint
 * is fine. Part of the message comes from the caller, for example "accept
 * session: aborted by peer: connection closed", so check this before looking for
 * words such as "closed".
 */
export function isPeerHandshakeError(error: unknown): boolean {
  return /\baccept session:/i.test(errorMessage(error));
}

export function isEndpointShutdownError(error: unknown): boolean {
  if (isPeerHandshakeError(error)) return false;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return /abort|closed|shutdown/i.test(errorMessage(error));
}

/**
 * The native `incoming()` iterable ends when its `next()` throws, so it is opened
 * again after a recoverable failure. `onSession` must not block: a slow or
 * silent caller would hold up everyone behind it.
 */
export async function runAcceptLoop<T>(
  openIncoming: () => AsyncIterable<T>,
  onSession: (session: T) => void,
  options: AcceptLoopOptions,
): Promise<void> {
  while (!options.isStopped()) {
    try {
      for await (const session of openIncoming()) {
        if (options.isStopped()) return;
        try {
          onSession(session);
        } catch (error) {
          options.onError?.(error);
        }
      }
      if (!options.isStopped())
        options.onTerminated?.(new Error('Iroh endpoint stopped accepting sessions'));
      return;
    } catch (error) {
      if (options.isStopped()) return;
      if (isEndpointShutdownError(error)) {
        options.onTerminated?.(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      options.onError?.(error);
      // A failed caller must not delay the next one.
      if (!isPeerHandshakeError(error))
        await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 250));
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
