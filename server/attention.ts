import { AttentionReporter } from "./call-plugin/attention";
import { pluginCaller, PluginUnreachableError, type CallPlugin } from "./call-plugin/index";
import type { Deferred } from "../shared/defer";
import { formatClock } from "../shared/format";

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

/** How many characters of a message the row quotes: enough to tell two apart, short enough to stay one line. */
export const PREVIEW_CHARS = 40;

/** A message's first words, whitespace folded, cut at a word under PREVIEW_CHARS: "Rerun the flaky checkout tests and post…". */
export function messagePreview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= PREVIEW_CHARS) return flat;
  const cut = flat.slice(0, PREVIEW_CHARS + 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > PREVIEW_CHARS / 2 ? cut.slice(0, space) : flat.slice(0, PREVIEW_CHARS)).replace(/[\s,.;:]+$/, "")}…`;
}

/** When it was due: the clock on the same day, else the day too ("Dec 30, 09:00"). */
export function formatDueClock(iso: string, now: number = Date.now(), hour12?: boolean): string {
  const at = new Date(iso);
  const clock = formatClock(iso, hour12);
  if (at.toDateString() === new Date(now).toDateString()) return clock;
  let day: string;
  try { day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(at); } catch { day = iso.slice(0, 10); }
  return `${day}, ${clock}`;
}

/**
 * One row per failed message. Its detail says which message (its first words, quoted) and when it was due, then why it
 * failed, so two rows about the same gone session can be told apart (2026-12-06: two identical "The target session is
 * gone." rows). Shown only in Needs you; never logged.
 */
export function deferAttentionItems(items: readonly Deferred[], o: { now?: number; hour12?: boolean } = {}) {
  return items.filter(item => item.state === "failed").map(item => {
    const parts = [`“${messagePreview(item.text)}”`, ...(item.dueAt ? [`due ${formatDueClock(item.dueAt, o.now, o.hour12)}`] : []), ...(item.error ? [item.error] : [])];
    const detail = parts.join(" · ").slice(0, 240);
    return {
      key: `msg:${item.id}`,
      agentId: item.agentId,
      title: "Deferred message not sent",
      detail,
      severity: "warning" as const,
      action: { label: "Dismiss", plugin: "paseo-defer", rpc: "defer.delete", input: { id: item.id } },
    };
  });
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
