import { useSyncExternalStore } from "react";
import type { Deferred, Settings } from "../shared/defer";
import { isWaiting, type QueueDocument } from "../shared/feed";

/**
 * What the window's one feed last said (`client/queue-feed.ts`), for every view
 * outside a panel: the chats, the pill, the sidebar row and the row badges. One
 * per plugin installation, so two connected hosts never share a queue.
 */
export interface LiveQueue {
  subscribe(listener: () => void): () => void;
  version(): number;
  /** Pending and sending messages across every session. */
  waiting(): readonly Deferred[];
  forAgent(agentId: string): readonly Deferred[];
  /** Waiting messages addressed to the sessions of one workspace. */
  forWorkspace(workspaceId: string): readonly Deferred[];
  /** What stays pinned in one chat: waiting messages, and failed ones. The same array until it changes. */
  pinned(agentId: string): readonly Deferred[];
  /** The queue can't be read right now; what is shown may be old. */
  failing(): boolean;
  /** Counts the queues published. */
  queueRevision(): number;
  /** Names the whole queue, settled messages included; null until it was read once. */
  revision(): string | null;
  /** Null until the queue was read once. */
  settings(): Settings | null;
  display(): QueueDocument["display"];
  /** Changes when a display setting is changed in this window, so an older read can't undo it. */
  displayRevision(): number;
  displayChanged(): void;
  publish(document: QueueDocument): void;
  /** The queue could not be reached. */
  fail(): void;
  /**
   * Where each session lives, agentId -> workspaceId, from the agent stream the
   * pill entrypoint already follows. Closed sessions included: a message waits
   * for its session whether or not it is open. Never read by waking an agent.
   */
  placeAgents(workspaces: ReadonlyMap<string, string>): void;
}

const NONE: readonly Deferred[] = [];

export function createLiveQueue(): LiveQueue {
  let all: readonly Deferred[] = NONE;
  let byAgent = new Map<string, Deferred[]>();
  let placed: ReadonlyMap<string, string> = new Map();
  let byWorkspace = new Map<string, Deferred[]>();
  let version = 0;
  let pinned = new Map<string, readonly Deferred[]>();
  let queueRevision = 0;
  let failing = false;
  let settings: Settings | null = null;
  let revision: string | null = null;
  let display: QueueDocument["display"];
  let displayRevision = 0;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    version: () => version,
    waiting: () => all,
    forAgent: (agentId) => byAgent.get(agentId) ?? NONE,
    forWorkspace: (workspaceId) => byWorkspace.get(workspaceId) ?? NONE,
    placeAgents(workspaces) {
      if (sameMap(placed, workspaces)) return;
      placed = new Map(workspaces);
      announce();
    },
    pinned: (agentId) => pinned.get(agentId) ?? NONE,
    failing: () => failing,
    queueRevision: () => queueRevision,
    revision: () => revision,
    settings: () => settings,
    display: () => display,
    displayRevision: () => displayRevision,
    displayChanged() { displayRevision += 1; },
    fail() {
      if (failing) return;
      failing = true;
      announce();
    },
    publish(document) {
      failing = document.problem !== undefined;
      if (document.display !== undefined) display = document.display;
      // Nothing was read, so everything shown stays.
      if (document.problem === "queue") return announce();
      queueRevision += 1;
      settings = document.settings;
      revision = document.revision ?? null;
      const shown = document.problem === "failed" ? [...document.items, ...[...pinned.values()].flat().filter((item) => item.state === "failed")] : document.items;
      pinned = groupPinned(shown, pinned);
      all = document.items.filter(isWaiting).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      byAgent = new Map();
      for (const item of all) {
        const list = byAgent.get(item.agentId);
        if (list === undefined) byAgent.set(item.agentId, [item]);
        else list.push(item);
      }
      announce();
    },
  };

  function announce(): void {
    byWorkspace = new Map();
    for (const item of all) {
      const workspaceId = placed.get(item.agentId);
      if (workspaceId === undefined) continue;
      const list = byWorkspace.get(workspaceId);
      if (list === undefined) byWorkspace.set(workspaceId, [item]);
      else list.push(item);
    }
    version += 1;
    for (const listener of [...listeners]) listener();
  }
}

/** Per session; a session whose messages did not change keeps its array, so its chat does not draw again. */
function groupPinned(items: readonly Deferred[], before: ReadonlyMap<string, readonly Deferred[]>): Map<string, readonly Deferred[]> {
  const next = new Map<string, readonly Deferred[]>();
  for (const item of items) next.set(item.agentId, [...(next.get(item.agentId) ?? NONE), item]);
  for (const [agentId, list] of next) {
    const old = before.get(agentId);
    if (old !== undefined && JSON.stringify(old) === JSON.stringify(list)) next.set(agentId, old);
  }
  return next;
}

function sameMap(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

/** Re-render whenever the queue snapshot changes. */
export function useLiveQueue(live: LiveQueue): number {
  return useSyncExternalStore(live.subscribe, live.version, live.version);
}
