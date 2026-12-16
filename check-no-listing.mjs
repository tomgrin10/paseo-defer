/**
 * `client-reads-host-state`: on a Paseo 0.20+ host (declarative composer pill
 * items and replica-backed client state), opening the app sends no agent or
 * workspace listing from Defer's client bundle. The pill, its tag for the
 * composer control and the sidebar row badge all read the host's client state.
 *
 * What only this check sees:
 * - no `agents.list`, `agents.subscribe` or `workspaces.list` on mount, across
 *   a queue poll, a refresh and cleanup, in either layout;
 * - one pill item registered, and no per-session `addComposerPill`;
 * - the item draws the pill for a live session in each `pillMode` on a phone,
 *   nothing on a closed session, nothing on a wide window (the composer control
 *   owns it there) and nothing before the saved mode is read;
 * - an untagged live session is tagged with its own id exactly once, a tagged
 *   or closed one never;
 * - the pill's popover is Defer's popover body for that session;
 * - the row badge places waiting messages through `useAgents`;
 * - cleanup removes the item.
 */
import * as esbuild from "esbuild";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instantiateBundle } from "./check-lib.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const failures = [];
const check = (condition, description) => {
  if (!condition) failures.push(description);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Effects run straight away, so a render's tagging is visible to the check. */
const react = {
  useCallback: (fn) => fn,
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => undefined],
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useEffect: (fn) => void fn(),
  useLayoutEffect: (fn) => void fn(),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: "Fragment",
};

/** The host's replica: what `useAgent`/`useAgents` read. */
const replica = { agents: [] };

const COMPOSER_PILL = function HostComposerPill() { return null; };
const BADGE = function HostWorkspaceRowBadge() { return null; };

const STUBS = {
  react,
  "react/jsx-runtime": {
    Fragment: "Fragment",
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
  },
  "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
  "@tanstack/react-query": {},
  "@getpaseo/plugin": { defineRpc: (d) => d },
  "@getpaseo/plugin/client": {
    useComposer: () => ({ context: "agent", prompt: "", agent: { metadata: {} } }),
    useAgent(agentId, selector) {
      const agent = replica.agents.find((a) => a.id === agentId) ?? null;
      return agent === null ? null : selector ? selector(agent) : agent;
    },
    useAgents(query = {}) {
      return replica.agents
        .filter((a) => (query.where ? query.where(a) : true))
        .map((a) => ({ kind: "agent", key: a.id, hostId: "host", id: a.id }));
    },
  },
  "@getpaseo/plugin/client/ui": {
    Icon: () => null,
    Action: () => null,
    Modal: Object.assign(() => null, { Content: () => null }),
    TextInput: () => null,
    ScrollView: () => null,
    useToast: () => ({ show() {}, error() {} }),
    ComposerPill: COMPOSER_PILL,
    WorkspaceRowBadge: BADGE,
  },
};

const ENTRY = resolve(DIR, ".check-no-listing.entry.ts");
async function loadGraph() {
  writeFileSync(
    ENTRY,
    [
      `export { contributeClient } from "./client/pill";`,
      `export { contributeRowBadge } from "./client/row-badge";`,
      `export { createLiveQueue } from "./client/live";`,
      `export { DeferPopoverBody } from "./client/popover";`,
      `export { notifyDeferChanged } from "./client/refresh";`,
      `export { pillLabel } from "./shared/format";`,
      ``,
    ].join("\n"),
  );
  try {
    const built = await esbuild.build({
      entryPoints: [ENTRY],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "neutral",
      target: "es2020",
      external: [...Object.keys(STUBS), "zod"],
      absWorkingDir: DIR,
      logLevel: "silent",
    });
    const zod = await import("zod");
    return instantiateBundle(built.outputFiles[0].text, (id) => {
      if (id === "zod") return zod;
      if (!(id in STUBS)) throw new Error(`Module "${id}" is not available in plugin client code`);
      return STUBS[id];
    });
  } finally {
    rmSync(ENTRY, { force: true });
  }
}

