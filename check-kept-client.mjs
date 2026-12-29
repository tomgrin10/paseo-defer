/**
 * `never-keep-a-calls-client`: on Paseo 0.23 an RPC's `context.paseo` is closed when its handler returns. Runs the real
 * server entry, engine and queue against a modelled host (0.22.4, 0.23.0), with only an RPC call and no turn.
 */
import { build } from "esbuild";
import { instantiateBundle } from "./check-lib.mjs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const CLOSED = "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";
const built = await build({ entryPoints: ["index.server.ts"], bundle: true, write: false, format: "cjs", platform: "node", external: ["zod", "@getpaseo/*"], logLevel: "silent" });
const until = async (ready, what) => { const from = performance.now(); while (performance.now() - from < 8e3) { if (await ready()) return; await new Promise(r => setTimeout(r, 5)); } assert.fail(`never happened: ${what}`); };

/**
 * o.scoped: 0.23.0 (an RPC's client closes with its handler; `server.paseo` stays). Otherwise 0.22.4: one client.
 * o.agent: "hidden" = in a workspace without a project, which Paseo keeps from a plugin's own client and shows to a
 *   connection that declares `projectless_workspaces`; "gone" = nobody knows it.
 * o.direct: whether the plugin's own connection can sign in.
 * o.cutSend(n): the nth send reaches the daemon, but its answer never comes back. `w.cut` does the same while it is true.
 */
