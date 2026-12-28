/**
 * A call whose answer never came: its client closed, the connection dropped, or the wait timed out. It says nothing about
 * whether the daemon did the work, so a send that ends this way may have arrived. An error the daemon answered with is
 * a different thing: that send was refused.
 *
 * The message id makes asking again safe: Paseo keeps a receipt per id, and answers the identical request as done
 * without delivering it twice. Changing anything in the request (its `sentAt` too) makes Paseo refuse it instead.
 */
const NO_ANSWER = /^(Caller-scoped context\.paseo|Daemon client\b|Transport\b|Connection lost|Timeout waiting|Timed out waiting|No response to )/i;

export function isNoAnswer(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return error.name === "DaemonConnectionError" || code === "DAEMON_CONNECTION_LOST" || code === "DAEMON_REQUEST_TIMEOUT" || NO_ANSWER.test(error.message);
}

/** Paseo itself can't tell whether the provider got this message id (hosts that deliver without the queue). */
export function isOutcomeUnknown(error: unknown): boolean {
  return error instanceof Error && error.message.includes("agent_request_outcome_unknown");
}

export const UNCONFIRMED = "Paseo didn't confirm this message. It may have arrived: check the session before sending it again.";
