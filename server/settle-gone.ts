import { isAgentGone } from "./daemon";
import { store } from "./store";
import { TARGET_GONE } from "./target-gone";

/**
 * Settle every waiting message for `agentId` as failed, once the daemon
 * confirms the session is gone (unknown to it, or archived).
 *
 * A call that needs a *loaded* agent (a timeline append, for one) also throws
 * "Unknown agent" for a session that is only unloaded, and a message resumes
 * that one. So a gone-shaped error is a reason to ask, not the answer: this
 * looks the agent up first and returns false while it still exists. A lookup
 * that cannot answer throws, and the caller backs off.
 */
export async function settleGoneTarget(agentId: string): Promise<boolean> {
  if (!(await isAgentGone(agentId))) return false;
  for (const item of await store.list()) {
    if (item.agentId !== agentId || item.state !== "pending") continue;
    const { reason } = await store.updatePending(item.id, {
      state: "failed",
      error: TARGET_GONE,
      settledAt: new Date().toISOString(),
    });
    if (reason === null) console.log(`[defer] ${item.id} failed: target session ${agentId} is gone`);
  }
  return true;
}
