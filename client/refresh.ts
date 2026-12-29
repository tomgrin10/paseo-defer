/**
 * In-app notifier tying the Defer views to the composer pill.
 *
 * The window's feed (`queue-feed.ts`) pushes every change by itself. Where a
 * host has no feed, or it is down, the queue is read once a minute, which would
 * leave a stale count on screen after the user queues or cancels something. The
 * views live in one client bundle, so a plain module-scope fan-out closes that
 * gap: the feed's reader hears it and reads at once.
 */
import { clientBridge } from "../shared/bridge";

type Listener = () => void;

const listeners = new Set<Listener>();

/** Returns an unsubscribe function; safe to call more than once. */
export function onDeferChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyDeferChanged(): void {
  // Copied first: a listener may unsubscribe itself while being called.
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // One broken view must not stop the others from refreshing.
    }
  }
}

// Exposed through the shared bridge to client views and the v0.8 entrypoint.
clientBridge.changed = notifyDeferChanged;