function deferred(id, agentId, dueInMs) {
  const now = Date.now();
  return {
    id,
    agentId,
    text: `message ${id}`,
    trigger: { kind: "after", ms: dueInMs },
    dueAt: new Date(now + dueInMs).toISOString(),
    anchorResetsAt: null,
    createdAt: new Date(now).toISOString(),
    state: "pending",
    settledAt: null,
    error: null,
  };
}

/** A Paseo 0.20+ host that counts every listing a plugin sends. */
function createHost({ items, pillMode }) {
  const host = { sent: [], pills: 0, pillItems: [], removedPillItems: 0, badges: [], tags: [] };
  const listing = (name) => async () => {
    host.sent.push(name);
    return { entries: [], pageInfo: { hasMore: false, nextCursor: null }, subscription: { subscribe: () => () => undefined, async release() {} } };
  };
  host.client = {
    paseo: {
      observeEvents() {},
      agents: {
        list: listing("agents.list"),
        subscribe() {
          host.sent.push("agents.subscribe");
          return () => undefined;
        },
        ref(agentId) {
          return {
            async setMetadata(patch) {
              host.tags.push({ agentId, patch });
            },
          };
        },
      },
      workspaces: { list: listing("workspaces.list") },
    },
    async rpc(contract) {
      if (contract.name !== "defer.list") throw new Error(`unexpected rpc ${contract.name}`);
      return { items: items(), sessionResetsAt: null, usageError: null, settings: { pillMode: pillMode() } };
    },
    openScreen() {},
    openPanel() {},
    addComposerPill() {
      host.pills += 1;
      return { update() {}, remove() {} };
    },
    addComposerItem() {
      return () => undefined;
    },
    addComposerPillItem(contribution) {
      host.pillItems.push(contribution);
      return () => {
        host.removedPillItems += 1;
      };
    },
    addWorkspaceRowBadgeItem(contribution) {
      host.badges.push(contribution);
      return () => undefined;
    },
  };
  return host;
}

const HOST_PROPS = { theme: { colors: {} }, host: { id: "host", label: "Host" }, layout: { compact: true, platform: "web" } };

