import * as clientApi from "@getpaseo/plugin/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import * as uiApi from "@getpaseo/plugin/client/ui";
import { useMemo, type ComponentType } from "react";
import type { Deferred } from "../shared/defer";
import { deferredTitle, pillLabel } from "../shared/format";
import { useNow } from "./kit";
import { useLiveQueue, type LiveQueue } from "./live";
import { supportsPillItem } from "./pill-item";
import { createKeeper, createRowViews } from "./row-store";

/**
 * Paseo 0.17.1's workspace-row badge: on each sidebar workspace row, the
 * messages waiting for that workspace's sessions ("2 · 4:42 PM", "in 12m"),
 * in the same words as the composer pill. Nothing when none wait.
 *
 * It reads the live queue the pill's poll already publishes, so it adds no
 * poll. Where each message's session lives comes from the host's client state
 * (`useAgents`, once for all rows) on a host with pill items, where the pill
 * follows no agent stream; on an older host, from the stream the pill already
 * follows. Neither sends a request, and a row draws again only when its own
 * messages changed (`row-costs-nothing`, `client/row-store.tsx`).
 * Hiding it is the host's own Show menu toggle (the contribution's `title`).
 */

interface RowBadgeProps {
  icon?: string;
  label?: string;
  tone?: "muted" | "success" | "warning" | "danger" | "info";
  accessibilityLabel?: string;
}
interface RowBadgeItemProps {
  workspaceId: string;
}
type RowBadgeHost = {
  addWorkspaceRowBadgeItem(contribution: {
    id: string;
    title: string;
    icon: string;
    Component: ComponentType<RowBadgeItemProps>;
  }): () => void;
};

/** The id and Show-menu title the host lists the badge under. */
export const ROW_BADGE_ID = "deferred";
export const ROW_BADGE_TITLE = "Deferred messages";

/** Whether this host draws workspace-row badges (Paseo 0.17.1 and later). */
export function supportsRowBadge(client: PluginClientContext): boolean {
  return (
    typeof (client as unknown as Partial<RowBadgeHost>).addWorkspaceRowBadgeItem === "function" &&
    typeof (uiApi as unknown as { WorkspaceRowBadge?: unknown }).WorkspaceRowBadge !== "undefined"
  );
}

/** Registers the badge on a host that has one; on older hosts does nothing. */
export function contributeRowBadge(client: PluginClientContext, live: LiveQueue): () => void {
  if (!supportsRowBadge(client)) return () => undefined;
  const Badge = (uiApi as unknown as { WorkspaceRowBadge: ComponentType<RowBadgeProps> }).WorkspaceRowBadge;

  /** Only mounted while something waits, so an idle row runs no clock. */
  function Waiting({ items }: { items: readonly Deferred[] }) {
    const now = useNow(30_000);
    return <Badge icon="Clock" label={pillLabel(items, now)} tone="muted" accessibilityLabel={deferredTitle(items, now)} />;
  }

  const hostState = supportsPillItem(client);
  /** On a host with client state: the workspace of each session something waits for. */
  let placed: ReadonlyMap<string, string> = new Map();
  const views = createRowViews<readonly Deferred[]>((workspaceId) => {
    const items = hostState ? live.waiting().filter((item) => placed.get(item.agentId) === workspaceId) : live.forWorkspace(workspaceId);
    return items.length === 0 ? null : items;
  }, (a, b) => JSON.stringify(a) === JSON.stringify(b));

  function DeferredRowBadge({ workspaceId }: RowBadgeItemProps) {
    const items = views.useView(workspaceId);
    return items === null ? null : <Waiting items={items} />;
  }

  type AgentGroups = readonly { key: string; items: readonly { id: string }[] }[];
  type UseAgents = (query: { where(agent: { id: string }): boolean; groupBy(agent: { workspaceId: string }): string }) => AgentGroups;
  const useAgents = (clientApi as unknown as { useAgents?: UseAgents }).useAgents as UseAgents;

  const keeper = createKeeper<ReadonlyMap<string, string>>({
    useReading() {
      useLiveQueue(live);
      const waitingFor = new Set(live.waiting().map((item) => item.agentId));
      const groups = useAgents({ where: (agent) => waitingFor.has(agent.id), groupBy: (agent) => agent.workspaceId });
      return useMemo(() => new Map(groups.flatMap(({ key, items }) => items.map((ref) => [ref.id, key] as const))), [groups]);
    },
    // Only while something waits anywhere, so an idle sidebar reads no agents.
    needed: () => live.waiting().length > 0,
    publish(reading) {
      placed = reading;
      views.update();
    },
  });

  function ClientStateRowBadge({ workspaceId }: RowBadgeItemProps) {
    return (
      <>
        <keeper.Slot />
        <DeferredRowBadge workspaceId={workspaceId} />
      </>
    );
  }

  const unsubscribe = live.subscribe(() => {
    keeper.update();
    views.update();
  });
  const remove = (client as unknown as RowBadgeHost).addWorkspaceRowBadgeItem({
    id: ROW_BADGE_ID,
    title: ROW_BADGE_TITLE,
    icon: "Clock",
    Component: hostState ? ClientStateRowBadge : DeferredRowBadge,
  });
  return () => {
    unsubscribe();
    if (typeof remove === "function") remove();
  };
}
