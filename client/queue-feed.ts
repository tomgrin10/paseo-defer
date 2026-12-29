import type { PluginClientContext } from "@getpaseo/plugin/client";
import { listDeferred } from "../shared/defer";
import { queueFeed, type QueueDocument } from "../shared/feed";
import type { LiveQueue } from "./live";
import { watchSettings } from "./settings-feed/index";

/** Coalesces a burst of changes made in this window into one read. */
const DEBOUNCE_MS = 250;

type Subscribe = (contract: unknown, input: object, event: (document: QueueDocument) => void, options: { onClosed(): void }) => unknown;

/**
 * The window's one connection to the queue (`one-feed-per-window`): a pushed document, or one read a minute while the
 * host has no feed or it is down. Publishes into `live`, which every chat, the pill and the sidebar read.
 */
export function followQueue(client: PluginClientContext, live: LiveQueue): { refresh(): void; stop(): void } {
  const host = client as unknown as { subscribe?: Subscribe };
  let fed = false;
  let stopped = false;
  /** Counts pushed documents and reads, so a slower, older read never replaces a newer answer. */
  let turn = 0;
  let failures = 0;
  let debounce: ReturnType<typeof setTimeout> | null = null;

  async function read(): Promise<QueueDocument> {
    const mine = ++turn;
    const display = live.displayRevision();
    let document: QueueDocument;
    try {
      document = await client.rpc(listDeferred, { feed: true });
    } catch (error) {
      // One failed read is a reconnect; a second says so where the messages are.
      if (!stopped && mine === turn && ++failures > 1) live.fail();
      throw error;
    }
    if (stopped || mine !== turn) throw new Error("A newer answer is already shown.");
    failures = 0;
    // A setting changed here meanwhile is newer than the one this read brings.
    return display === live.displayRevision() ? document : { ...document, display: undefined };
  }

  const feed = watchSettings<QueueDocument>({
    client: typeof host.subscribe !== "function" ? {} : {
      subscribe: ((contract, input, event, { onClosed }) => host.subscribe!(contract, input, (document) => {
        fed = true; turn += 1; failures = 0;
        event(document);
      }, { onClosed() { fed = false; onClosed(); } })) satisfies Subscribe,
    },
    contract: queueFeed,
    read,
    apply: (document) => live.publish(document),
  });

  return {
    /** After a change made here, or a press on Retry. A live feed pushes changes by itself. */
    refresh() {
      if (stopped || (fed && !live.failing()) || debounce !== null) return;
      debounce = setTimeout(() => {
        debounce = null;
        if (!stopped) void read().then((document) => live.publish(document), () => undefined);
      }, DEBOUNCE_MS);
    },
    stop() {
      stopped = true;
      if (debounce !== null) clearTimeout(debounce);
      feed.stop();
    },
  };
}
