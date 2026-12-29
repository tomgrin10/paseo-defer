/**
 * Invariant `row-costs-nothing`: a sidebar row does no work when some other session changes.
 *
 * Draws the real row badge with React on a host with 200 workspaces and 1,000 agents, and counts what one agent's change
 * costs: how many agents the bundle's hooks look at and how many rows draw again. A `useAgents({ where })` in every row
 * looks at 200,000. Invented data.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import * as zod from "zod";
import { CLIENT_EXTERNALS, instantiateBundle } from "./check-lib.mjs";

const require = createRequire(import.meta.url);
const React = require("react");
const { act, create } = require("react-test-renderer");
const { useSyncExternalStoreWithSelector } = require("use-sync-external-store/shim/with-selector");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const DIR = dirname(fileURLToPath(import.meta.url));
const sameList = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);

/** The host's agents as Paseo 0.20+ hands them out: a new list on every change, and a query run over all of it. */
function hostAgents(list) {
  const refs = new Map();
  const refOf = (id) => refs.get(id) ?? refs.set(id, { id }).get(id);
  const listeners = new Set();
  const cost = { looked: 0, hooks: () => listeners.size };
  const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
  function useAgents(query = {}) {
    const [project] = React.useState(() => {
      let items = [];
      let groups = [];
      return (all, q) => {
        cost.looked += all.length;
        const kept = all.filter((agent) => !q.where || q.where(agent));
        if (!q.groupBy) { const next = kept.map((agent) => refOf(agent.id)); return sameList(items, next) ? items : (items = next); }
        const by = new Map();
        for (const agent of kept) for (const key of [q.groupBy(agent)].flat()) by.set(key, [...(by.get(key) ?? []), refOf(agent.id)]);
        const next = [...by].map(([key, found]) => { const old = groups.find((group) => group.key === key); return old && sameList(old.items, found) ? old : { key, items: found }; });
        return sameList(groups, next) ? groups : (groups = next);
      };
    });
    return useSyncExternalStoreWithSelector(subscribe, () => list, () => list, (all) => project(all, query), Object.is);
  }
  return { cost, useAgents, get list() { return list; }, set(next) { act(() => { list = next; for (const listener of [...listeners]) listener(); }); } };
}

const code = esbuild.build({
  stdin: { resolveDir: DIR, loader: "ts", contents: `export { contributeRowBadge } from "./client/row-badge"; export { createLiveQueue } from "./client/live";` },
  bundle: true, write: false, format: "cjs", platform: "neutral", target: "es2020", jsx: "automatic", external: CLIENT_EXTERNALS, absWorkingDir: DIR, logLevel: "silent",
}).then((built) => built.outputFiles[0].text);

async function sidebar(t, agents) {
  const host = hostAgents(agents);
  const drawn = { rows: 0 };
  const shown = new Map();
  const Row = React.createContext("");
  const Badge = (props) => {
    const row = React.useContext(Row);
    drawn.rows += 1;
    React.useLayoutEffect(() => { shown.set(row, props.label); return () => { shown.delete(row); }; });
    return null;
  };
  const any = new Proxy({}, { get: () => () => null });
  const modules = {
    react: React, "react/jsx-runtime": require("react/jsx-runtime"), "react-native": any, "@tanstack/react-query": any, zod,
    "@getpaseo/plugin": { defineRpc: (d) => d },
    "@getpaseo/plugin/client": { useAgent: () => null, useAgents: host.useAgents },
    "@getpaseo/plugin/client/ui": { WorkspaceRowBadge: Badge, Icon: () => null },
  };
  const bundle = instantiateBundle(await code, (id) => modules[id] ?? any);
  const live = bundle.createLiveQueue();
  let Item;
  const remove = bundle.contributeRowBadge({ addComposerPillItem() {}, addWorkspaceRowBadgeItem(item) { Item = item.Component; return () => {}; } }, live);
  let root;
  act(() => { root = create(null); });
  t.after(() => { act(() => root.unmount()); remove(); });
  return {
    host, drawn, shown,
    rows: (ids) => act(() => root.update(ids.map((id) => React.createElement(Row.Provider, { key: id, value: id }, React.createElement(Item, { workspaceId: id }))))),
    publish: (items) => act(() => live.publish({ items, settings: { pillMode: "always" } })),
  };
}

const ROWS = Array.from({ length: 200 }, (_, i) => `w${i}`);
const many = () => Array.from({ length: 1_000 }, (_, i) => ({ id: `a${i}`, workspaceId: `w${i % 200}`, status: "idle" }));
const change = (list, id, patch) => list.map((agent) => (agent.id === id ? { ...agent, ...patch } : agent));
const message = (id, agentId) => ({ id, agentId, text: `Invented ${id}`, trigger: { kind: "after", ms: 3_600_000 }, dueAt: "2099-01-01T12:00:00.000Z", anchorResetsAt: null, createdAt: "2026-12-20T11:00:00.000Z", state: "pending", settledAt: null, error: null });

test("row-costs-nothing: a session at work costs the sidebar one look at the agents and no drawing", async (t) => {
  const s = await sidebar(t, many());
  s.rows(ROWS);
  s.publish([message("m1", "a3"), message("m2", "a203")]);
  assert.deepEqual([...s.shown.keys()], ["w3"]);
  assert.match(s.shown.get("w3"), /^2/);
  s.host.cost.looked = 0; s.drawn.rows = 0;
  for (let i = 0; i < 10; i++) s.host.set(change(s.host.list, "a3", { status: i % 2 ? "idle" : "running" }));
  t.diagnostic(`per change: ${s.host.cost.looked / 10} agents looked at, ${s.drawn.rows / 10} badges drawn, ${s.host.cost.hooks()} hooks mounted`);
  assert.ok(s.host.cost.looked / 10 <= 2_000, `${s.host.cost.looked / 10} agents looked at per change`);
  assert.equal(s.drawn.rows, 0);
});

test("row-costs-nothing: a new reading of the queue draws only the rows whose messages changed", async (t) => {
  const s = await sidebar(t, many());
  s.rows(ROWS);
  assert.equal(s.host.cost.hooks(), 0, "nothing waits: no agent hook is mounted");
  s.publish([message("m1", "a3"), message("m2", "a4")]);
  s.drawn.rows = 0;
  s.publish([message("m1", "a3"), message("m2", "a4")]);
  assert.equal(s.drawn.rows, 0);
  s.publish([message("m1", "a3"), message("m2", "a4"), message("m3", "a4")]);
  assert.equal(s.drawn.rows, 1);
  s.publish([]);
  assert.equal(s.shown.size, 0);
  assert.equal(s.host.cost.hooks(), 0);
});

test("row badge: messages follow their session, closed ones included", async (t) => {
  const s = await sidebar(t, [{ id: "a", workspaceId: "w1", status: "idle" }, { id: "b", workspaceId: "w2", status: "closed" }, { id: "c", workspaceId: "w3", status: "idle" }]);
  s.rows(["w1", "w2", "w3"]);
  s.publish([message("m1", "a"), message("m2", "b")]);
  assert.deepEqual([...s.shown.keys()].sort(), ["w1", "w2"]);
  s.host.set(change(s.host.list, "a", { workspaceId: "w3" }));
  assert.deepEqual([...s.shown.keys()].sort(), ["w2", "w3"]);
  // The first row carries the one reading: when it leaves the screen the next one takes over.
  s.rows(["w2", "w3"]);
  s.host.set(s.host.list.filter((agent) => agent.id !== "b"));
  assert.deepEqual([...s.shown.keys()], ["w3"]);
  s.publish([]);
  assert.equal(s.shown.size, 0);
});
