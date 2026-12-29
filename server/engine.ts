import { randomUUID } from "node:crypto";
import { deferralOptions } from "./metadata";
import { sendQueued } from "./send-queued";
import { store } from "./store";
import {
  clearCaches,
  fetchSessionResetsAt,
  getProviderByAgentId,
  readAgentStates,
  withAuthenticatedDaemon,
} from "./daemon";
import { lifecycle } from "../shared/lifecycle";
import { TARGET_GONE, isTargetGoneError } from "./target-gone";
import { UNCONFIRMED, isNoAnswer, isOutcomeUnknown } from "./no-answer";
import type { Deferred, Trigger } from "../shared/defer";

const TICK_MS = 15_000;

/** How long an unconfirmed send is asked about before it is reported as unconfirmed. */
const CONFIRM_FOR_MS = 60 * 60_000;

/**
 * Sends whose answer never came (`unconfirmed-is-not-failed`). They stay `sending`, and each tick asks again with the
 * identical request, which Paseo answers as done when the first one arrived. A restart forgets them;
 * `recoverInterrupted` settles those.
 */
const unconfirmed = new Map<string, { claimed: Deferred; options: ReturnType<typeof deferralOptions>; since: number }>();

/**
 * How far two reported window ends may differ and still be the same window.
 *
 * The provider's reset instant is re-derived on every upstream read, so one
 * rollover comes back as "15:49:59.982463", then "15:50:00.077483", then
 * "15:50:00.309167". Compared exactly, every refresh looks like a new window.
 * A real rollover moves the end by hours, so a minute of slack tells the two
 * apart with room to spare.
 */
const SAME_WINDOW_MS = 60_000;

