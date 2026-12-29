/**
 * `one-feed-per-window`: an open app window learns about the queue from one pushed feed, however many chats are open.
 * On Paseo 0.23 every plugin call opens a daemon connection, so a timer in a view costs one each time. Runs the real
 * client entry in front of the real server entry on a modelled host, and counts every call that would open one.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { instantiateBundle } from "./check-lib.mjs";

// React Query runs no refetch timers without a window.
globalThis.window ??= globalThis;
const require = createRequire(import.meta.url);
const React = require("react");
const { act, create } = require("react-test-renderer");
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sdk = { defineRpc: d => d, defineSettings: d => d, defineAgentTool: d => d, defineAttachmentSource: d => d, settingsRpc: id => ({ read: { name: `settings.${id}.read` } }) };
const common = { bundle: true, write: false, format: "cjs", logLevel: "silent" };
const [serverBuild, clientBuild] = await Promise.all([
  build({ ...common, entryPoints: ["index.server.ts"], platform: "node", external: ["zod", "@getpaseo/*"] }),
  build({ ...common, entryPoints: ["index.client.tsx"], platform: "neutral", external: ["zod", "react", "react/jsx-runtime", "react-native", "@tanstack/react-query", "@getpaseo/*"] }),
]);

/** Calls not answered yet: file reads take real time, however fast the test turns the clock. */
let busy = 0;
const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(ready, what) {
  const from = performance.now();
  while (performance.now() - from < 8_000) { if (await ready()) return; await act(async () => { mock.timers.tick(1); /* React Query answers through a timer */ await turn(); }); }
  assert.fail(`never happened: ${what}`);
}

