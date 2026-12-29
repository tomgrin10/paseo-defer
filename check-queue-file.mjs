/** `unreadable-queue-is-not-empty`: a queue file Defer can't read is kept as it is, and nothing is saved over it. */
import { build } from "esbuild";
import { instantiateBundle } from "./check-lib.mjs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const home = await mkdtemp(join(tmpdir(), "defer-queue-file-"));
const directory = join(home, "plugin-data", "defer"); const file = join(directory, "queue.json");
const previousHome = process.env.PASEO_HOME; process.env.PASEO_HOME = home;
const console_ = { log: console.log, error: console.error }; const logs = [];
console.log = () => {}; console.error = (...args) => logs.push(args.join(" "));
const bundle = async (entry, plugins = []) => instantiateBundle((await build({ entryPoints: [entry], bundle: true, write: false, format: "cjs", platform: "node", external: ["zod"], plugins })).outputFiles[0].text, require);
const item = (id, patch = {}) => ({ id, agentId: "agent", text: `Private text ${id}`, trigger: { kind: "at", iso: "2026-10-11T01:00:00.000Z" }, dueAt: "2026-10-11T01:00:00.000Z", anchorResetsAt: null, createdAt: "2026-10-11T00:00:00.000Z", state: "pending", settledAt: null, error: null, ...patch });
const saved = items => JSON.stringify({ version: 1, items });
const good = saved([item("one"), item("two")]);
const failures = [];
const check = async (name, run) => { try { await run(); } catch (error) { failures.push(`${name}: ${error.message}`); } };

try {
  await mkdir(directory, { recursive: true });
  const { store } = await bundle("server/store.ts");
  await check("no file yet", async () => { assert.deepEqual(await store.list(), []); await store.add(item("first")); assert.equal((await store.list()).length, 1); });

  const broken = [
    ["cut off", good.slice(0, -20)],
    ["empty", ""],
    ["a message this version can't read", saved([item("one"), { ...item("two"), trigger: { kind: "from a newer version" } }])],
    ["a newer format", JSON.stringify({ version: 2, items: [] })],
  ];
  const writes = {
    add: () => store.add(item("new")), update: () => store.update("one", { text: "x" }), updatePending: () => store.updatePending("one", { text: "x" }),
    removeIdle: () => store.removeIdle("one"), removeSettled: () => store.removeSettled(), recoverInterrupted: () => store.recoverInterrupted(),
  };
  for (const [name, content] of broken) await check(name, async () => {
    await writeFile(file, good); await store.list(); await writeFile(file, content); logs.length = 0;
    await assert.rejects(store.list(), /queue\.json/, "reading refuses");
    for (const [method, write] of Object.entries(writes)) await assert.rejects(write(), /queue\.json/, `${method} refuses`);
    assert.equal(await readFile(file, "utf8"), content, "the file is kept byte for byte");
    assert.deepEqual(await readdir(directory), ["queue.json"], "nothing else is left behind");
    assert.equal(logs.length, 1, "the log says it once, not on every read"); assert.match(logs[0], /nothing is saved over it/);
    assert.ok(!logs[0].includes("Private text"), "never the message text");
    await writeFile(file, good); assert.equal((await store.list()).length, 2, "it works again once the file does");
    await writeFile(file, content); await assert.rejects(store.list()); assert.equal(logs.filter(l => l.includes("nothing is saved over it")).length, 2, "a new problem is logged again");
  });
  await check("can't be opened", async () => {
    await rm(file); await mkdir(file);
    await assert.rejects(store.add(item("new")), /queue\.json/); assert.deepEqual(await readdir(directory), ["queue.json"]);
    await rm(file, { recursive: true });
  });

  // The engine starts a label pass on every tick without waiting for it, so a refused read must not escape from it.
  await check("workspace labels", async () => {
    const { WorkspaceLabels } = await bundle("server/labels.ts"); let refuse = false;
    const labels = new WorkspaceLabels(directory, async () => { if (refuse) throw new Error("can't read queue.json"); return []; }, async () => { throw new Error("no connection expected"); });
    await labels.refresh(); refuse = true; await labels.refreshIfChanged(); assert.ok(labels.error);
    refuse = false; await labels.refreshIfChanged(); assert.equal(labels.error, null); await labels.stop();
  });

  // The real engine and store: it waits while the file is broken, then settles and sends what the file holds.
  await check("the engine", async () => {
    const world = { sent: [], breakAfterSend: false }; globalThis.__deferQueueFile = world;
    world.send = async (id, options) => { world.sent.push(JSON.stringify([id, options])); if (world.breakAfterSend) { world.breakAfterSend = false; await rename(file, `${file}.aside`); await writeFile(file, "{"); } };
    const daemon = `const w = globalThis.__deferQueueFile;
      export const readAgentStates = async () => new Map([["agent", "idle"]]);
      export const withAuthenticatedDaemon = async work => work({ sendMessage: (id, text, options) => w.send(options.messageId, options) });
      export const clearCaches = () => {}; export const fetchSessionResetsAt = async () => null; export const getProviderByAgentId = async () => "codex";`;
    let rounds = 0; const ticks = []; const realInterval = globalThis.setInterval; globalThis.setInterval = fn => { ticks.push(fn); return 0; };
    // The engine refreshes the labels as the last thing in every round, so that call says the round is over.
    const shared = { refreshLabels: async () => { rounds++; } }; world.lifecycle = shared;
    const round = async n => { const from = performance.now(); while (rounds < n) { if (performance.now() - from > 8e3) assert.fail(`round ${n} never ended`); await new Promise(r => setTimeout(r, 5)); } };
    const tick = async () => { const next = rounds + 1; ticks[0](); await round(next); };
    try {
      const during = saved([item("cut-short", { state: "sending" }), item("waiting")]);
      await writeFile(file, during.slice(0, -5)); logs.length = 0;
      await bundle("server/engine.ts", [{ name: "stubs", setup(b) {
        b.onResolve({ filter: /^(\.\/daemon|\.\.\/shared\/lifecycle)$/ }, a => ({ path: a.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, a => ({ contents: a.path === "./daemon" ? daemon : "export const lifecycle = globalThis.__deferQueueFile.lifecycle;", loader: "js" }));
      } }]);
      await round(1); await tick(); await tick();
      assert.equal(world.sent.length, 0); assert.equal(await readFile(file, "utf8"), during.slice(0, -5), "kept"); assert.equal(logs.length, 1, `one log line, got ${logs.length}`);
      await writeFile(file, during); await tick();
      const states = async () => Object.fromEntries(JSON.parse(await readFile(file, "utf8")).items.map(i => [i.id, i.state]));
      assert.deepEqual(await states(), { "cut-short": "failed", waiting: "sent" }, "the interrupted message settles and the waiting one goes out");
      // The file breaks between a send and saving that it was sent: asked again with the identical request, not left "sending".
      await writeFile(file, saved([item("late")])); world.sent.length = 0; world.breakAfterSend = true;
      await tick(); await rename(`${file}.aside`, file); await tick();
      assert.deepEqual(await states(), { late: "sent" }); assert.equal(new Set(world.sent).size, 1, "every ask is the identical request, which Paseo delivers once");
    } finally { shared.teardown?.(); globalThis.setInterval = realInterval; delete globalThis.__deferQueueFile; }
  });
} finally {
  Object.assign(console, console_);
  if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
}
for (const failure of failures) console.error(`  ✗ ${failure}`);
if (failures.length) { console.error("Queue file check failed."); process.exit(1); }
console.log("  ✓ queue file: one that can't be read is kept and never saved over, is logged once, and works again when the file does");