/** Milliseconds for a timestamp we were given, or null if it is unusable. */
function instantOf(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Resolves the absolute due instant for a trigger, when one is knowable up front. */
export async function resolveDueAt(
  trigger: Trigger,
  createdAt: string,
  provider: string | null,
): Promise<{ dueAt: string | null; anchorResetsAt: string | null }> {
  if (trigger.kind === "after") {
    return { dueAt: new Date(Date.parse(createdAt) + trigger.ms).toISOString(), anchorResetsAt: null };
  }
  if (trigger.kind === "at") {
    return { dueAt: new Date(trigger.iso).toISOString(), anchorResetsAt: null };
  }
  if (provider === null) return { dueAt: null, anchorResetsAt: null };
  const anchor = await fetchSessionResetsAt(provider).catch((error: unknown) => {
    console.error("[defer] could not read usage window at create time", String(error));
    return null;
  });
  return { dueAt: anchor, anchorResetsAt: anchor };
}

/** Whose words a message is. Null: from before ids said it, so nobody can tell. */
export type Author = "person" | "agent" | null;
export function authorOf(id: string | undefined): Author {
  return id?.startsWith("by-person:") ? "person" : id?.startsWith("by-agent:") ? "agent" : null;
}

/** `by` goes into the message id, which arrives with the message: Paseo names nobody behind what a plugin sends (`says-who-wrote-it`). */
export function createDeferredRecord(input: {
  by: Author;
  agentId: string;
  text: string;
  trigger: Trigger;
  dueAt: string | null;
  anchorResetsAt: string | null;
}): Deferred {
  return {
    id: input.by === null ? randomUUID() : `by-${input.by}:${randomUUID()}`,
    agentId: input.agentId,
    text: input.text,
    trigger: input.trigger,
    dueAt: input.dueAt,
    anchorResetsAt: input.anchorResetsAt,
    createdAt: new Date().toISOString(),
    state: "pending",
    settledAt: null,
    error: null,
  };
}

function isTimeDue(item: Deferred, now: number): boolean {
  return item.dueAt !== null && Date.parse(item.dueAt) <= now;
}

/**
 * A sessionReset item fires when the window it was queued against has ended:
 * either the clock reached that end, or the provider is already reporting a
 * window that ends materially later, which only happens once ours rolled over.
 * "Materially" is the whole point — a difference of milliseconds is the same
 * window being re-read, and treating that as a rollover sent messages hours
 * early.
 */
export function isResetDue(item: Deferred, currentResetsAt: string | null, now: number): boolean {
  const anchor = instantOf(item.anchorResetsAt);
  if (anchor === null) return false;
  const current = instantOf(currentResetsAt);
  if (current !== null && current - anchor > SAME_WINDOW_MS) return true;
  return anchor <= now;
}

export async function selectDue(pending: Deferred[], now: number): Promise<Deferred[]> {
  const timed = pending.filter((item) => item.trigger.kind !== "sessionReset");
  const resets = pending.filter((item) => item.trigger.kind === "sessionReset");
  const due = timed.filter((item) => isTimeDue(item, now));
  if (resets.length === 0) return due;

  for (const item of resets) {
    // Once the clock passes the window end the item is due whatever a fresh read
    // says, so read nothing more. It may still wait for its agent to go idle,
    // and that wait must not keep polling the provider's usage; delivery itself
    // finds a gone session.
    const passed = instantOf(item.anchorResetsAt);
    if (passed !== null && passed <= now) {
      due.push(item);
      continue;
    }
    let currentResetsAt: string | null;
    try {
      // An item already identifies one session, so use that session's provider
      // rather than requiring the scheduler's global tick to choose one.
      const provider = await getProviderByAgentId(item.agentId);
      if (provider === null) {
        const { reason } = await store.updatePending(item.id, {
          state: "failed",
          error: TARGET_GONE,
          settledAt: new Date().toISOString(),
        });
        if (reason === null) {
          console.log(`[defer] ${item.id} failed: target session ${item.agentId} is gone`);
        }
        continue;
      }
      currentResetsAt = await fetchSessionResetsAt(provider);
    } catch (error) {
      console.error("[defer] could not read usage window; reset trigger waits", String(error));
      continue;
    }
    const current = instantOf(currentResetsAt);
    const anchor = instantOf(item.anchorResetsAt);
    if (anchor === null) {
      if (currentResetsAt === null) continue;
      // Adopt the first window we can read, then wait for it to end.
      await store.update(item.id, { anchorResetsAt: currentResetsAt, dueAt: currentResetsAt });
      continue;
    }
    if (current !== null && anchor - current > SAME_WINDOW_MS) {
      // The end moved earlier. A new window always ends later than the one it
      // replaced, so this is the provider revising the window we are waiting
      // on: follow it rather than fire at a time we now know is wrong.
      await store.update(item.id, { anchorResetsAt: currentResetsAt, dueAt: currentResetsAt });
      continue;
    }
    if (isResetDue(item, currentResetsAt, now)) due.push(item);
  }
  return due;
}

export async function deliver(due: Deferred[]): Promise<void> {
  await withAuthenticatedDaemon(async (client) => {
    const states = await readAgentStates(client, due.map((item) => item.agentId));
    // Sessions an older host sent a plain message to in this pass: a second one would replace the turn the first is
    // starting, and that text would be lost. It waits for a later pass.
    const starting = new Set<string>();
    for (const item of due) {
      const state = states.get(item.agentId);
      const earlier = unconfirmed.get(item.id);
      // "closed" only means the runtime is unloaded (e.g. after a daemon
      // restart); sending a message resumes it. readAgentStates leaves out
      // archived sessions, so only a missing or archived agent is gone.
      if (state === undefined) {
        unconfirmed.delete(item.id);
        await store.update(item.id, {
          state: "failed",
          error: TARGET_GONE,
          settledAt: new Date().toISOString(),
        });
        console.log(`[defer] ${item.id} failed: target session ${item.agentId} is gone`);
        continue;
      }
      // Sending into a live turn would steer it instead of arriving as its own
      // message, so wait for the session to settle.
      // A turn that ended in an error (such as hitting the usage limit) has
      // settled too, and is exactly what a reset-triggered message resumes.
      const settled = state === "idle" || state === "error" || state === "closed";
      // An unconfirmed send is asked about during a turn too: that turn may be its own.
      if (!settled && !(earlier && state === "running")) continue;
      if (starting.has(item.agentId)) continue;

      let claimed = earlier?.claimed;
      if (claimed === undefined) {
        // Mark before sending so a crash cannot silently re-send the same text.
        // The claim also returns the freshest row, so an edit that landed after
        // this tick read the queue still wins.
        const claim = await store.updatePending(item.id, { state: "sending" });
        if (claim.reason !== null || claim.item === null) continue;
        claimed = claim.item;
        // An edit may have postponed this item after due-selection. Return it to
        // the queue instead of delivering against an obsolete due instant.
        if (claimed.dueAt !== item.dueAt || JSON.stringify(claimed.trigger) !== JSON.stringify(item.trigger)) {
          await store.update(item.id, { state: "pending" });
          continue;
        }
      }
      const { agentId, text } = claimed;
      const options = earlier?.options ?? deferralOptions(claimed, new Date().toISOString());
      try {
        await sendQueued((activeTurnBehavior) => {
          if (activeTurnBehavior === undefined) {
            // An older host takes it plain, which would replace the turn that is running: ask once that ends.
            if (!settled) throw new Error("Timed out waiting for the running turn.");
            // Before the send: one that throws may still have arrived.
            starting.add(agentId);
          }
          return client.sendMessage(agentId, text, activeTurnBehavior === undefined ? options : { ...options, activeTurnBehavior });
        });
        unconfirmed.delete(item.id);
        await store.update(item.id, {
          state: "sent",
          settledAt: new Date().toISOString(),
          error: null,
        });
        console.log(`[defer] delivered ${item.id} to ${item.agentId}`);
      } catch (error) {
        const since = earlier?.since ?? Date.now();
        // Sent, but the queue file couldn't be read to record it: settled the same way, by asking again.
        if ((isNoAnswer(error) || isUnreadable(error)) && Date.now() - since < CONFIRM_FOR_MS) {
          unconfirmed.set(item.id, { claimed, options, since });
          // Later messages to this session wait, so they arrive in order.
          starting.add(agentId);
          if (!earlier) console.error(`[defer] no answer for ${item.id}; it may have arrived, asking again`);
          continue;
        }
        unconfirmed.delete(item.id);
        // However the daemon words "no such agent", the message fails with one plain reason.
        await store.update(item.id, {
          state: "failed",
          error: isNoAnswer(error) || isOutcomeUnknown(error) ? UNCONFIRMED : isTargetGoneError(error) ? TARGET_GONE : error instanceof Error ? error.message : String(error),
          settledAt: new Date().toISOString(),
        });
        console.error(`[defer] failed to deliver ${item.id}`, String(error));
      }
    }
  });
}

/** The store refused because `queue.json` can't be read; it has logged that itself. */
const isUnreadable = (error: unknown) => error instanceof Error && error.name === "QueueUnreadableError";

async function flush(): Promise<void> {
  const items = await store.list();
  const pending = items.filter((item) => item.state === "pending");
  // No pending work means no daemon connection at all.
  const asking = items.filter((item) => item.state === "sending" && unconfirmed.has(item.id));
  if (pending.length === 0 && asking.length === 0) return;
  const due = [...asking, ...(await selectDue(pending, Date.now()))];
  if (due.length === 0) return;
  await deliver(due);
}

/**
 * Starts the scheduler as an import side effect and registers its teardown.
 *
 * `contribute()` cannot call this: Paseo strips `*.server` imports from the
 * client bundle while keeping surrounding statements, so a server identifier in
 * that shared body becomes a ReferenceError that aborts every registration.
 * Teardown still has to run from `contribute()`'s cleanup, or the interval keeps
 * the subprocess alive and Paseo's stop step hangs, which wedges reload. The
 * shared `lifecycle` object bridges the two safely.
 */
function startEngine(): void {
  let running = false;
  let stopped = false;
  let recovered = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      // Before the first send, and again until the queue file could be read: later, a `sending` message is this run's own.
      if (!recovered) {
        const count = await store.recoverInterrupted();
        recovered = true;
        if (count > 0) console.error(`[defer] failed ${count} message(s) interrupted by a restart`);
      }
      await flush();
    } catch (error) {
      if (!isUnreadable(error)) console.error("[defer] tick failed", String(error));
    } finally {
      running = false;
      if (!stopped) void lifecycle.refreshLabels?.();
      if (!stopped) void lifecycle.refreshTimeline?.();
    }
  };

  void tick();

  const timer = setInterval(() => void tick(), TICK_MS);

  lifecycle.teardown = () => {
    stopped = true;
    clearInterval(timer);
    clearCaches();
  };
}

startEngine();
