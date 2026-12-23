import { createHash } from "node:crypto";
import { contributeAgentTools } from "./server/native-tools";
import { registerSettingsFeed } from "./server/settings-feed/index";
import { displayFeed, displayPreferences } from "./shared/display";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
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
  getProviderByAgentId,
  releasePaseo,
  rememberPaseo,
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
  const usePaseo = (paseo: PluginHandlerContext["paseo"]) => {
    rememberPaseo(paseo);
    return timeline.use(paseo);
  };
  const removeTools = contributeAgentTools(server, async paseo => {
    void labels.refresh();
    await usePaseo(paseo);
  });
  // A message that wasn't sent also shows in Follow-up's Needs you when Follow-up is there; nothing else changes.
  const attention = deferAttention(defaultCaller(withDaemon as never));
  observeWrites(items => attention.observe(items));
  void store.list().then(items => attention.observe(items), () => undefined);
  lifecycle.refreshLabels = () => labels.refreshIfChanged();
  lifecycle.refreshTimeline = () => timeline.refresh();
  const removeStarted = server.on("agent.turn_started", (_, { paseo }) => usePaseo(paseo));
  const removeEnded = server.on("agent.turn_ended", (_, { paseo }) => usePaseo(paseo));
  void labels.refresh();
  const stopDisplayFeed = registerSettingsFeed(server, displayFeed, server.registerSettings(displayPreferences));
  server.handle(listDeferred, async ({ agentId, usageAgentId, waiting, since }, { paseo }) => {
    void usePaseo(paseo);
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
  });

  server.handle(listTimelineDeferred, async ({ agentId }, { paseo }) => {
    void usePaseo(paseo);
    return { items: (await timeline.visibleItems()).filter(item => item.agentId === agentId) };
  });

  server.handle(updateSettings, async (patch, { paseo }) => {
    rememberPaseo(paseo);
    return { settings: await settings.write(patch) };
  });
  server.handle(listSessions, async (_, { paseo }) => {
    rememberPaseo(paseo);
    return { sessions: await fetchSessions() };
  });

  server.handle(createDeferred, async (input, { paseo }) => {
    rememberPaseo(paseo);
    const result = await createDeferredItem(input);
    void labels.refresh();
    await usePaseo(paseo);
    return result;
  });
  server.handle(updateDeferred, async (input, { paseo }) => {
    rememberPaseo(paseo);
    const result = await updateDeferredItem(input);
    void labels.refresh();
    await usePaseo(paseo);
    return result;
  });

  server.handle(cancelDeferred, async ({ id }, { paseo }) => {
    rememberPaseo(paseo);
    const { item: updated } = await store.updatePending(id, {
      state: "cancelled",
      settledAt: new Date().toISOString(),
    });
    void labels.refresh();
    await usePaseo(paseo);
    return { ok: updated !== null };
  });

  server.handle(deleteDeferred, async ({ id }, { paseo }) => {
    rememberPaseo(paseo);
    const ok = await store.removeIdle(id);
    void labels.refresh();
    await usePaseo(paseo);
    return { ok, error: ok ? null : "This message is already being sent and cannot be deleted." };
  });

  server.handle(clearSettled, async ({ agentId }, { paseo }) => {
    rememberPaseo(paseo);
    const removed = await store.removeSettled(agentId);
    void labels.refresh();
    await usePaseo(paseo);
    return { removed };
  });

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