async function host(o) {
  const home = await mkdtemp(join(tmpdir(), "defer-kept-"));
  const saved = { home: process.env.PASEO_HOME, url: process.env.PASEO_DAEMON_URL };
  process.env.PASEO_HOME = home; process.env.PASEO_DAEMON_URL = "ws://127.0.0.1:1/ws";
  const queueFile = join(home, "plugin-data", "defer", "queue.json");
  await mkdir(join(home, "plugin-data", "defer"), { recursive: true });
  await writeFile(queueFile, JSON.stringify({ version: 1, items: o.items ?? [] }));
  const w = { arrived: [], attempts: [], rows: [], direct: 0, lookups: 0, status: "idle", cut: Boolean(o.cut), late: 0 };
  // Paseo keeps a receipt per message id: the same request again is answered as done, another one under that id is refused.
  const receipts = new Map();
  const daemonSend = (agentId, text, options, via) => {
    const request = JSON.stringify({ agentId, text, options });
    w.attempts.push({ via, request, messageId: options.messageId });
    const known = receipts.get(options.messageId);
    if (known !== undefined && known !== request) throw new Error("agent_request_key_conflict");
    if (o.refuse) throw new Error(o.refuse);
    if (known === undefined) { receipts.set(options.messageId, request); w.arrived.push(text); }
    if (w.cut || o.cutSend?.(w.attempts.length)) throw new Error(o.cutMessage ?? CLOSED);
    return {};
  };
  const agents = sees => ({ entries: !sees ? [] : [{ agent: { id: "agent", provider: "codex", status: w.status, workspaceId: "ws" } }] });
  const api = (via, open = () => true) => {
    const guard = fn => async (...args) => { if (!open()) { w.late++; throw new Error(CLOSED); } await new Promise(r => setImmediate(r)); if (!open()) { w.late++; throw new Error(CLOSED); } return fn(...args); };
    return {
      agents: { list: guard(() => agents(!o.agent)), ref: id => ({
        refresh: guard(() => (o.agent ? null : { agent: { id, status: w.status, provider: "codex", workspaceId: "ws" } })),
        send: guard((text, options) => daemonSend(id, text, options, via)),
        timeline: { append: guard(row => { w.rows.push({ via, row }); }) },
      }) },
      providers: { listUsage: guard(() => ({ providers: [] })) },
      workspaces: { ref: () => ({ setLabel: guard(() => undefined) }) },
    };
  };
  class DaemonClient {
    constructor(options) { this.sees = o.agent === undefined || (o.agent === "hidden" && options.capabilities?.projectless_workspaces === true); }
    async connect() { w.direct++; if (!o.direct) throw new Error("Password required"); }
    async close() {}
    async fetchAgents() { return agents(this.sees); }
    async fetchAgent(id) { w.lookups++; return !this.sees ? null : { agent: { id, status: w.status, provider: "codex", workspaceId: "ws" } }; }
    async listProviderUsage() { return { providers: [] }; }
    async setWorkspaceLabel() {}
    async sendMessage(id, text, options) { return daemonSend(id, text, options, "direct"); }
  }
  // The engine's 15 s timer, turned by hand.
  const real = { setInterval: globalThis.setInterval, now: Date.now }; const ticks = []; let ahead = 0;
  globalThis.setInterval = (fn, ms) => { if (ms === 15_000) { ticks.push(fn); return 0; } return real.setInterval(fn, ms); };
  Date.now = () => real.now() + ahead;
  const log = { log: console.log, error: console.error }; console.log = () => {}; console.error = () => {};
  const handlers = new Map(); const events = new Map(); const permanent = api("permanent");
  const server = {
    handle: (contract, fn) => { handlers.set(contract.name, fn); return () => {}; },
    on: (name, fn) => { events.set(name, fn); return () => {}; }, before: () => () => {}, addHook: () => () => {},
    registerSettings: () => ({ read: async () => ({ status: "ready", values: {}, revision: "1" }), get: async () => ({}), onChange: () => () => {}, subscribe: () => () => {} }),
    ...(o.scoped ? { paseo: permanent } : {}),
    ...(o.scoped && o.noServerPaseo ? { paseo: undefined } : {}),
  };
  const module = instantiateBundle(built.outputFiles[0].text, id => {
    if (id === "@getpaseo/client/internal/daemon-client") return { DaemonClient };
    return require(id);
  });
  const cleanup = await module.default(server);
  return {
    w,
    items: async () => JSON.parse(await readFile(queueFile, "utf8")).items,
    async rpc(name, input) {
      let open = true;
      const paseo = o.scoped ? api("call", () => open) : permanent;
      try { return await handlers.get(name)(input, { paseo }); } finally { open = false; }
    },
    turnEnded: () => events.get("agent.turn_ended")({}, { paseo: permanent }),
    /** Moves the clock, then turns the engine until `ready`: a round still running skips a turn, however slow the machine is. */
    async tick(ms, ready, what) { ahead += ms; await until(async () => { if (await ready()) return true; for (const fn of ticks) fn(); }, what); },
    async stop() {
      await cleanup(); globalThis.setInterval = real.setInterval; Date.now = real.now; Object.assign(console, log);
      for (const [key, value] of [["PASEO_HOME", saved.home], ["PASEO_DAEMON_URL", saved.url]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      await rm(home, { recursive: true, force: true });
    },
  };
}
const text = "Continue with the report";
const failures = [];
async function scenario(name, o, run) {
  const h = await host(o);
  try { await run(h, h.w); } catch (error) { failures.push(`${name}: ${error.message}`); } finally { await h.stop(); }
}
const create = h => h.rpc("defer.create", { agentId: "agent", text, trigger: { kind: "after", ms: 60_000 } });
const state = async h => (await h.items())[0].state;

for (const [version, o] of [["0.23.0", { scoped: true }], ["0.23.0 without server.paseo", { scoped: true, noServerPaseo: true, direct: true }], ["0.22.4", { direct: true }]]) {
  await scenario(`${version}: due with only an RPC before it`, o, async (h, w) => {
    await create(h); await h.rpc("defer.list", {}); await h.tick(61_000, async () => (await state(h)) === "sent", "the message is sent");
    assert.deepEqual(w.arrived, [text]);
    assert.equal(w.late, 0, "a client is never used after its call returned");
  });
}
await scenario("0.22.4, no password for a connection of its own: a turn hook lends the client", {}, async (h, w) => {
  await create(h);
  assert.ok((await h.rpc("defer.sessions", {})).sessions.length === 1, "an RPC still reads through its own client");
  assert.ok(w.rows.length > 0, "and writes the chat row before it returns");
  await h.turnEnded(); await h.tick(61_000, async () => (await state(h)) === "sent", "the message is sent");
  assert.deepEqual(w.arrived, [text]);
});
await scenario("chat rows on 0.23.0 follow the message with no turn", { scoped: true }, async (h, w) => {
  await create(h); await h.tick(61_000, () => w.rows.at(-1)?.row.data.state === "settled", "the row settles");
});

for (const [version, scoped] of [["0.23.0", true], ["0.22.4", false]]) {
  await scenario(`${version}: an agent in a workspace without a project`, { scoped, direct: true, agent: "hidden" }, async (h, w) => {
    await h.turnEnded(); await create(h);
    await h.tick(61_000, async () => ["sent", "failed"].includes(await state(h)), "the message settles");
    assert.equal(await state(h), "sent", `not "${(await h.items())[0].error}"`); assert.deepEqual(w.arrived, [text]);
  });
  await scenario(`${version}: the same, and no connection that could see it`, { scoped, agent: "hidden" }, async (h, w) => {
    await h.turnEnded(); await create(h); const before = w.direct;
    await h.tick(61_000, () => w.direct >= before + 3, "it keeps looking");
    assert.equal(await state(h), "pending", "it waits: nobody said the session is gone"); assert.deepEqual(w.arrived, []);
  });
  await scenario(`${version}: a session that is really gone`, { scoped, direct: true, agent: "gone" }, async (h, w) => {
    await h.turnEnded(); await create(h);
    await h.tick(61_000, async () => (await state(h)) === "failed", "it fails");
    assert.equal((await h.items())[0].error, "The target session is gone."); assert.deepEqual(w.arrived, []);
  });
}
await scenario("a reset message to an agent the host client can't see", { scoped: true, direct: true, agent: "hidden" }, async (h, w) => {
  await h.rpc("defer.create", { agentId: "agent", text, trigger: { kind: "sessionReset" } });
  await h.rpc("defer.list", { agentId: "agent" }); await h.rpc("defer.list", { agentId: "agent" });
  assert.equal(await state(h), "pending"); assert.ok(w.lookups <= 3, `the provider is not looked up on every poll (${w.lookups})`);
});

for (const [name, cut] of [["the client closes", {}], ["the wait times out", { cutMessage: "Timeout waiting for message" }], ["the socket drops", { cutMessage: "Transport closed" }]]) {
  await scenario(`answer lost (${name}), own connection works`, { scoped: true, direct: true, ...cut, cutSend: n => n === 1 }, async (h, w) => {
    await create(h); await h.tick(61_000, async () => (await state(h)) === "sent", "the message is confirmed");
    assert.deepEqual(w.arrived, [text], "it arrives once"); assert.equal(w.attempts.length, 2);
    assert.equal(w.attempts[0].request, w.attempts[1].request, "asked again with the identical request, which Paseo answers as done");
  });
  await scenario(`answer lost (${name}), no other connection`, { scoped: true, ...cut, cut: true }, async (h, w) => {
    await create(h); await h.tick(61_000, () => w.attempts.length >= 1, "a first send");
    // A second ask is made only after the first answer was judged, so by then the state is final.
    w.status = "running"; await h.tick(15_000, () => w.attempts.length >= 2, "asked again, also while a turn runs");
    assert.equal(await state(h), "sending", "not failed: it may have arrived");
    w.cut = false; await h.tick(15_000, async () => (await state(h)) === "sent", "a later round confirms it");
    assert.deepEqual(w.arrived, [text], "it arrives once");
    assert.equal(new Set(w.attempts.map(a => a.request)).size, 1, "every ask is the identical request");
  });
}
await scenario("never confirmed", { scoped: true, cut: true }, async (h, w) => {
  await create(h); await h.tick(61_000, () => w.attempts.length >= 2, "asked again"); assert.equal(await state(h), "sending");
  await h.tick(3_600_000, async () => (await state(h)) === "failed", "it gives up after an hour");
  assert.match((await h.items())[0].error, /may have arrived/); assert.deepEqual(w.arrived, [text]);
});
await scenario("a refusal is an answer", { scoped: true, direct: true, refuse: "The queue is full" }, async (h, w) => {
  await create(h); await h.tick(61_000, async () => (await state(h)) === "failed", "it fails");
  assert.equal((await h.items())[0].error, "The queue is full"); assert.deepEqual(w.arrived, []);
});

for (const failure of failures) console.error(`  ✗ ${failure}`);
if (failures.length) { console.error("Kept client check failed."); process.exit(1); }
console.log("  ✓ kept client: messages go out on 0.22.4 and 0.23.0 with no turn, no client outlives its call, and a send whose answer is lost is confirmed, never repeated or called failed");
process.exit(0);
