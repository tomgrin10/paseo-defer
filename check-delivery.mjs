import { build } from "esbuild";
import { instantiateBundle } from "./check-lib.mjs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const world = { items: [], states: new Map([["agent", "idle"]]), sent: [], fail: false, beforeClaim: null, lifecycle: { teardown: null } };
globalThis.__deferDelivery = world;
const stubs = {
  "./store": `export const store = {
    list: async () => [], recoverInterrupted: async () => 0,
    update: async (id, patch) => { const item = globalThis.__deferDelivery.items.find(i => i.id === id); if (!item) return null; Object.assign(item,patch); return structuredClone(item); },
    updatePending: async (id, patch) => { const w = globalThis.__deferDelivery; await w.beforeClaim?.(); const item = w.items.find(i => i.id === id); if (!item || item.state !== 'pending') return {item:null,reason:'settled'}; Object.assign(item,patch);return {item:structuredClone(item),reason:null}; }
  };`,
  "./daemon": `export const readAgentStates = async (client, wanted) => { globalThis.__deferDelivery.wanted = wanted; return globalThis.__deferDelivery.states; };
    export const withAuthenticatedDaemon = async work => work({sendMessage:async (agentId,text,options) => {const w=globalThis.__deferDelivery;if(w.paseo)return w.paseo(text,options);w.sent.push({agentId,text,options});if(w.fail)throw new Error(w.fail===true?'send failed':w.fail);}});
    export const clearCaches = () => {}; export const fetchSessionResetsAt = async () => null; export const getProviderByAgentId = async () => 'codex';`,
  "../shared/lifecycle": `export const lifecycle=globalThis.__deferDelivery.lifecycle;`,
};
const built = await build({ entryPoints: ["server/engine.ts"], bundle: true, write: false, format: "cjs", platform: "node", plugins: [{ name: "delivery-stubs", setup(b) {
  b.onResolve({filter:/^(\.\/(store|daemon)|\.\.\/shared\/lifecycle)$/}, args => ({path:args.path,namespace:"stub"}));
  b.onLoad({filter:/.*/,namespace:"stub"}, args => ({contents:stubs[args.path],loader:"js"}));
} }] });
const engine = instantiateBundle(built.outputFiles[0].text, require);
await new Promise(resolve => setImmediate(resolve));
function fixture(trigger = {kind:"after",ms:3600000}) {
  const item = {id:"delivery-id",agentId:"agent",text:"Keep my original text",trigger,createdAt:"2026-10-11T00:00:00.000Z",dueAt:"2026-10-11T01:00:00.000Z",anchorResetsAt:null,state:"pending",settledAt:null,error:null};
  world.items=[item];world.sent=[];world.fail=false;world.beforeClaim=null;world.states.set("agent","idle");return item;
}
try {
  for (const trigger of [{kind:"after",ms:3600000},{kind:"at",iso:"2026-10-11T01:00:00.000Z"},{kind:"sessionReset"}]) {
    const item=fixture(trigger);if(trigger.kind==='sessionReset')item.anchorResetsAt=item.dueAt;
    await engine.deliver([structuredClone(item)]);assert.equal(item.state,"sent");assert.equal(world.sent.length,1);
    const sent=world.sent[0];assert.equal(sent.text,"Keep my original text");assert.equal(sent.options.messageId,item.id);
    assert.equal(sent.options.attachments[0].type,"text");assert.equal(sent.options.attachments[0].contextKind,"paseo-defer");
    const metadata=JSON.parse(sent.options.attachments[0].text);
    assert.equal(metadata.deferredAt,item.createdAt);assert.equal(metadata.scheduledFor,item.dueAt);assert.deepEqual(metadata.trigger,trigger);
    assert.equal(metadata.usageWindowResetsAt,item.anchorResetsAt);assert.ok(Number.isFinite(Date.parse(metadata.sentAt)));assert.ok(metadata.waitedMs>=0);assert.ok(metadata.lateByMs>=0);
  }
  const cancelled=fixture();world.beforeClaim=()=>{cancelled.state="cancelled";};await engine.deliver([structuredClone(cancelled)]);assert.equal(world.sent.length,0);assert.equal(cancelled.state,"cancelled");
  const moved=fixture();const stale=structuredClone(moved);world.beforeClaim=()=>{moved.dueAt="2099-01-01T00:00:00.000Z";};await engine.deliver([stale]);assert.equal(world.sent.length,0);assert.equal(moved.state,"pending");
  const edited=fixture();world.beforeClaim=()=>{edited.text="Edited text wins";};await engine.deliver([structuredClone(edited)]);assert.equal(world.sent[0].text,"Edited text wins");
  const busy=fixture();world.states.set("agent","running");await engine.deliver([structuredClone(busy)]);assert.equal(world.sent.length,0);assert.equal(busy.state,"pending");
  for (const settled of ["error","closed"]) { const item=fixture();world.states.set("agent",settled);await engine.deliver([structuredClone(item)]);assert.equal(world.sent.length,1,settled+" session receives the message");assert.equal(item.state,"sent"); }
  const asked=fixture();await engine.deliver([structuredClone(asked)]);assert.deepEqual(world.wanted,["agent"]);
  const unknown=fixture();world.states.set("agent","unknown");await engine.deliver([structuredClone(unknown)]);assert.equal(world.sent.length,0);assert.equal(unknown.state,"pending");
  const gone=fixture();world.states.delete("agent");await engine.deliver([structuredClone(gone)]);assert.equal(gone.state,"failed");assert.equal(gone.error,"The target session is gone.");
  const failed=fixture();world.fail=true;await engine.deliver([structuredClone(failed)]);assert.equal(failed.state,"failed");
  for (const wording of ["Unknown agent 'agent'","Agent not found: agent","Agent agent is archived"]) {
    const vanished=fixture();world.fail=wording;await engine.deliver([structuredClone(vanished)]);
    assert.equal(vanished.state,"failed");assert.equal(vanished.error,"The target session is gone.",`"${wording}" settles with the one plain reason`);
  }
  // Two messages due together, and a turn a person starts first: Paseo's own rules (0.22.4), or a host from before 0.18.2.
  for (const queues of [true,false]) for (const person of [false,true]) {
    const first=fixture();const second={...structuredClone(first),id:"second-id",text:"The second one"};world.items.push(second);
    let turn=null;const waiting=[],arrived=[],lost=[];
    const next=()=>{if(turn===null&&waiting.length)turn=waiting.shift();};const end=()=>{arrived.push(turn);turn=null;next();};
    world.paseo=async(text,options)=>{
      if(options.activeTurnBehavior==="queue"){if(!queues)throw new Error("Update the Paseo host to queue a message behind a running turn without an agent sender.");waiting.push(text);next();return;}
      if(turn!==null)lost.push(turn);turn=text;};
    if(person&&queues)world.beforeClaim=()=>{turn??="Please check the invoices";};
    for(let pass=0;pass<4;pass++){world.states.set("agent",turn===null?"idle":"running");await engine.deliver(world.items.filter(i=>i.state==="pending").map(i=>structuredClone(i)));if(turn!==null)end();}
    while(turn!==null)end();
    assert.deepEqual(lost,[],"no turn is replaced");
    assert.deepEqual(arrived,[...(person&&queues?["Please check the invoices"]:[]),first.text,second.text],"every message arrives once, in order");
    world.paseo=null;
  }
  // `unconfirmed-is-not-failed`: a lost answer keeps the message `sending`; asking again uses the identical request, during a turn too.
  const quiet=console.error;console.error=()=>{};
  try {
    const uncertain=fixture();const other={...structuredClone(uncertain),id:"second-id",text:"The second one"};world.items.push(other);const asked=[];let lost=true;
    world.paseo=async(text,options)=>{asked.push(JSON.stringify([text,options]));if(lost)throw new Error("Timed out waiting for the daemon");};
    await engine.deliver([structuredClone(uncertain),structuredClone(other)]);
    assert.equal(uncertain.state,"sending","it may have arrived, so it has not failed");assert.equal(other.state,"pending","a later message keeps its place");assert.equal(asked.length,1);
    lost=false;world.states.set("agent","running");await new Promise(r=>setTimeout(r,5));await engine.deliver([structuredClone(uncertain),structuredClone(other)]);
    assert.equal(uncertain.state,"sent");assert.equal(other.state,"pending");assert.equal(asked.length,2);assert.equal(asked[0],asked[1],"the identical request, its send time included");
    // A host without the queue would replace the running turn with a plain message, so it is asked only when the turn ends.
    const old=fixture();const plain=[];lost=true;
    world.paseo=async(_text,options)=>{if(options.activeTurnBehavior)throw new Error("Update the Paseo host to queue a message behind a running turn without an agent sender.");plain.push(1);if(lost)throw new Error("Daemon client closed");};
    await engine.deliver([structuredClone(old)]);assert.equal(plain.length,1);world.states.set("agent","running");await engine.deliver([structuredClone(old)]);assert.equal(plain.length,1);assert.equal(old.state,"sending");
    lost=false;world.states.set("agent","idle");await engine.deliver([structuredClone(old)]);assert.equal(plain.length,2);assert.equal(old.state,"sent");
    const unknowable=fixture();world.paseo=async()=>{throw new Error("agent_request_outcome_unknown");};await engine.deliver([structuredClone(unknowable)]);assert.equal(unknowable.state,"failed");assert.match(unknowable.error,/may have arrived/);
  } finally { console.error=quiet;world.paseo=null; }
  console.log("  ✓ delivery: original text plus deferral metadata for every trigger, cancellation and reschedule races, fresh text, busy-session wait, per-agent lookups for due items, an unanswered lookup that waits, a gone session, messages due together or behind a starting turn all arriving, and failed-send settlement");
} finally { await world.lifecycle.teardown?.(); delete globalThis.__deferDelivery; }

