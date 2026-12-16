/**
 * `client-reads-host-state`: on a Paseo 0.20+ host (declarative composer pill
 * items and replica-backed client state), opening the app sends no agent or
 * workspace listing from Defer's client bundle. The pill, its tag for the
 * composer control and the sidebar row badge all read the host's client state.
 *
 * What only this check sees:
 * - no `agents.list`, `agents.subscribe` or `workspaces.list` on mount, across
 *   a queue poll, a refresh and cleanup, in either layout;
 * - one pill item registered; a mounted item puts a descriptor pill on its own
 *   live session (only the sessions on screen), in each `pillMode` on a phone,
 *   none on a closed session, on a wide window (the composer control owns it
 *   there) or before the saved mode is read, and takes it away on unmount;
 * - the pill's `title` is the live summary ("2 deferred · next …"), which the
 *   host shows as the phone sheet's title, and follows the queue: a pill
 *   item's own sheet title is its fixed registration title;
 * - an untagged live session is tagged with its own id exactly once, a tagged
 *   or closed one never;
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

/**
 * Effects run straight away, so a render's work is visible to the check, and
 * their cleanups are kept per mounted item so the check can unmount it.
 */
let effects = null;
function mount(fn) {
  const previous = effects;
  effects = [];
  try {
    return { tree: fn(), cleanups: effects };
  } finally {
    effects = previous;
  }
}
const unmount = (mounted) => {
  for (const cleanup of mounted.cleanups.splice(0)) if (typeof cleanup === "function") cleanup();
};
const react = {
  useCallback: (fn) => fn,
  useState: (initial) => [typeof initial === "function" ? initial() : initial, () => undefined],
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useEffect: (fn) => {
    const cleanup = fn();
    effects?.push(cleanup);
  },
  useLayoutEffect: (fn) => void fn(),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: "Fragment",
};

