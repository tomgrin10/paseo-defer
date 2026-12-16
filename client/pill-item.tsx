import * as clientApi from "@getpaseo/plugin/client";
import type { PluginButtonIconProps, PluginHostProps } from "@getpaseo/plugin/client";
import * as uiApi from "@getpaseo/plugin/client/ui";
import { useEffect, useSyncExternalStore, type ComponentType } from "react";
import type { Deferred, PillMode } from "../shared/defer";
import { readAgentTag } from "./composer-item";

/**
 * Paseo 0.20's declarative composer pill (`addComposerPillItem`): the host
 * mounts one item per *visible* agent tab and tells it which agent it is on.
 *
 * Before it, Defer had to register a pill per live session itself, and so had
 * to follow every session from the moment the app opened: an owned
 * `agents.list({ subscribe: {} })` observation, the whole agent directory on
 * the socket and the daemon's main thread in the first seconds of every open.
 * With pill items that work is gone: the item reads its own agent from the
 * host's replica-backed client state (`useAgent`), and the sidebar badge
 * places waiting messages with `useAgents`. The bundle sends no listing.
 *
 * The item also tags its session for the 0.16 composer control (`AGENT_TAG`),
 * which used to be done from the agent stream: a pill item is mounted for every
 * visible agent tab on wide and compact layouts alike, so every composer the
 * control can sit in is tagged before it needs it.
 */

interface ComposerPillProps {
  icon: ComponentType<{ size?: number; color?: string }> | string;
  label: string;
  title?: string;
  onPress(): void | Promise<void>;
}

/** What a pill item's popover receives from the host. */
export interface PillItemPopoverProps extends PluginHostProps {
  workspaceId: string;
  agentId: string;
  close(): void;
}

interface PillItemProps extends PluginHostProps {
  workspaceId: string;
  agentId: string;
  openPopover(Content: ComponentType<PillItemPopoverProps>): void;
}

type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed";
type UseAgent = <Selection>(
  agentId: string,
  selector: (agent: { status: AgentStatus; metadata?: Readonly<Record<string, unknown>> | null }) => Selection,
) => Selection | null;

/** 0.20-only exports, read off the modules so the 0.14 typings still compile. */
const hostClient = clientApi as unknown as { useAgent?: UseAgent; useAgents?: unknown };
const hostUi = uiApi as unknown as { ComposerPill?: ComponentType<ComposerPillProps> };

/**
 * Whether this host mounts declarative pill items and lets a plugin read its
 * agents from client state. Only then is the agent stream dropped: an older
 * host keeps the per-session registrations and the observation they need.
 */
export function supportsPillItem(client: unknown): boolean {
  return (
    typeof (client as { addComposerPillItem?: unknown }).addComposerPillItem === "function" &&
    typeof hostUi.ComposerPill === "function" &&
    typeof hostClient.useAgent === "function" &&
    typeof hostClient.useAgents === "function"
  );
}

export interface PillItemDeps {
  subscribe(listener: () => void): () => void;
  items(agentId: string): readonly Deferred[];
  /** The saved pill mode, or null until the queue has been read once. */
  pillMode(): PillMode | null;
  /** Whether the 0.16 composer control, not the pill, is Defer's control right now. */
  subscribeItemMode(listener: () => void): () => void;
  itemMode(): boolean;
  /** Whether sessions need `AGENT_TAG` for the composer control. */
  tags: boolean;
  /** Writes `AGENT_TAG` onto one session, at most once per client. */
  tag(agentId: string): void;
  label(agentId: string): string;
  title(agentId: string): string;
  /** The pill's live icon (clock, then the draining timer) for one session. */
  Icon: ComponentType<PluginButtonIconProps>;
  Popover: ComponentType<PillItemPopoverProps>;
}

export function createDeferPillItem(deps: PillItemDeps): ComponentType<PillItemProps> {
  const ComposerPill = hostUi.ComposerPill as ComponentType<ComposerPillProps>;
  const useAgent = hostClient.useAgent as UseAgent;

  /**
   * The host parses a component icon by identity, so each session gets one
   * stable icon component rather than a fresh closure every render.
   */
  const icons = new Map<string, ComponentType<{ size?: number; color?: string }>>();
  function iconFor(agentId: string): ComponentType<{ size?: number; color?: string }> {
    let icon = icons.get(agentId);
    if (icon === undefined) {
      const Icon = deps.Icon;
      icon = function DeferPillItemIcon(props: { size?: number; color?: string }) {
        return <Icon {...(props as PluginButtonIconProps)} context="agent" agentId={agentId} />;
      };
      icons.set(agentId, icon);
    }
    return icon;
  }

  return function DeferPillItem({ agentId, openPopover }: PillItemProps) {
    const status = useAgent(agentId, (agent) => agent.status);
    const tag = useAgent(agentId, (agent) => readAgentTag(agent.metadata));
    const items = useSyncExternalStore(deps.subscribe, () => deps.items(agentId), () => deps.items(agentId));
    const mode = useSyncExternalStore(deps.subscribe, deps.pillMode, deps.pillMode);
    const itemMode = useSyncExternalStore(deps.subscribeItemMode, deps.itemMode, deps.itemMode);

    // Only a known, live session is tagged, and only when it lacks its own id.
    const needsTag = deps.tags && status !== null && status !== "closed" && tag !== agentId;
    useEffect(() => {
      if (needsTag) deps.tag(agentId);
    }, [needsTag, agentId]);

    // A closed session has no composer to put a pill on.
    if (status === "closed") return null;
    // Before the saved mode is read, nothing: a waiting-only user never sees a flash.
    if (mode === null || itemMode) return null;
    if (mode === "waiting" && items.length === 0) return null;
    return (
      <ComposerPill
        icon={iconFor(agentId)}
        label={deps.label(agentId)}
        title={deps.title(agentId)}
        onPress={() => openPopover(deps.Popover)}
      />
    );
  };
}