function setWidth(width) {
  const listeners = new Set();
  globalThis.matchMedia = () => ({
    get matches() {
      return width >= 600;
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  });
}

function pillOf(Item, agentId, opened = []) {
  const tree = Item({ ...HOST_PROPS, workspaceId: "ws-1", agentId, openScreen() {}, openPopover: (Content) => opened.push(Content) });
  return tree?.type === COMPOSER_PILL ? tree.props : tree;
}

function badgeFor(Item, workspaceId) {
  let node = Item({ ...HOST_PROPS, workspaceId });
  while (node !== null && node !== undefined && typeof node.type === "function" && node.type !== BADGE) node = node.type(node.props);
  return node?.type === BADGE ? node.props : null;
}

try {
  const graph = await loadGraph();
  replica.agents = [
    { id: "agent-1", workspaceId: "ws-1", status: "idle", metadata: {} },
    { id: "agent-2", workspaceId: "ws-1", status: "running", metadata: { "defer.agentId": "agent-2" } },
    { id: "agent-3", workspaceId: "ws-2", status: "closed", metadata: {} },
  ];
  let queue = [deferred("d1", "agent-2", 12 * 60_000), deferred("d2", "agent-3", 3 * 3_600_000)];
  let mode = "always";

  // A phone: the pill, not the composer control, is Defer's control.
  setWidth(390);
  const host = createHost({ items: () => queue, pillMode: () => mode });
  const live = graph.createLiveQueue();
  const stopBadge = graph.contributeRowBadge(host.client, live);
  const stopPill = graph.contributeClient(host.client, live);

  check(host.pillItems.length === 1, `one composer pill item is registered (got ${host.pillItems.length})`);
  const Item = host.pillItems[0]?.Component ?? (() => null);
  check(pillOf(Item, "agent-1") === null, "before the saved mode is read, the item draws nothing");

  await wait(50);
  graph.notifyDeferChanged();
  await wait(400);

  const idle = pillOf(Item, "agent-1");
  check(idle?.label === "Defer", `a live session with nothing waiting reads "Defer" (got ${JSON.stringify(idle?.label)})`);
  const busy = pillOf(Item, "agent-2");
  check(busy?.label === graph.pillLabel([queue[0]]), `a session with a message waiting reads like the pill (got ${busy?.label})`);
  check(typeof busy?.icon === "function" && busy.icon === pillOf(Item, "agent-2")?.icon, "the icon is one stable component per session");
  check(pillOf(Item, "agent-3") === null, "a closed session draws no pill");

  const opened = [];
  pillOf(Item, "agent-2", opened)?.onPress();
  const Popover = opened[0];
  const body = typeof Popover === "function" ? Popover({ ...HOST_PROPS, workspaceId: "ws-1", agentId: "agent-2", close() {}, openScreen() {} }) : null;
  check(body?.type === graph.DeferPopoverBody && body.props.agentId === "agent-2", "pressing the pill opens Defer's popover for that session");

  const tagged = host.tags.map((t) => t.agentId);
  check(tagged.length === 1 && tagged[0] === "agent-1", `only the untagged live session is tagged (got ${JSON.stringify(tagged)})`);
  check(host.tags[0]?.patch?.["defer.agentId"] === "agent-1", "the tag is the session's own id");
  pillOf(Item, "agent-1");
  check(host.tags.length === 1, "a session is tagged once per client");

  mode = "waiting";
  graph.notifyDeferChanged();
  await wait(400);
  check(pillOf(Item, "agent-1") === null, "waiting-only: a session with nothing waiting draws nothing");
  check(pillOf(Item, "agent-2")?.label === graph.pillLabel([queue[0]]), "waiting-only: a session with a message keeps its pill");

  // Row badge: placed from client state.
  const Badge = host.badges[0]?.Component ?? (() => null);
  check(badgeFor(Badge, "ws-1")?.label === graph.pillLabel([queue[0]]), "the row badge places a waiting message by client state");
  check(badgeFor(Badge, "ws-2")?.label === graph.pillLabel([queue[1]]), "a closed session's message still shows on its workspace");
  check(badgeFor(Badge, "ws-3") === null, "a workspace with nothing waiting draws nothing");
  queue = [];
  graph.notifyDeferChanged();
  await wait(400);
  check(badgeFor(Badge, "ws-1") === null, "once nothing waits, the row draws nothing");

  check(host.pills === 0, `no per-session composer pill is registered (got ${host.pills})`);
  check(host.sent.length === 0, `no listing is sent on mount or refresh (sent ${JSON.stringify(host.sent)})`);

  stopPill();
  stopBadge();
  check(host.removedPillItems === 1, "cleanup removes the pill item");
  check(host.sent.length === 0, `no listing is sent on cleanup (sent ${JSON.stringify(host.sent)})`);

  // A wide window: the composer control is Defer's control; the item only tags.
  setWidth(1440);
  const wide = createHost({ items: () => [], pillMode: () => "always" });
  const stopWide = graph.contributeClient(wide.client, graph.createLiveQueue());
  await wait(50);
  graph.notifyDeferChanged();
  await wait(400);
  const WideItem = wide.pillItems[0]?.Component ?? (() => null);
  check(pillOf(WideItem, "agent-1") === null, "wide: the pill item draws nothing (the composer control is there)");
  check(wide.tags.length === 1 && wide.tags[0].agentId === "agent-1", "wide: the untagged session is still tagged for the composer control");
  check(wide.sent.length === 0, `wide: no listing is sent (sent ${JSON.stringify(wide.sent)})`);
  stopWide();
} catch (error) {
  failures.push(`check crashed: ${error?.stack ?? error}`);
} finally {
  delete globalThis.matchMedia;
}

if (failures.length > 0) {
  console.error(`check-no-listing: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("check-no-listing: ok");
// The fake React runs effects without their cleanups (the row badge's clock), so exit explicitly.
process.exit(0);
