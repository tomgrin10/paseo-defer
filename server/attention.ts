import { AttentionReporter } from "./call-plugin/attention";
import { pluginCaller, PluginUnreachableError, type CallPlugin } from "./call-plugin/index";
import type { Deferred } from "../shared/defer";

/**
 * A deferred message that wasn't sent goes to Follow-up's Needs you when Follow-up is there
 * (`attention-works-without-follow-up`). Defer's own surfaces (the Not sent card, the list) never change, with or without
 * Follow-up: this only adds the row. The row's button dismisses the message (`defer.delete`), as the card's Dismiss does.
 *
 * Only the agent id goes with it: Follow-up places it under the workspace it knows holds that agent. Reading the agent to
 * find its workspace could wake a dormant one, so Defer never does. No polling: the set goes when the queue file changes,
 * and is resent every half hour (TTL 1 h) only while a failed message waits. Nothing is sent until the first one appears.
 */
export const ATTENTION_TTL_MS = 60 * 60_000;

export function deferAttentionItems(items: readonly Deferred[]) {
  return items.filter(item => item.state === "failed").map(item => ({
    key: `msg:${item.id}`,
    agentId: item.agentId,
    title: "Deferred message not sent",
    ...(item.error ? { detail: item.error.slice(0, 240) } : {}),
    severity: "warning" as const,
    action: { label: "Dismiss", plugin: "paseo-defer", rpc: "defer.delete", input: { id: item.id } },
  }));
}

type Invoke = (plugin: string, method: string, input: unknown) => Promise<unknown>;
/** One cross-plugin call on a short-lived connection; a failed connect is "couldn't ask" (unknown), never "absent". */
export function invokeOn(withDaemon: <T>(work: (client: { invokePluginRpc?: Invoke }) => Promise<T>) => Promise<T>): Invoke {
  return async (plugin, method, input) => {
    let reached = false;
    try {
      return await withDaemon(async client => {
        reached = true;
        if (!client.invokePluginRpc) throw new PluginUnreachableError("Plugin calls are unavailable on this host.");
        return client.invokePluginRpc(plugin, method, input);
      });
    } catch (error) {
      if (!reached) throw new PluginUnreachableError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };
}

export function deferAttention(call: CallPlugin) {
  const reporter = new AttentionReporter({ source: "paseo-defer", call, ttlMs: ATTENTION_TTL_MS });
  let used = false;
  return {
    reporter,
    observe(items: readonly Deferred[]) {
      const next = deferAttentionItems(items);
      if (next.length === 0 && !used) return;
      used = true;
      void reporter.update(next);
    },
    stop() { reporter.stop(); },
  };
}

export const defaultCaller = (withDaemon: Parameters<typeof invokeOn>[0]): CallPlugin => pluginCaller(invokeOn(withDaemon));
