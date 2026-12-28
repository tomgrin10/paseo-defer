import { createHash } from "node:crypto";
import { contributeAgentTools } from "./server/native-tools";
import { registerSettingsFeed } from "./server/settings-feed/index";
import { displayFeed, displayPreferences } from "./shared/display";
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
} from "./shared/defer";
import {
  fetchSessionWindow,
  fetchSessions,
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
  observeWrites(items => attention.observe(items));
  void store.list().then(items => attention.observe(items), () => undefined);
  lifecycle.refreshLabels = () => labels.refreshIfChanged();
  lifecycle.refreshTimeline = showRows;
  const removeStarted = server.on("agent.turn_started", (_, { paseo }) => usePaseo(paseo));
  const removeEnded = server.on("agent.turn_ended", (_, { paseo }) => usePaseo(paseo));
  void labels.refresh();
  const stopDisplayFeed = registerSettingsFeed(server, displayFeed, server.registerSettings(displayPreferences));
  server.handle(listDeferred, inCall(async ({ agentId, usageAgentId, waiting, since }) => {
    void showRows();
    const all = await store.list();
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
    return { ...listedItems(items, { waiting, since }, (text) => createHash("sha256").update(text).digest("hex").slice(0, 16)), sessionResetsAt, sessionUsedPct, usageError, settings: await settings.read() };
  }));

  server.handle(listTimelineDeferred, inCall(async ({ agentId }) => {
    void showRows();
    return { items: (await timeline.visibleItems()).filter(item => item.agentId === agentId) };
  }));

  server.handle(updateSettings, inCall(async (patch) => {
    return { settings: await settings.write(patch) };
  }));
  server.handle(listSessions, inCall(async (_) => {
    return { sessions: await fetchSessions() };
  }));

  server.handle(createDeferred, inCall(async (input) => {
    const result = await createDeferredItem(input);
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
    stopDisplayFeed();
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
