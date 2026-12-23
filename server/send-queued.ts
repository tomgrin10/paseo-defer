/**
 * Delivers a message so it can't replace a turn (`deferred-never-replaces`). Without a behaviour Paseo sends a
 * plugin's message as `interrupt`: it replaces a turn that is running, and one still starting loses its prompt for
 * good. `queue` starts at once on an idle session, else waits for the turn to end, in order.
 *
 * A sender that is not an agent may queue from Paseo 0.18.2. An older host refuses before it delivers anything, so
 * sending the same text again without it can't deliver it twice.
 */
const REFUSED = /activeTurnBehavior|queue a message behind a running turn/;

export function refusesQueue(error: unknown): boolean {
  return REFUSED.test(error instanceof Error ? error.message : String(error));
}

/** True when it was queued; false when an older host got it as a plain message, which replaces any turn it meets. */
export async function sendQueued(send: (behavior?: "queue") => Promise<unknown>): Promise<boolean> {
  try {
    await send("queue");
    return true;
  } catch (error) {
    if (!refusesQueue(error)) throw error;
  }
  await send();
  return false;
}
