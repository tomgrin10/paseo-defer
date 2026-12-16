import * as clientApi from "@getpaseo/plugin/client";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useEffect, type ComponentType } from "react";
import { readAgentTag } from "./composer-item";

/**
 * Paseo 0.20's declarative composer pill item (`addComposerPillItem`): the host
 * mounts one per *visible* agent tab and tells it which agent it is on.
 *
 * Before it, Defer had to follow every session from the moment the app opened
 * to know where pills go: an owned `agents.list({ subscribe: {} })`
 * observation, the whole agent directory on the socket and the daemon's main
 * thread in the first seconds of every open. With pill items that work is
 * gone: the item reads its own agent from the host's replica-backed client
 * state (`useAgent`) and the sidebar badge places waiting messages with
 * `useAgents`. The bundle sends no listing.
 *
 * The item draws nothing itself. It tells the entrypoint that this session is
 * on screen, and the entrypoint keeps the same descriptor pill it always has
 * (`addComposerPill`) for exactly the sessions on screen. The descriptor is
 * kept on purpose: its `title` can be updated live, and the host uses it as the
 * phone sheet's title ("2 deferred · next 4:42 PM"), whereas a pill item's
 * sheet title is its fixed registration title, the same for every session.
 *
 * The same report tags the session for the 0.16 composer control
 * (`AGENT_TAG`): a pill item is mounted on wide and compact layouts alike, so
 * every composer the control can sit in is tagged before it needs it.
 */

interface PillItemProps extends PluginHostProps {
  workspaceId: string;
  agentId: string;
}

type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed";
type UseAgent = <Selection>(
  agentId: string,
  selector: (agent: { status: AgentStatus; metadata?: Readonly<Record<string, unknown>> | null }) => Selection,
) => Selection | null;

/** 0.20-only exports, read off the module so the 0.14 typings still compile. */
const hostClient = clientApi as unknown as { useAgent?: UseAgent; useAgents?: unknown };

/**
 * Whether this host mounts declarative pill items and lets a plugin read its
 * agents from client state. Only then is the agent stream dropped: an older
 * host keeps following every session.
 */
export function supportsPillItem(client: unknown): boolean {
  return (
    typeof (client as { addComposerPillItem?: unknown }).addComposerPillItem === "function" &&
    typeof hostClient.useAgent === "function" &&
    typeof hostClient.useAgents === "function"
  );
}

export interface PillItemDeps {
  /** The session's current `AGENT_TAG`, or null. Reported before `show`. */
  tagged(agentId: string, tag: string | null): void;
  /** This live session is on screen. Returns the release for when it leaves the screen or closes. */
  show(agentId: string, workspaceId: string): () => void;
}

export function createDeferPillItem(deps: PillItemDeps): ComponentType<PillItemProps> {
  const useAgent = hostClient.useAgent as UseAgent;

  return function DeferPillItem({ agentId, workspaceId }: PillItemProps) {
    const status = useAgent(agentId, (agent) => agent.status);
    const tag = useAgent(agentId, (agent) => readAgentTag(agent.metadata));
    // A closed session has no composer to put a pill on.
    const live = status !== "closed";
    // Separate from `show`, so a tag landing never remounts the pill.
    useEffect(() => {
      deps.tagged(agentId, tag);
    }, [agentId, tag]);
    useEffect(() => {
      if (!live) return undefined;
      return deps.show(agentId, workspaceId);
    }, [agentId, workspaceId, live]);
    return null;
  };
}
