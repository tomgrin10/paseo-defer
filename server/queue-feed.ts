import { queueFeed, type QueueDocument } from "../shared/feed";

type Context = { push?: (document: QueueDocument) => Promise<void>; signal: AbortSignal };

/**
 * Serves the one feed each app window opens (`one-feed-per-window`). `refresh()` pushes the current document to every
 * window when it changed, and reads nothing while no window is open.
 */
export function serveQueueFeed(server: unknown, read: () => Promise<QueueDocument>): { refresh(): Promise<void>; stop(): void } {
  const host = server as { handle(contract: unknown, handler: (input: unknown, context: Context) => Promise<void>): void };
  const windows = new Set<{ send(key: string, document: QueueDocument): void; close(): void }>();
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;

  const refresh = (): Promise<void> => {
    if (stopped || windows.size === 0) return Promise.resolve();
    again = true;
    return (running ??= (async () => {
      while (again && !stopped) {
        again = false;
        const document = await read();
        const key = JSON.stringify(document);
        for (const window of [...windows]) window.send(key, document);
      }
    })().catch(() => { /* the next change or engine tick reads again */ }).finally(() => {
      running = null;
      if (again) void refresh();
    }));
  };

  try {
    host.handle(queueFeed, (_input, { push, signal }) => {
      if (typeof push !== "function") throw new Error("The Defer feed needs plugin subscriptions.");
      // Settling this promise closes the subscription, so a window whose push failed opens a new one.
      return new Promise<void>((resolve) => {
        let sent: string | null = null;
        let next: { key: string; document: QueueDocument } | null = null;
        let sending = false;
        const window = {
          /** One push at a time, always the newest document: a slow window never builds up a backlog. */
          send(key: string, document: QueueDocument) {
            next = { key, document };
            if (!sending) void drain();
          },
          close() {
            windows.delete(window);
            signal.removeEventListener("abort", window.close);
            resolve();
          },
        };
        async function drain() {
          sending = true;
          try {
            while (next !== null && windows.has(window)) {
              const { key, document } = next;
              next = null;
              if (key === sent) continue;
              await push!(document);
              sent = key;
            }
          } catch { window.close(); }
          finally { sending = false; }
        }
        if (stopped || signal.aborted) return resolve();
        windows.add(window);
        signal.addEventListener("abort", window.close, { once: true });
        void refresh();
      });
    });
  } catch { /* A Paseo without subscriptions: windows read `defer.list` once a minute instead. */ }

  return {
    refresh,
    stop() {
      stopped = true;
      for (const window of [...windows]) window.close();
    },
  };
}