// settleGoneTarget: only a session the daemon confirms gone settles, and only that session's waiting messages.
{
  const w = { items: [], gone: new Map() };
  globalThis.__deferGone = w;
  const goneStubs = {
    "./store": `export const store = { list: async () => structuredClone(globalThis.__deferGone.items),
      updatePending: async (id, patch) => { const item = globalThis.__deferGone.items.find(i => i.id === id); if (!item || item.state !== 'pending') return {item:null,reason:'settled'}; Object.assign(item, patch); return {item:structuredClone(item),reason:null}; } };`,
    "./daemon": `export const isAgentGone = async id => { const g = globalThis.__deferGone.gone.get(id); if (g === undefined) throw new Error('could not ask'); return g; };`,
  };
  const goneBuild = await build({ entryPoints: ["server/settle-gone.ts"], bundle: true, write: false, format: "cjs", platform: "node", plugins: [{ name: "gone-stubs", setup(b) {
    b.onResolve({filter:/^\.\/(store|daemon)$/}, args => ({path:args.path,namespace:"stub"}));
    b.onLoad({filter:/.*/,namespace:"stub"}, args => ({contents:goneStubs[args.path],loader:"js"}));
  } }] });
  const { settleGoneTarget } = instantiateBundle(goneBuild.outputFiles[0].text, require);
  const row = (id, agentId, state = "pending") => ({ id, agentId, state, error: null, settledAt: null });
  w.items = [row("a1", "removed-agent"), row("a2", "removed-agent"), row("a3", "removed-agent", "sent"), row("b1", "other-agent")];
  w.gone.set("removed-agent", true).set("other-agent", false);
  const log = console.log; console.log = () => {};
  try {
    assert.equal(await settleGoneTarget("removed-agent"), true);
    assert.deepEqual(w.items.map(i => i.state), ["failed", "failed", "sent", "pending"]);
    assert.ok(w.items.slice(0, 2).every(i => i.error === "The target session is gone." && i.settledAt));
    assert.equal(await settleGoneTarget("other-agent"), false, "a session that still exists keeps its messages");
    assert.equal(w.items[3].state, "pending");
    await assert.rejects(settleGoneTarget("unanswered-agent"), "a lookup that can't answer throws, so the caller backs off");
  } finally { console.log = log; delete globalThis.__deferGone; }
  console.log("  ✓ gone target: settles only a confirmed-gone session's waiting messages, with one plain reason");
}

const isolatedHome = await mkdtemp(join(tmpdir(), "defer-delete-check-"));
const previousHome = process.env.PASEO_HOME;
process.env.PASEO_HOME = isolatedHome;
try {
  const compiled = await build({ entryPoints: ["server/store.ts"], bundle: true, write: false, format: "cjs", platform: "node", external: ["zod"] });
  const { store } = instantiateBundle(compiled.outputFiles[0].text, require);
  const base = { ...fixture(), state: "pending" };
  await store.add({ ...base, id: "waiting" }); await store.add({ ...base, id: "sending", state: "sending" }); await store.add({ ...base, id: "failed", state: "failed" });
  assert.equal(await store.removeIdle("sending"), false);
  assert.equal(await store.removeIdle("waiting"), true);
  assert.equal((await store.updatePending("waiting", { state: "sending" })).reason, "missing");
  assert.equal(await store.removeIdle("failed"), true);
  assert.equal(await store.removeIdle("waiting"), true);
  assert.deepEqual((await store.list()).map(item => item.id), ["sending"]);
  console.log("  ✓ timeline delete: atomic cancellation, failed-item cleanup, sending protection, repeat deletion and isolation");
} finally {
  if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
  await rm(isolatedHome, { recursive: true, force: true });
}
