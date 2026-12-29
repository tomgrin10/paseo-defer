import { createHash } from "node:crypto";
import { contributeAgentTools } from "./server/native-tools";
import { serveQueueFeed } from "./server/queue-feed";
import { displayPreferences } from "./shared/display";
import { isWaiting, previewText, type QueueDocument } from "./shared/feed";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelDeferred,
  clearSettled,
  deleteDeferred,
  createDeferred,
  listDeferred,
  listedItems,
  listTimelineDeferred,
  listSessions,
  updateDeferred,
  updateSettings,
  type Deferred,
} from "./shared/defer";
import {
  fetchSessionWindow,
  fetchPickerSessions,
  canWriteRows,
  getProviderByAgentId,
  hasRememberedPaseo,
  releasePaseo,
  rememberPaseo,
  rowApi,
  withCallPaseo,
  withDaemon,
  withLabelDaemon,
} from "./server/daemon";
import { createDeferredItem, updateDeferredItem } from "./server/queue";
import { settings } from "./server/settings";
import { dataDir, observeWrites, store } from "./server/store";
import { defaultCaller, deferAttention } from "./server/attention";
import { WorkspaceLabels } from "./server/labels";
import { DeferredTimeline } from "./server/timeline";
import { settleGoneTarget } from "./server/settle-gone";
import { lifecycle } from "./shared/lifecycle";

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
/** Names a whole queue, so a Defer view knows whether the list it shows is the one the feed talks about. */
const revisionOf = (items: readonly Deferred[]) => hash(JSON.stringify(items));

export default function contribute(server: PluginServerContext) {
  const labels = new WorkspaceLabels(dataDir(), () => store.list(), withLabelDaemon);
  const timeline = new DeferredTimeline(dataDir(), () => store.list(), settleGoneTarget);
  type Paseo = Parameters<typeof rememberPaseo>[0];
  const showRows = () => (canWriteRows() ? timeline.use(rowApi as never) : Promise.resolve());
  // Only for a client that lasts as long as the plugin: `server.paseo`, a hook's or an agent tool's.
  const usePaseo = (paseo: Paseo) => {
    rememberPaseo(paseo);
    return showRows();
  };
  // An RPC's client is closed when its handler returns (Paseo 0.23), so it is lent for the call and never kept.
  const inCall = <I, O>(handler: (input: I) => Promise<O>) => (input: I, { paseo }: { paseo: Paseo }): Promise<O> =>
    withCallPaseo(paseo, async () => {
      const output = await handler(input);
      // Without a lasting client the rows can only be written while this call is open.
      if (!hasRememberedPaseo()) await showRows();
      return output;
    });
  const lasting = (server as { paseo?: Paseo }).paseo;
  if (lasting) void usePaseo(lasting);
  const removeTools = contributeAgentTools(server, async paseo => {
    void labels.refresh();
    await usePaseo(paseo);
  });
  // A message that wasn't sent also shows in Follow-up's Needs you when Follow-up is there; nothing else changes.
  const attention = deferAttention(defaultCaller(withDaemon as never));
  const display = server.registerSettings(displayPreferences) as unknown as { read(): Promise<QueueDocument["display"]>; subscribe?(listener: () => void): () => void };
  /** What every app window shows outside a Defer view (`one-feed-per-window`). */
  async function queueDocument(): Promise<QueueDocument> {
    let problem: QueueDocument["problem"];
    const items = await timeline.visibleItems().catch(async () => {
      problem = "failed";
      return (await store.list()).filter(isWaiting);
    }).catch(() => { problem = "queue"; return []; });
    return {
      items: items.map(item => ({ ...item, text: previewText(item.text) })),
      settings: await settings.read(),
      revision: await store.list().then(revisionOf, () => undefined),
      ...(problem === undefined ? {} : { problem }),
      display: await display.read().catch(() => undefined),
    };
  }
  const feed = serveQueueFeed(server, queueDocument);
  const stopDisplay = display.subscribe?.(() => void feed.refresh());
  observeWrites(items => {
    attention.observe(items);
    void feed.refresh();
  });
  void store.list().then(items => attention.observe(items), () => undefined);
  lifecycle.refreshLabels = () => labels.refreshIfChanged();
  lifecycle.refreshTimeline = () => {
    // Each engine tick: brings back a queue file that reads again. Pushes nothing when nothing changed.
    void feed.refresh();
    return showRows();
  };
  const removeStarted = server.on("agent.turn_started", (_, { paseo }) => usePaseo(paseo));
  const removeEnded = server.on("agent.turn_ended", (_, { paseo }) => usePaseo(paseo));
  void labels.refresh();
  server.handle(listDeferred, inCall(async ({ agentId, usageAgentId, waiting, feed: whole, since }) => {
    void showRows();
    if (whole === true) return { ...(await queueDocument()), sessionResetsAt: null, usageError: null };
    const all = await store.list();
    const revision = revisionOf(all);
    const items = agentId === undefined ? all : all.filter((item) => item.agentId === agentId);
    let sessionResetsAt: string | null = null;
    let sessionUsedPct: number | null = null;
    let usageError: string | null = null;
    try {
      const providerAgentId = usageAgentId ?? agentId;
      const provider = await getProviderByAgentId(providerAgentId);
      if (provider !== null) ({ resetsAt: sessionResetsAt, usedPct: sessionUsedPct } = await fetchSessionWindow(provider));
    } catch (error) {
      usageError = error instanceof Error ? error.message : String(error);
    }
    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { ...listedItems(items, { waiting, since }, hash), sessionResetsAt, sessionUsedPct, usageError, settings: await settings.read(), revision };
  }));

  server.handle(listTimelineDeferred, inCall(async ({ agentId }) => {
    void showRows();
    return { items: (await timeline.visibleItems()).filter(item => item.agentId === agentId) };
  }));

  server.handle(updateSettings, inCall(async (patch) => {
    const saved = await settings.write(patch);
    void feed.refresh();
    return { settings: saved };
  }));
  server.handle(listSessions, inCall(async (_) => {
    return { sessions: await fetchPickerSessions() };
  }));

  server.handle(createDeferred, inCall(async (input) => {
    const result = await createDeferredItem({ ...input, by: "person" });
    void labels.refresh();
    await showRows();
    return result;
  }));
  server.handle(updateDeferred, inCall(async (input) => {
    const result = await updateDeferredItem(input);
    void labels.refresh();
    await showRows();
    return result;
  }));

  server.handle(cancelDeferred, inCall(async ({ id }) => {
    const { item: updated } = await store.updatePending(id, {
      state: "cancelled",
      settledAt: new Date().toISOString(),
    });
    void labels.refresh();
    await showRows();
    return { ok: updated !== null };
  }));

  server.handle(deleteDeferred, inCall(async ({ id }) => {
    const ok = await store.removeIdle(id);
    void labels.refresh();
    await showRows();
    return { ok, error: ok ? null : "This message is already being sent and cannot be deleted." };
  }));

  server.handle(clearSettled, inCall(async ({ agentId }) => {
    const removed = await store.removeSettled(agentId);
    void labels.refresh();
    await showRows();
    return { removed };
  }));

  return async () => {
    observeWrites(null);
    attention.stop();
    stopDisplay?.();
    feed.stop();
    const teardown = lifecycle.teardown;
    lifecycle.teardown = null;
    lifecycle.refreshLabels = null;
    lifecycle.refreshTimeline = null;
    releasePaseo();
    removeTools();
    removeStarted();
    removeEnded();
    await teardown?.();
    await labels.stop();
    await timeline.stop();
  };
}