/** The host's replica: what `useAgent`/`useAgents` read. */
const replica = { agents: [] };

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
      `export { notifyDeferChanged } from "./client/refresh";`,
      `export { pillLabel, deferredTitle } from "./shared/format";`,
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
  const host = { sent: [], pills: new Map(), registrations: 0, pillItems: [], removedPillItems: 0, badges: [], tags: [] };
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
    addComposerPill(contribution) {
      host.registrations += 1;
      const pill = { ...contribution, button: { ...contribution.button } };
      host.pills.set(contribution.agentId, pill);
      return {
        update(patch) {
          Object.assign(pill.button, patch);
          if (patch.title !== undefined) pill.title = patch.title;
        },
        remove() {
          if (host.pills.get(contribution.agentId) === pill) host.pills.delete(contribution.agentId);
        },
      };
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

/** Mounts the pill item the host would put on one visible agent tab. */
const mountItem = (Item, agentId, workspaceId = "ws-1") =>
  mount(() => Item({ ...HOST_PROPS, workspaceId, agentId, openScreen() {}, openPopover() {} }));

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
    { id: "agent-4", workspaceId: "ws-3", status: "idle", metadata: {} },
  ];
  let queue = [
    deferred("d1", "agent-2", 12 * 60_000),
    deferred("d2", "agent-2", 3 * 3_600_000),
    deferred("d3", "agent-3", 3 * 3_600_000),
  ];
  let mode = "always";
  const forAgent = (agentId) => queue.filter((d) => d.agentId === agentId);

  // A phone: the pill, not the composer control, is Defer's control.
  setWidth(390);
  const host = createHost({ items: () => queue, pillMode: () => mode });
  const live = graph.createLiveQueue();
  const stopBadge = graph.contributeRowBadge(host.client, live);
  const stopPill = graph.contributeClient(host.client, live);

  check(host.pillItems.length === 1, `one composer pill item is registered (got ${host.pillItems.length})`);
  const Item = host.pillItems[0]?.Component ?? (() => null);
  // agent-4 is never on screen: it must get no pill.
  const on1 = mountItem(Item, "agent-1");
  const on2 = mountItem(Item, "agent-2");
  const on3 = mountItem(Item, "agent-3", "ws-2");
  check(on1.tree === null, "the pill item itself draws nothing");
  check(host.pills.size === 0, "before the saved mode is read, no pill is registered");

  await wait(50);
  graph.notifyDeferChanged();
  await wait(400);

  const idle = host.pills.get("agent-1");
  check(idle?.button?.label === "Defer", `a live session with nothing waiting reads "Defer" (got ${JSON.stringify(idle?.button?.label)})`);
  check(idle?.button?.title === "Defer a message to this session", `its sheet title is the idle title (got ${idle?.button?.title})`);
  const busy = host.pills.get("agent-2");
  check(busy?.button?.label === graph.pillLabel(forAgent("agent-2")), `a session with messages waiting reads like the pill (got ${busy?.button?.label})`);
  check(
    busy?.button?.title === graph.deferredTitle(forAgent("agent-2")) && /^2 deferred · next /.test(busy?.button?.title ?? ""),
    `the phone sheet title is the live summary "2 deferred · next …" (got ${busy?.button?.title})`,
  );
  check(busy?.workspaceId === "ws-1" && busy?.agentId === "agent-2", "the pill sits on its own session's composer");
  check(busy?.button?.behavior?.kind === "popover" && typeof busy.button.behavior.Content === "function", "pressing the pill opens Defer's popover");
  check(!host.pills.has("agent-3"), "a closed session draws no pill");
  check(!host.pills.has("agent-4"), "a session that is not on screen gets no pill");

  queue = queue.filter((d) => d.id !== "d1");
  graph.notifyDeferChanged();
  await wait(400);
  check(host.pills.get("agent-2")?.button?.title === graph.deferredTitle(forAgent("agent-2")), "the sheet title follows the queue");

  const tagged = host.tags.map((t) => t.agentId);
  check(tagged.length === 1 && tagged[0] === "agent-1", `only the untagged live session is tagged (got ${JSON.stringify(tagged)})`);
  check(host.tags[0]?.patch?.["defer.agentId"] === "agent-1", "the tag is the session's own id");
  unmount(mountItem(Item, "agent-1"));
  check(host.tags.length === 1, "a session is tagged once per client");
  check(host.pills.has("agent-1"), "a second pane on the same session leaving keeps the first pane's pill");

  unmount(on1);
  check(!host.pills.has("agent-1"), "a session leaving the screen loses its pill");
  const back1 = mountItem(Item, "agent-1");

  mode = "waiting";
  graph.notifyDeferChanged();
  await wait(400);
  check(!host.pills.has("agent-1"), "waiting-only: a session with nothing waiting draws nothing");
  check(host.pills.has("agent-2"), "waiting-only: a session with a message keeps its pill");
  queue = [deferred("d1", "agent-2", 12 * 60_000), deferred("d3", "agent-3", 3 * 3_600_000)];
  graph.notifyDeferChanged();
  await wait(400);

  // Row badge: placed from client state.
  const Badge = host.badges[0]?.Component ?? (() => null);
  check(badgeFor(Badge, "ws-1")?.label === graph.pillLabel([queue[0]]), "the row badge places a waiting message by client state");
  check(badgeFor(Badge, "ws-2")?.label === graph.pillLabel([queue[1]]), "a closed session's message still shows on its workspace");
  check(badgeFor(Badge, "ws-3") === null, "a workspace with nothing waiting draws nothing");
  queue = [];
  graph.notifyDeferChanged();
  await wait(400);
  check(badgeFor(Badge, "ws-1") === null, "once nothing waits, the row draws nothing");

  check(host.sent.length === 0, `no listing is sent on mount or refresh (sent ${JSON.stringify(host.sent)})`);

  unmount(on2);
  unmount(on3);
  unmount(back1);
  stopPill();
  stopBadge();
  check(host.removedPillItems === 1, "cleanup removes the pill item");
  check(host.pills.size === 0, "no pill is left registered after cleanup");
  check(host.sent.length === 0, `no listing is sent on cleanup (sent ${JSON.stringify(host.sent)})`);

  // A wide window: the composer control is Defer's control; the item only tags.
  setWidth(1440);
  const wide = createHost({ items: () => [], pillMode: () => "always" });
  const stopWide = graph.contributeClient(wide.client, graph.createLiveQueue());
  await wait(50);
  graph.notifyDeferChanged();
  await wait(400);
  const WideItem = wide.pillItems[0]?.Component ?? (() => null);
  const wideOn = mountItem(WideItem, "agent-1");
  await wait(400);
  check(wide.pills.size === 0, "wide: no pill (the composer control is there)");
  check(wide.tags.length === 1 && wide.tags[0].agentId === "agent-1", "wide: the untagged session is still tagged for the composer control");
  check(wide.sent.length === 0, `wide: no listing is sent (sent ${JSON.stringify(wide.sent)})`);
  unmount(wideOn);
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