/** The daemon side: the real server entry, with every call and subscription that reaches it counted. */
async function daemon() {
  const home = await mkdtemp(join(tmpdir(), "defer-feed-"));
  const saved = { home: process.env.PASEO_HOME, url: process.env.PASEO_DAEMON_URL };
  process.env.PASEO_HOME = home; process.env.PASEO_DAEMON_URL = "ws://127.0.0.1:1/ws";
  const file = join(home, "plugin-data", "defer", "queue.json");
  await mkdir(join(home, "plugin-data", "defer"), { recursive: true });
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-10-01T09:00:00Z") });
  const log = { error: console.error, warn: console.warn, log: console.log };
  console.error = console.warn = console.log = () => {};
  const w = { calls: [], subscribed: 0, refuse: null, open: new Set(), display: { enable_composer_button: true, showSidebar: true }, displayHeard: new Set() };
  const agent = id => ({ agent: { id, status: "idle", provider: "codex", workspaceId: "ws" } });
  const paseo = {
    agents: {
      list: async () => ({ entries: ["a", "b", "c"].map(agent) }),
      ref: id => ({
        refresh: async () => agent(id), setMetadata: async () => {}, timeline: { append: async () => {} },
        send: async () => { if (w.refuse) throw new Error(w.refuse); return {}; },
      }),
    },
    providers: { listUsage: async () => ({ providers: [] }) }, workspaces: { ref: () => ({ setLabel: async () => {} }) },
  };
  const handlers = new Map();
  const displayDocument = () => ({ status: "ready", revision: "1", values: { ...w.display } });
  const server = {
    paseo, handle: (contract, fn) => { handlers.set(contract.name, { contract, fn }); return () => {}; },
    on: () => () => {}, before: () => () => {}, addHook: () => () => {},
    registerSettings: () => ({ read: async () => displayDocument(), subscribe: fn => { w.displayHeard.add(fn); return () => w.displayHeard.delete(fn); } }),
  };
  class DaemonClient { async connect() { throw new Error("no"); } async close() {} }
  const module = instantiateBundle(serverBuild.outputFiles[0].text, id =>
    id === "@getpaseo/client/internal/daemon-client" ? { DaemonClient } : id.startsWith("@getpaseo/plugin") ? sdk : require(id));
  const cleanup = await module.default(server);
  return {
    w, file, handlers, windows: new Set(),
    async rpc(contract, input) {
      w.calls.push(contract.name);
      if (contract.name === "settings.display.read") return displayDocument();
      const { contract: known, fn } = handlers.get(contract.name);
      busy++;
      try { return known.output.parse(await fn(known.input.parse(input), { paseo })); } finally { busy--; }
    },
    /** As Paseo 0.22.4 and 0.23.0 do: the handler's promise settling closes the subscription, and so does the host. */
    subscribe(contract, input, event, { onClosed } = {}) {
      const known = handlers.get(contract.name);
      const controller = new AbortController();
      const entry = { failPush: false, close: () => { if (!controller.signal.aborted) { controller.abort(); w.open.delete(entry); onClosed?.(); } } };
      const release = () => { controller.abort(); w.open.delete(entry); };
      w.subscribed++;
      const push = async value => {
        known.contract.event.parse(value);
        if (entry.failPush) throw new Error("push failed");
        await turn(); if (!controller.signal.aborted) event(known.contract.event.parse(structuredClone(value)));
      };
      const ready = known === undefined || w.down ? Promise.reject(new Error("Unknown subscription")) : turn().then(() => {
        if (controller.signal.aborted) return;
        w.open.add(entry);
        const result = known.fn(known.contract.input.parse(input), { paseo, push, signal: controller.signal });
        if (typeof result?.then === "function") void result.then(entry.close, entry.close);
      });
      ready.catch(() => {});
      return Object.assign(release, { ready });
    },
    setDisplay(values) { w.display = values; for (const fn of w.displayHeard) fn(displayDocument()); },
    async items() { return JSON.parse(await readFile(file, "utf8")).items; },
    async stop() {
      for (const app of [...this.windows]) await app.close(); // left open by a failed scenario
      await cleanup();
      assert.equal(w.displayHeard.size, 0, "the display settings are let go on unload");
      mock.timers.reset(); Object.assign(console, log);
      for (const [key, value] of [["PASEO_HOME", saved.home], ["PASEO_DAEMON_URL", saved.url]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      await rm(home, { recursive: true, force: true });
    },
  };
}

const COLORS = new Proxy({}, { get: () => "#777777" });
const WIDE = { width: 1e4, height: 1e4 };
const PROPS = { theme: { colors: COLORS }, layout: { compact: false, platform: "web" }, host: { id: "host", label: "Host" } };

/** One app window: the real client entry, with a chat footer mounted per open chat. */
async function openWindow(d, chats, { subscribes = true, open = [] } = {}) {
  let footer; const defers = {}; let sidebar = 0; const pills = new Map();
  const off = () => () => {};
  const host = {
    paseo: { ...(open.includes("popover") ? {} : { observeEvents() {} }), agents: { list: async () => ({ entries: open.includes("popover") ? [{ agent: { id: "a", status: "idle", workspaceId: "ws" } }] : [] }), subscribe: off, ref: () => ({ setMetadata: async () => {} }) } },
    rpc: (contract, input) => d.rpc(contract, input),
    ...(subscribes ? { subscribe: d.subscribe } : {}),
    addChatFooterItem: item => { footer = item.Component; return () => {}; },
    addTimelineRenderer: off, addTimelineTransformer: off,
    addScreen: screen => { defers.screen = screen.Component; return () => {}; }, addAgentPanel: panel => { defers.panel = panel.Component; return () => {}; }, addCommandCenterItem: off, addSlashCommand: off, addSettingsScreen: off,
    addSidebarHeaderItem: () => { sidebar++; return () => { sidebar--; }; },
    ...(open.includes("popover") ? {} : { addComposerPillItem: off }), addAction: off,
    addComposerPill: pill => { pills.set(pill.agentId, pill); return { update() {}, remove() { pills.delete(pill.agentId); } }; },
    openPanel() {}, openScreen() {}, openSettings() {},
  };
  const native = new Proxy({ StyleSheet: { create: s => s }, Dimensions: { get: () => WIDE, addEventListener: () => ({ remove() {} }) }, AccessibilityInfo: { isReduceMotionEnabled: async () => true, addEventListener: () => ({ remove() {} }) }, Platform: { OS: "web", select: o => o.web ?? o.default },
    Animated: { ...Object.fromEntries(["sequence", "loop", "parallel", "delay", "spring"].map(name => [name, () => ({ start() {}, stop() {} })])), Value: class { constructor(v) { this.v = v; } setValue(v) { this.v = v; } interpolate() { return this; } stopAnimation() {} }, timing: () => ({ start(cb) { cb?.({ finished: true }); }, stop() {} }), View: "AnimatedView", Text: "AnimatedText" }, Easing: new Proxy({}, { get: () => () => () => 0 }) }, { get: (t, k) => t[k] ?? (typeof k === "string" ? k : undefined) });
  const ui = new Proxy({ Modal: Object.assign(({ open, children }) => (open ? children : null), { Content: "ModalContent" }), useToast: () => ({ show() {}, error() {} }) }, { get: (t, k) => t[k] ?? (typeof k === "string" && k !== "__esModule" ? k : undefined), has: () => true });
  const module = instantiateBundle(clientBuild.outputFiles[0].text, id => {
    if (id === "react-native") return native;
    if (id === "@getpaseo/plugin") return sdk;
    if (id === "@getpaseo/plugin/client") return { useRpc: contract => input => host.rpc(contract, input), useSettings: () => ({ status: "loading" }), useAgent: () => ({ status: "idle", title: "Fixture" }), useWorkspace: () => ({ name: "Fixture" }) };
    if (id === "@getpaseo/plugin/client/ui") return ui;
    return require(id);
  });
  const stop = module.default(host);
  const queries = new QueryClient();
  const views = new Map();
  await act(async () => {
    for (const id of chats) views.set(id, create(React.createElement(QueryClientProvider, { client: queries }, React.createElement(footer, { ...PROPS, agentId: id, workspaceId: "ws" }))));
  });
  async function mount(name) {
    if (name === "popover") { await until(() => pills.has("a"), "the pill"); defers.popover = pills.get("a").button.behavior.Content; }
    const props = { ...PROPS, agentId: "a", workspaceId: "ws", context: "agent", close() {} };
    await act(async () => { views.set(name, create(React.createElement(QueryClientProvider, { client: queries }, React.createElement(defers[name], props)))); });
  }
  const shows = id => JSON.stringify(views.get(id).toJSON() ?? "");
  const press = async (id, label) => { const [button] = views.get(id).root.findAll(node => typeof node.type === "string" && node.props.accessibilityLabel === label); assert.ok(button, `${label} in ${id}`); await act(async () => { button.props.onPress(); }); };
  const app = { shows, press, get sidebar() { return sidebar; }, queries, async close() { d.windows.delete(app); await act(async () => { for (const view of views.values()) view.unmount(); }); queries.clear(); await stop(); } };
  d.windows.add(app);
  for (const name of open) await mount(name);
  return app;
}
/** Lets app time pass, a step at a time, with the work each step starts finished before the next. */
async function pass(ms, step = 5_000) {
  for (let left = ms; left > 0; left -= step) { await act(async () => { mock.timers.tick(Math.min(step, left)); }); for (let i = 0; i < 4 || busy > 0; i++) await act(turn); }
}
const connections = d => d.w.calls.length + d.w.subscribed;
const defer = (d, agentId, text, ms = 3_600_000) => d.handlers.get("defer.create").fn({ agentId, text, trigger: { kind: "after", ms } }, { paseo: d.w });
const TROUBLE = "Could not refresh deferred messages";
function scenario(name, run) {
  test(name, async () => { const d = await daemon(); try { await run(d); } finally { await d.stop(); } });
}

scenario("three open chats cost one subscription and no polling", async d => {
  const app = await openWindow(d, ["a", "b", "c"]);
  await pass(10_000); const settled = connections(d);
  await pass(300_000);
  assert.equal(connections(d) - settled, 0, `calls in five idle minutes: ${d.w.calls.length} so far`);
  assert.equal(d.w.subscribed, 1, "one subscription for the whole window, display settings included");
  assert.deepEqual(d.w.calls, [], "nothing is read besides the feed");
  await app.close();
  assert.equal(d.w.open.size, 0, "the feed is released with the window");
});

scenario("a message is pinned in its own chat, in every window, and leaves when it is sent", async d => {
  const one = await openWindow(d, ["a", "b"]); const two = await openWindow(d, ["a"]);
  await until(() => d.w.open.size === 2, "both windows are fed");
  await act(() => defer(d, "a", "Continue with the report", 60_000));
  await until(() => one.shows("a").includes("Continue with the report") && two.shows("a").includes("Continue with the report"), "both windows show it");
  assert.equal(one.shows("b"), '""', "another chat shows nothing");
  await pass(75_000, 15_000);
  await until(async () => (await d.items())[0].state === "sent", "the engine sends it");
  await until(() => one.shows("a") === '""' && two.shows("a") === '""', "the card goes away in both");
  assert.deepEqual(d.w.calls, [], "with nothing read"); assert.equal(d.w.subscribed, 2);
  await one.close(); await two.close();
});

scenario("a message that wasn't sent stays pinned, with why", async d => {
  const app = await openWindow(d, ["a"]);
  await act(() => defer(d, "a", "Look at the tests", 60_000)); d.w.refuse = "The queue is full";
  await pass(75_000, 15_000);
  await until(() => app.shows("a").includes("Not sent") && app.shows("a").includes("The queue is full"), "the failed card");
  await app.close();
});

scenario("display settings and the pill mode arrive on the same feed", async d => {
  const app = await openWindow(d, ["a"]);
  await until(() => d.w.open.size === 1, "the window is fed"); assert.equal(app.sidebar, 1);
  await act(async () => d.setDisplay({ enable_composer_button: true, showSidebar: false }));
  await until(() => app.sidebar === 0, "the setting is applied");
  const contract = d.handlers.get("defer.feed").contract; const events = [];
  const release = d.subscribe(contract, {}, event => events.push(event));
  await until(() => events.length === 1, "a new subscriber gets the current state");
  await act(() => d.handlers.get("defer.settings.set").fn({ pillMode: "waiting" }, { paseo: d.w }));
  await until(() => events.at(-1).settings.pillMode === "waiting", "the pill mode is pushed");
  const before = events.length; await pass(60_000, 15_000);
  assert.equal(events.length, before, "nothing is pushed while nothing changes");
  await act(() => defer(d, "a", "x".repeat(10_000)));
  await until(() => events.at(-1).items.length === 1, "the message is pushed");
  assert.ok(events.at(-1).items[0].text.length <= 2_001, "a long message is pushed as a preview");
  assert.equal((await d.items())[0].text.length, 10_000, "and kept whole");
  release(); await app.close();
});

scenario("a queue file that can't be read says so and keeps the cards, then recovers by itself", async d => {
  const app = await openWindow(d, ["a", "b"]);
  await act(() => defer(d, "a", "Continue with the report"));
  await until(() => app.shows("a").includes("Continue with the report"), "the card");
  const good = await readFile(d.file, "utf8"); await writeFile(d.file, "{ broken");
  await pass(15_000, 15_000);
  await until(() => app.shows("a").includes(TROUBLE), "the chat says so");
  assert.ok(app.shows("a").includes("Continue with the report"), "the card stays");
  await writeFile(d.file, good); await pass(15_000, 15_000);
  await until(() => !app.shows("a").includes(TROUBLE), "it recovers");
  assert.deepEqual(d.w.calls, []);
  await app.close();
});

scenario("while the feed is down the window reads once a minute, however many chats are open", async d => {
  const app = await openWindow(d, ["a", "b", "c"]);
  await until(() => d.w.open.size === 1, "fed");
  d.w.down = true; await act(async () => { for (const s of [...d.w.open]) s.close(); });
  await pass(300_000);
  assert.ok(d.w.calls.length >= 5 && d.w.calls.length <= 7, `one read a minute, not one per chat: ${d.w.calls.length}`);
  await act(() => defer(d, "b", "Written while it was down")); await pass(60_000);
  assert.ok(app.shows("b").includes("Written while it was down"), "the slow read still brings it");
  d.w.down = false; await pass(90_000); assert.equal(d.w.open.size, 1, "it subscribes again");
  const after = d.w.calls.length; await pass(180_000); assert.equal(d.w.calls.length, after, "and stops reading");
  await app.close();
});

scenario("a push that fails closes that feed, so the window asks for a new one", async d => {
  const app = await openWindow(d, ["a"]);
  await until(() => d.w.open.size === 1, "fed"); [...d.w.open][0].failPush = true;
  await act(() => defer(d, "a", "Continue with the report")); await pass(5_000, 1_000);
  await until(() => app.shows("a").includes("Continue with the report"), "it arrives on the next feed");
  assert.equal(d.w.subscribed, 2); await app.close();
});

scenario("a Paseo without subscriptions gets one read a minute", async d => {
  const app = await openWindow(d, ["a", "b", "c"], { subscribes: false });
  await act(() => defer(d, "a", "Continue with the report")); await pass(300_000);
  assert.ok(app.shows("a").includes("Continue with the report"));
  assert.ok(d.w.calls.length <= 6, `reads in five minutes: ${d.w.calls.length}`);
  await app.close();
});

const VIEWS = ["panel", "popover", "screen"];
const everywhere = (app, text, views = VIEWS) => () => views.every(name => app.shows(name).includes(text));

scenario("an open panel, popover and Deferred screen read nothing while nothing changes", async d => {
  await defer(d, "a", "Continue with the report");
  const app = await openWindow(d, ["a", "b"], { open: VIEWS });
  await until(everywhere(app, "Continue with the report"), "every view lists it"); await pass(5_000);
  const settled = connections(d); await pass(240_000);
  assert.equal(connections(d) - settled, 0, `calls in four idle minutes: ${d.w.calls.slice(settled - d.w.subscribed)}`);
  assert.equal(d.w.subscribed, 1, "the views open no feed of their own");
  await app.close();
});

scenario("open views follow a change made elsewhere at once, settled messages included", async d => {
  const app = await openWindow(d, ["a"], { open: VIEWS });
  await until(() => d.w.open.size === 1, "fed"); await pass(5_000); let before = connections(d);
  const changed = async (what, limit) => { await pass(1_000, 1_000); const made = connections(d) - before; assert.ok(made <= limit, `${what}: ${made} calls`); before = connections(d); };
  const long = `Look at the tests ${"x".repeat(5_000)} the end`;
  let from = Date.now(); await act(() => defer(d, "a", long, 60_000));
  await until(everywhere(app, "the end"), "every view has the whole text"); assert.ok(Date.now() - from < 1_000, `at once: ${Date.now() - from} ms`);
  await changed("a new message", 4);
  await pass(75_000, 15_000); await until(async () => (await d.items())[0].state === "sent", "it is sent");
  await until(() => everywhere(app, "Sent", ["panel", "screen"])() && !app.shows("popover").includes("the end"), "it moves to the activity");
  from = Date.now(); await act(() => d.handlers.get("defer.clear-settled").fn({}, { paseo: d.w }));
  await until(() => !everywhere(app, "the end", ["panel"])() && !everywhere(app, "the end", ["screen"])(), "cleared elsewhere: nothing that waits changed, and it still goes"); assert.ok(Date.now() - from < 1_000, `at once: ${Date.now() - from} ms`);
  assert.equal(d.w.subscribed, 1); await app.close();
});

scenario("open views still follow while the feed is down, and after a queue file that couldn't be read", async d => {
  const app = await openWindow(d, ["a"], { open: VIEWS });
  await until(() => d.w.open.size === 1, "fed");
  const good = JSON.stringify({ ...JSON.parse(await readFile(d.file, "utf8").catch(() => '{"version":1,"items":[]}')) });
  await writeFile(d.file, "{ broken"); await pass(15_000, 15_000);
  await writeFile(d.file, good); await pass(15_000, 15_000);
  await act(() => defer(d, "a", "Continue with the report")); await until(everywhere(app, "Continue with the report"), "they recover");
  d.w.down = true; await act(async () => { for (const s of [...d.w.open]) s.close(); });
  await act(() => defer(d, "a", "Written while it was down")); await pass(75_000);
  await until(everywhere(app, "Written while it was down"), "the slow read reaches them");
  await app.close();
});

/** `says-who-wrote-it`: a copy keeps the author of the message it copies, whichever button makes it. */
const AUTHORS = { "by-agent:": /^by-agent:[0-9a-f-]{36}$/, "by-person:": /^by-person:[0-9a-f-]{36}$/, "": /^[0-9a-f-]{36}$/ };
for (const [view, button] of [["a", "Send deferred message again"], ["screen", "Send this message again"]]) for (const [prefix, expected] of Object.entries(AUTHORS)) {
  scenario(`Send again ${view === "a" ? "in the chat" : "on the Deferred screen"} keeps ${prefix || "an old message's unknown author"}`, async d => {
    const id = `${prefix}00000000-0000-4000-8000-000000000001`; const at = new Date().toISOString();
    await writeFile(d.file, JSON.stringify({ version: 1, items: [{ id, agentId: "a", text: "Look at the tests", trigger: { kind: "at", iso: at }, dueAt: at, anchorResetsAt: null, createdAt: at, state: "pending", settledAt: null, error: null }] }));
    const app = await openWindow(d, ["a"], { open: ["screen"] }); d.w.refuse = "The queue is full"; await pass(30_000, 15_000);
    await until(() => app.shows(view).includes(button), "the button");
    d.w.refuse = null; await app.press(view, button);
    await until(async () => { const items = await d.items(); return items.length === 1 && items[0].id !== id; }, "a fresh copy instead of the failed one");
    const [copy] = await d.items();
    assert.match(copy.id, expected); assert.equal(copy.text, "Look at the tests");
    await app.close();
  });
}
