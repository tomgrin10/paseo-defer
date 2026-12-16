/**
 * `labels-only-on-change`: the engine ticks every 15 s, and each tick asks for
 * a label pass. With the waiting set unchanged, N ticks must open no daemon
 * connection and send no `setWorkspaceLabel`: a pass used to open one
 * connection to place every waiting agent and another per workspace to
 * re-send labels it had already assigned (each a workspace update broadcast
 * to every client), several times a minute for as long as anything waited.
 *
 * Also guarded: an explicit pass (a queue write) re-sends nothing already
 * acknowledged; a new waiting agent, a cancelled one and a workspace move
 * found by the slow re-place still label correctly; a pass runs over the
 * authenticated host API when it can assign labels, opening no connection;
 * and the server wires the engine tick and the labels to exactly those.
 */
import { build } from "esbuild";
import { instantiateBundle } from "./check-lib.mjs";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const failures = [];
const check = (condition, description) => {
  if (!condition) failures.push(description);
};
const nodeRequire = createRequire(import.meta.url);
const bundle = async (entry, require = nodeRequire) => {
  const built = await build({ entryPoints: [entry], bundle: true, write: false, format: "cjs", platform: "node", logLevel: "silent" });
  return instantiateBundle(built.outputFiles[0].text, require);
};

const directory = await mkdtemp(join(tmpdir(), "defer-label-churn-"));
try {
  const { WorkspaceLabels, REPLACE_MS } = await bundle("server/labels.ts");
  const world = {
    items: [
      { id: "1", agentId: "agent-a", state: "pending" },
      { id: "2", agentId: "agent-b", state: "pending" },
    ],
    agents: new Map([["agent-a", "ws-1"], ["agent-b", "ws-2"], ["agent-c", "ws-3"]]),
    connects: 0,
    calls: [],
  };
  const client = {
    close: async () => {},
    fetchAgent: async (id) => ({ agent: { workspaceId: world.agents.get(id) } }),
    setWorkspaceLabel: async (input) => {
      world.calls.push(structuredClone(input));
    },
  };
  const labels = new WorkspaceLabels(directory, async () => world.items, async (work) => {
    world.connects += 1;
    return work(client);
  });
  // The engine's tick. A manager without a change-only pass is the old tick.
  const tick = (now) => (typeof labels.refreshIfChanged === "function" ? labels.refreshIfChanged(now) : labels.refresh());
  const reset = () => {
    world.connects = 0;
    world.calls = [];
  };

  await labels.refresh();
  check(labels.error === null, `the first pass succeeds (${labels.error})`);
  check(
    JSON.stringify(world.calls.map((c) => [c.workspaceId, c.assigned]).sort()) === JSON.stringify([["ws-1", true], ["ws-2", true]]),
    `the first pass labels both workspaces (got ${JSON.stringify(world.calls)})`,
  );

  reset();
  for (let i = 0; i < 40; i++) await tick(Date.now());
  check(world.connects === 0, `40 ticks with an unchanged waiting set open no connection (opened ${world.connects})`);
  check(world.calls.length === 0, `40 ticks with an unchanged waiting set send no label (sent ${world.calls.length})`);

  reset();
  await labels.refresh();
  check(world.calls.length === 0, `an explicit pass re-sends no label already acknowledged (sent ${JSON.stringify(world.calls)})`);

  // A new waiting agent: the next tick labels only its workspace.
  world.items.push({ id: "3", agentId: "agent-c", state: "pending" });
  reset();
  await tick(Date.now());
  check(
    JSON.stringify(world.calls.map((c) => [c.workspaceId, c.assigned])) === JSON.stringify([["ws-3", true]]),
    `a new waiting agent's workspace is labelled on the next tick, and only it (got ${JSON.stringify(world.calls)})`,
  );

  // A cancelled message: its workspace loses the label on the next tick.
  world.items = world.items.filter((item) => item.id !== "2");
  reset();
  await tick(Date.now());
  check(
    JSON.stringify(world.calls.map((c) => [c.workspaceId, c.assigned])) === JSON.stringify([["ws-2", false]]),
    `a session with nothing left waiting loses its label on the next tick (got ${JSON.stringify(world.calls)})`,
  );
  reset();
  for (let i = 0; i < 10; i++) await tick(Date.now());
  check(world.connects === 0 && world.calls.length === 0, "and the ticks after it are quiet again");

  // A move without any queue change is found by the slow re-place.
  world.agents.set("agent-a", "ws-4");
  reset();
  await tick(Date.now());
  check(world.calls.length === 0, "a move is not looked for on every tick");
  if (typeof REPLACE_MS === "number") {
    await tick(Date.now() + REPLACE_MS + 1);
    const moved = world.calls.map((c) => [c.workspaceId, c.assigned]);
    check(
      moved.some(([w, a]) => w === "ws-4" && a) && moved.some(([w, a]) => w === "ws-1" && !a),
      `after REPLACE_MS a moved session's label follows it (got ${JSON.stringify(moved)})`,
    );
  } else {
    check(false, "REPLACE_MS is exported so moves are re-checked on a slow clock");
  }
  await labels.stop();

  // The authenticated host API: a label pass opens no connection of its own.
  let constructed = 0;
  const fakeClientModule = {
    DaemonClient: class {
      constructor() {
        constructed += 1;
      }
      async connect() {}
      async close() {}
      async setWorkspaceLabel() {}
    },
  };
  const daemon = await bundle("server/daemon.ts", (id) =>
    id === "@getpaseo/client/internal/daemon-client" ? fakeClientModule : nodeRequire(id),
  );
  check(typeof daemon.withLabelDaemon === "function", "server/daemon.ts offers withLabelDaemon");
  if (typeof daemon.withLabelDaemon === "function") {
    const assigned = [];
    const paseo = {
      agents: { list: async () => ({ entries: [] }), ref: () => ({ refresh: async () => null, send: async () => undefined }) },
      providers: { listUsage: async () => ({ providers: [] }) },
      workspaces: { ref: (id) => ({ setLabel: async (name, options) => assigned.push([id, name, options.assigned]) }) },
    };
    daemon.rememberPaseo(paseo);
    await daemon.withLabelDaemon((c) => c.setWorkspaceLabel({ workspaceId: "ws-1", label: { name: "Deferred", color: "blue" }, assigned: true }));
    check(constructed === 0, `with the host API remembered, a label opens no connection (opened ${constructed})`);
    check(JSON.stringify(assigned) === JSON.stringify([["ws-1", "Deferred", true]]), `the label goes through the host's workspace handle (got ${JSON.stringify(assigned)})`);
    daemon.releasePaseo();
    process.env.PASEO_DAEMON_URL = "ws://127.0.0.1:1/ws";
    process.env.PASEO_PASSWORD = "invented-password";
    await daemon.withLabelDaemon(async () => undefined);
    check(constructed === 1, "before any handler or hook, the direct connection is the fallback");
  }

  // Wiring: the engine's tick is the change-only pass, over the label daemon.
  const server = await readFile("index.server.ts", "utf8");
  check(/lifecycle\.refreshLabels\s*=\s*\(\)\s*=>\s*labels\.refreshIfChanged\(\)/.test(server), "the engine tick calls labels.refreshIfChanged()");
  check(/new WorkspaceLabels\(.*withLabelDaemon\)/.test(server), "labels connect through withLabelDaemon");
} catch (error) {
  failures.push(`check crashed: ${error?.stack ?? error}`);
} finally {
  await rm(directory, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`check-label-churn: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("  ✓ label churn: unchanged waiting set ticks quietly; changes, cancels and moves still label; host API first");
process.exit(0);
