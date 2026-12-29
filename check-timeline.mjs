import { build } from "esbuild";
import { instantiateBundle } from "./check-lib.mjs";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const built = await build({ entryPoints: ["server/timeline.ts"], bundle: true, write: false, format: "cjs", platform: "node", external: ["zod"] });
const { DeferredTimeline } = instantiateBundle(built.outputFiles[0].text, require);
const directory = await mkdtemp(join(tmpdir(), "defer-timeline-check-"));
const managers = [];
function fixture(name) {
  const path = join(directory, name);
  const world = { items: [{ id: "one", agentId: "agent", text: "Review this change", trigger: { kind: "after", ms: 3600000 }, createdAt: "2026-10-11T10:00:00.000Z", dueAt: "2026-10-11T11:00:00.000Z", state: "pending" }], calls: [], beforeAppend: null, fail: false };
  const api = { agents: { ref: agentId => ({ timeline: { append: async row => {
    assert.equal(agentId, "agent");
    assert.ok(JSON.parse(await readFile(join(path, "timeline-items.json"), "utf8")).rows.some(r => `deferred:${r.id}` === row.id));
    world.calls.push(structuredClone(row));
    await world.beforeAppend?.(row);
    if (world.fail) throw new Error("private daemon details");
  } } }) } };
  const manager = onTargetGone => { const m = new DeferredTimeline(path, async () => structuredClone(world.items), onTargetGone); managers.push(m); return m; };
  return { path, world, api, manager };
}
try {
  const f = fixture("lifecycle"); const manager = f.manager();
  await manager.use(f.api); assert.equal(manager.error, null);
  assert.equal(f.world.calls[0].kind, "deferred-message"); assert.equal(f.world.calls[0].data.text, "Review this change");
  await manager.refresh(); assert.equal(f.world.calls.length, 1, "unchanged polling must not append rows");
  f.world.items[0].text = "Edited"; f.world.items[0].dueAt = "2026-10-12T11:00:00.000Z";
  await manager.refresh(); assert.equal(f.world.calls.at(-1).data.text, "Edited"); assert.equal(f.world.calls.at(-1).data.dueAt, f.world.items[0].dueAt);
  f.world.items[0].state = "sending"; await manager.refresh(); assert.equal(f.world.calls.at(-1).data.state, "sending");
  f.world.items[0].state = "failed"; await manager.refresh(); assert.equal(f.world.calls.at(-1).data.state, "failed");
  f.world.items[0].state = "sent"; await manager.refresh(); assert.deepEqual(f.world.calls.at(-1).data, { state: "settled" });
  assert.equal(new Set(f.world.calls.map(row => row.id)).size, 1, "updates must reuse the same row");
  assert.deepEqual(JSON.parse(await readFile(join(f.path, "timeline-items.json"), "utf8")).rows, []);
  assert.equal((await stat(join(f.path, "timeline-items.json"))).mode & 0o777, 0o600);

  const reload = fixture("reload"); const first = reload.manager(); await first.use(reload.api); await first.stop();
  const second = reload.manager(); await second.use(reload.api); assert.equal(reload.world.calls.at(-1).data.state, "pending");
  reload.world.items = []; await second.refresh(); assert.deepEqual(reload.world.calls.at(-1).data, { state: "settled" });

  const gone = fixture("gone"); gone.world.items[0].agentId = "gone"; gone.world.items[0].state = "failed";
  await mkdir(gone.path, { recursive: true });
  await writeFile(join(gone.path, "timeline-items.json"), JSON.stringify({ version: 1, rows: [{ id: "one", agentId: "gone" }] }));
  let goneAttempts = 0;
  const goneApi = { agents: { ref: () => ({ timeline: { append: async () => { goneAttempts++; throw new Error("Unknown agent 'gone'"); } } }) } };
  const goneManager = gone.manager(); await goneManager.use(goneApi); await goneManager.refresh(); await goneManager.refresh();
  assert.deepEqual(JSON.parse(await readFile(join(gone.path, "timeline-items.json"), "utf8")).rows, []);
  assert.equal(goneManager.error, null); assert.ok(goneAttempts <= 1);

  // A *pending* message whose session the daemon no longer knows: the append throws "Unknown agent" from requireAgent.
  // It used to drop the row, re-add it on the next refresh (the message still waited) and append again, forever.
  const unknown = fixture("unknown-pending"); unknown.world.items[0].agentId = "removed-agent";
  let unknownAppends = 0; const asked = [];
  const unknownApi = { agents: { ref: id => ({ timeline: { append: async () => { unknownAppends++; throw new Error(`Unknown agent '${id}'`); } } }) } };
  const unknownManager = unknown.manager(async agentId => { asked.push(agentId); unknown.world.items[0].state = "failed"; return true; });
  await unknownManager.use(unknownApi);
  for (let i = 0; i < 5; i++) await unknownManager.refresh();
  assert.deepEqual(asked, ["removed-agent"], "a gone-shaped error asks once whether the session is gone");
  assert.equal(unknownAppends, 1, "a gone target is never appended to again");
  assert.equal(unknown.world.items[0].state, "failed");
  assert.deepEqual(JSON.parse(await readFile(join(unknown.path, "timeline-items.json"), "utf8")).rows, []);
  assert.equal(unknownManager.error, null);

  // "Unknown agent" from a session that still exists (unloaded): not gone, so it waits, backing off instead of a hot loop.
  // A transient error backs off the same way: 1 min, then 2, 4 ... never a fixed interval.
  for (const [name, message, exists] of [["unloaded", "Unknown agent 'sleeping-agent'", true], ["transient", "socket hang up", null]]) {
    const w = fixture(`backoff-${name}`); w.world.items[0].agentId = "sleeping-agent";
    let appends = 0; let lookups = 0;
    const api = { agents: { ref: () => ({ timeline: { append: async () => { appends++; throw new Error(message); } } }) } };
    const m = w.manager(async () => { lookups++; return !exists; });
    const realNow = Date.now; let now = realNow(); Date.now = () => now;
    const original = console.error; console.error = () => {};
    try {
      await m.use(api); assert.equal(appends, 1);
      const at = async (ms, expected) => { now += ms; await m.refresh(); assert.equal(appends, expected, `${name}: ${appends} appends after +${ms} ms`); };
      await at(15_000, 1); await at(45_001, 2);              // first wait: one minute
      await at(60_000, 2); await at(60_001, 3);              // then two
      await at(120_000, 3); await at(120_001, 4);            // then four
      assert.equal(w.world.items[0].state, "pending", `${name}: a session that may still exist keeps its message`);
      if (exists === null) assert.equal(lookups, 0, "a transient error is not a reason to look the session up");
      w.world.items[0].text = "Changed while waiting"; now += 1; await m.refresh(); assert.equal(appends, 5, "an edit retries at once");
    } finally { Date.now = realNow; console.error = original; }
  }

  const lost = fixture("lost-ack"); lost.world.fail = true; const owner = lost.manager();
  const logs = []; const original = console.error; console.error = text => logs.push(text);
  try { await owner.use(lost.api); await owner.refresh(); } finally { console.error = original; }
  assert.equal(logs.length, 1); assert.ok(!logs[0].includes("private daemon details"));
  await owner.stop(); lost.world.items[0].state = "cancelled"; lost.world.fail = false;
  const recovered = lost.manager(); await recovered.use(lost.api); assert.deepEqual(lost.world.calls.at(-1).data, { state: "settled" });

  const race = fixture("cancel-during-append"); let release, started;
  const gate = new Promise(resolve => { release = resolve; }); const began = new Promise(resolve => { started = resolve; });
  let once = true; race.world.beforeAppend = async () => { if (once) { once = false; started(); await gate; } };
  const racing = race.manager(); const active = racing.use(race.api); await began;
  race.world.items[0].state = "cancelled"; const cancelled = racing.refresh(); release(); await Promise.all([active, cancelled]);
  assert.deepEqual(race.world.calls.map(row => row.data.state), ["pending", "settled"]);

  const isolated = fixture("one-failing-row"); isolated.world.items.push({ ...isolated.world.items[0], id: "two" });
  isolated.world.beforeAppend = row => { if (row.id === "deferred:one") throw new Error("session unavailable"); };
  const isolatedManager = isolated.manager(); await isolatedManager.use(isolated.api);
  assert.ok(isolatedManager.error); assert.ok(isolated.world.calls.some(row => row.id === "deferred:two"));
  await isolatedManager.refresh();
  assert.equal(isolated.world.calls.filter(row => row.id === "deferred:one").length, 1, "unchanged errors back off");
  const realNow = Date.now; const retryAt = realNow();
  try {
    Date.now = () => retryAt + 60_001;
    isolated.world.beforeAppend = null; await isolatedManager.refresh(); assert.equal(isolatedManager.error, null);
  } finally { Date.now = realNow; }
  assert.equal(isolated.world.calls.filter(row => row.id === "deferred:two").length, 1);

  const stopping = fixture("stop-during-append"); let finish, entered;
  const blocked = new Promise(resolve => { finish = resolve; }); const entering = new Promise(resolve => { entered = resolve; });
  stopping.world.beforeAppend = async () => { entered(); await blocked; };
  const stoppedManager = stopping.manager(); const inFlight = stoppedManager.use(stopping.api); await entering;
  let drained = false; const drain = stoppedManager.stop().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false); finish(); await Promise.all([inFlight, drain]); assert.equal(drained, true);

  const large = fixture("large"); large.world.items[0].text = "\u0000🕒".repeat(100000);
  await large.manager().use(large.api); assert.ok(Buffer.byteLength(JSON.stringify(large.world.calls[0].data)) < 65536);

  const visibility = fixture("visible"); visibility.world.items.push({ ...visibility.world.items[0], id: "old-failure", state: "failed" });
  const visibleManager = visibility.manager(); assert.deepEqual((await visibleManager.visibleItems()).map(item => item.id), ["one"]);
  await visibleManager.use(visibility.api); visibility.world.items[0].state = "failed"; assert.deepEqual((await visibleManager.visibleItems()).map(item => item.id), ["one"]);
  visibility.world.items[0].state = "sent"; assert.deepEqual(await visibleManager.visibleItems(), []);

  const clientBuild = await build({ entryPoints: ["client/timeline.tsx"], bundle: true, write: false, format: "cjs", platform: "neutral", external: ["react", "react/jsx-runtime", "react-native", "@getpaseo/plugin/client/ui", "@getpaseo/plugin/client", "./composer", "./refresh", "zod"] });
  const slots = []; let cursor = 0; let queue = { items: [], sessionResetsAt: null, usageError: null }; let deleteResult = { ok: true, error: null }; let failure = null; let calls = []; let updateResult = { item: f.world.items[0], error: null }; let updateGate; const toasts = [];
  const ui = instantiateBundle(clientBuild.outputFiles[0].text, id => {
    if (id === "zod") return require(id);
    if (id === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    if (id === "react-native") return { Text: "Text", View: "View", Pressable: "Pressable" };
    if (id === "@getpaseo/plugin/client/ui") return { Icon: "Icon", useToast: () => ({ show: text => toasts.push(text), error: text => toasts.push(text) }) };
    if (id === "react") return { useEffect: () => {}, useRef: value => { const index = cursor++; return slots[index] ??= { current: value }; }, useState: value => { const index = cursor++; if (!(index in slots)) slots[index] = typeof value === "function" ? value() : value; return [slots[index], value => { slots[index] = value; }]; } };
    if (id === "@getpaseo/plugin/client") return { useRpc: contract => async input => { calls.push({ name: contract.name, input }); if (failure) throw new Error(failure); if (contract.name === "defer.update") { await updateGate; return updateResult; } return contract.name === "defer.list" ? queue : deleteResult; } };
    if (id === "./composer") return { DeferComposer: "Composer", deferStyles: () => ({}) };
    if (id === "./refresh") return { notifyDeferChanged() {} };
    throw new Error(`Unexpected module ${id}`);
  });
  let renderer;
  ui.contributeTimeline({ addTimelineRenderer: r => { renderer = r; } });
  assert.equal(renderer.kind, "deferred-message"); assert.equal(renderer.version, 1);
  assert.equal(renderer.schema.safeParse({ state: "invalid" }).success, false);
  const render = props => { cursor = 0; return renderer.Component(props); };
  function* nodes(tree) { if (!tree || typeof tree !== "object") return; yield tree; for (const child of [tree.props?.children].flat(Infinity)) yield* nodes(child); }
  function find(tree, label) { if (!tree || typeof tree !== "object") return null; if (tree.props?.accessibilityLabel === label) return tree; for (const child of [tree.props?.children].flat(Infinity)) { const result = find(child, label); if (result) return result; } return null; }
  const item = { type: "plugin", kind: "deferred-message", version: 1, data: { state: "settled" } };
  const props = { item, theme: { colors: { foreground: "black", surface1: "white", border: "gray" } }, layout: { compact: true } };
  assert.equal(render(props), null);
  props.item = { ...item, data: f.world.calls[0].data };
  // Where the chat footer draws the cards, the inline row draws nothing, so a message is never shown twice.
  let pinnedRenderer; ui.contributeTimeline({ addTimelineRenderer: r => { pinnedRenderer = r; } }, { pinned: true });
  assert.equal(pinnedRenderer.kind, "deferred-message"); assert.equal(pinnedRenderer.version, 1, "the row stays registered so Paseo never shows it as unknown");
  for (const state of ["pending", "sending", "failed"]) { cursor = 0; assert.equal(pinnedRenderer.Component({ ...props, item: { ...props.item, data: { ...props.item.data, state } } }), null, `a ${state} inline row hides while the footer shows it`); }
  let inlineRenderer; ui.contributeTimeline({ addTimelineRenderer: r => { inlineRenderer = r; } }, { pinned: false });
  assert.equal(inlineRenderer.Component, renderer.Component, "without the footer the inline card is the full card");
  const text = JSON.stringify(render(props)); assert.ok(text.includes("Deferred message")); assert.ok(text.includes("Review this change")); assert.ok(text.includes("waits for the agent to finish"), "a due message says it is held for the agent");
  const later = new Date(Date.now() + 3 * 3600_000).toISOString();
  props.item = { ...item, data: { ...f.world.calls[0].data, dueAt: later } };
  const formatBuild = await build({ entryPoints: ["shared/format.ts"], bundle: true, write: false, format: "cjs", platform: "neutral", external: ["zod"] });
  const { formatClock } = instantiateBundle(formatBuild.outputFiles[0].text, require);
  const upcoming = JSON.stringify(render(props)); assert.ok(upcoming.includes("in 3h"), "a waiting message shows its countdown");
  assert.ok(upcoming.includes(formatClock(later)), "a waiting message leads with the clock time it sends at");
  props.item = { ...item, data: { ...f.world.calls[0].data, trigger: { kind: "sessionReset" }, dueAt: null } };
  const reset = render(props); assert.ok(JSON.stringify(reset).includes("At reset")); assert.ok(JSON.stringify(reset).includes("waiting for usage data"));
  assert.equal(find(reset, "Snooze deferred message by 10 minutes"), null, "a reset trigger has no clock to push back");
  props.agentId = "agent";
  props.item = { ...item, data: { ...f.world.calls[0].data, state: "pending" } };
  queue.items = [{ ...f.world.items[0], id: props.item.data.id, state: "pending", text: "full text".repeat(1000) }];
  let tree = render(props); await find(tree, "Edit deferred message").props.onPress(); await new Promise(resolve => setImmediate(resolve)); tree = render(props);
  const composer = [...nodes(tree)].find(child => child?.type === "Composer"); assert.equal(composer.props.editing.text, queue.items[0].text); composer.props.onEditingChange(null);
  // A waiting message is cancelled, so it stays in Recent activity; only a failed row is deleted.
  assert.equal(find(render(props), "Delete deferred message"), null, "a waiting message is cancelled, not deleted");
  failure = "Connection lost"; tree = render(props); find(tree, "Cancel deferred message").props.onPress(); await new Promise(resolve => setImmediate(resolve)); assert.ok(JSON.stringify(render(props)).includes("Connection lost"));
  failure = null; deleteResult = { ok: false, error: null }; find(render(props), "Cancel deferred message").props.onPress(); await new Promise(resolve => setImmediate(resolve)); assert.ok(JSON.stringify(render(props)).includes("already being sent"));
  deleteResult = { ok: true, error: null }; find(render(props), "Cancel deferred message").props.onPress(); await new Promise(resolve => setImmediate(resolve)); assert.ok(!JSON.stringify(render(props)).includes("already being sent")); assert.deepEqual(calls.at(-1), { name: "defer.cancel", input: { id: props.item.data.id } });
  props.item = { ...item, data: { ...f.world.calls[0].data, state: "failed", error: "The target session is gone." } };
  const failedCard = render(props); assert.ok(JSON.stringify(failedCard).includes("The target session is gone."), "a failed row says why");
  for (const label of ["Send deferred message now", "Edit deferred message", "Cancel deferred message", "Snooze deferred message by 10 minutes"]) assert.equal(find(failedCard, label), null);
  deleteResult = { ok: false, error: "Already sending" }; find(render(props), "Delete deferred message").props.onPress(); await new Promise(resolve => setImmediate(resolve)); assert.ok(JSON.stringify(render(props)).includes("Already sending"));
  deleteResult = { ok: true, error: null }; find(render(props), "Delete deferred message").props.onPress(); await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(calls.at(-1), { name: "defer.delete", input: { id: props.item.data.id } });
  // Send again queues the full text (not the capped preview) for now, then clears the failed row.
  queue.items = [{ ...f.world.items[0], id: props.item.data.id, state: "failed", text: "the whole failed message".repeat(200) }];
  const beforeResend = calls.length; const resendAt = Date.now();
  find(render(props), "Send deferred message again").props.onPress(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  const resent = calls.slice(beforeResend);
  assert.deepEqual(resent.map(call => call.name), ["defer.list", "defer.create", "defer.delete"]);
  assert.equal(resent[1].input.text, queue.items[0].text, "a resend uses the full queued text");
  assert.equal(resent[1].input.agentId, "agent"); assert.equal(resent[1].input.trigger.kind, "at");
  assert.ok(Date.parse(resent[1].input.trigger.iso) >= resendAt); assert.equal(resent[1].input.again, props.item.data.id, "the server is told which message this copies");
  assert.deepEqual(resent[2].input, { id: props.item.data.id });
  assert.equal(toasts.at(-1), "Sending again when the session is idle");
  // +10m pushes a due message ten minutes past now, through the ordinary update.
  props.item = { ...item, data: { ...f.world.calls[0].data, state: "pending" } };
  const beforeSnooze = Date.now(); find(render(props), "Snooze deferred message by 10 minutes").props.onPress(); await new Promise(resolve => setImmediate(resolve));
  const snoozed = calls.at(-1); assert.equal(snoozed.name, "defer.update"); assert.deepEqual(Object.keys(snoozed.input).sort(), ["id", "trigger"]); assert.equal(snoozed.input.trigger.kind, "at");
  assert.ok(Date.parse(snoozed.input.trigger.iso) >= beforeSnooze + 600_000 && Date.parse(snoozed.input.trigger.iso) <= Date.now() + 600_000, "a held message moves to ten minutes from now");
  assert.ok(toasts.at(-1).startsWith("Moved to"));
  props.item = { ...item, data: { ...f.world.calls[0].data, state: "pending" } };
  let releaseUpdate;
  updateGate = new Promise(resolve => { releaseUpdate = resolve; });
  const sendButton = find(render(props), "Send deferred message now");
  const beforeSend = calls.length; const startedAt = Date.now();
  sendButton.props.onPress(); sendButton.props.onPress();
  assert.equal(calls.length, beforeSend + 1, "rapid clicks must make only one update");
  tree = render(props);
  for (const label of ["Send deferred message now", "Edit deferred message", "Cancel deferred message", "Snooze deferred message by 10 minutes"]) assert.equal(find(tree, label).props.disabled, true);
  assert.ok(JSON.stringify(tree).includes("Scheduling…"));
  releaseUpdate(); await new Promise(resolve => setImmediate(resolve)); updateGate = undefined;
  const sent = calls.at(-1); assert.equal(sent.name, "defer.update");
  assert.deepEqual(Object.keys(sent.input).sort(), ["id", "trigger"]);
  assert.equal(sent.input.id, props.item.data.id); assert.equal(sent.input.trigger.kind, "at");
  assert.ok(Date.parse(sent.input.trigger.iso) >= startedAt && Date.parse(sent.input.trigger.iso) <= Date.now());
  assert.ok(toasts.at(-1).includes("when the session is idle"));
  assert.equal(find(render(props), "Send deferred message now").props.disabled, false);
  updateResult = { item: null, error: "Already sending" };
  find(render(props), "Send deferred message now").props.onPress(); await new Promise(resolve => setImmediate(resolve));
  assert.ok(JSON.stringify(render(props)).includes("Already sending"));
  failure = "Connection lost";
  find(render(props), "Send deferred message now").props.onPress(); await new Promise(resolve => setImmediate(resolve));
  assert.ok(JSON.stringify(render(props)).includes("Connection lost")); failure = null;
  updateResult = { item: f.world.items[0], error: null };
  find(render(props), "Send deferred message now").props.onPress(); await new Promise(resolve => setImmediate(resolve));
  assert.ok(!JSON.stringify(render(props)).includes("Connection lost"));
  props.item.data.state = "sending"; assert.equal(find(render(props), "Send deferred message now"), null); assert.equal(find(render(props), "Cancel deferred message"), null); assert.equal(find(render(props), "Edit deferred message"), null); assert.equal(find(render(props), "Delete deferred message"), null);
  const footerBuild = await build({ entryPoints: ["client/timeline-footer.tsx"], bundle: true, write: false, format: "cjs", platform: "neutral", external: ["react", "react/jsx-runtime", "react-native", "@getpaseo/plugin/client", "./timeline", "./refresh", "zod", "@getpaseo/plugin"] });
  const footerQueue = { items: [], failing: false }; let refreshes = 0;
  const footerLive = { subscribe: () => () => {}, pinned: agentId => (agentId === "agent" ? footerQueue.items : []), failing: () => footerQueue.failing };
  const footerUI = instantiateBundle(footerBuild.outputFiles[0].text, id => {
    if (id === "zod") return require(id);
    if (id === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    if (id === "react-native") return { Text: "Text", View: "View", Pressable: "Pressable" };
    if (id === "react") return { useCallback: f => f, useSyncExternalStore: (_subscribe, read) => read() };
    if (id === "@getpaseo/plugin") return { defineRpc: d => d, defineSettings: d => d };
    if (id === "./timeline") return { DeferredMessage: "DeferredMessage" };
    if (id === "./refresh") return { notifyDeferChanged: () => { refreshes++; } };
    throw new Error(`Unexpected module ${id}`);
  });
  // Paseo 0.20.3's chat footer (addChatFooterItem): feature-checked, never version-sniffed.
  assert.equal(footerUI.contributePinnedTimeline({}), null, "a host without addChatFooterItem keeps the inline cards");
  assert.equal(footerUI.contributePinnedTimeline({ addTimelineFooter: () => { throw new Error("the never-shipped API must not be called"); } }), null);
  let footerContribution; let footerRemoved = 0;
  const removeFooter = footerUI.contributePinnedTimeline({ addChatFooterItem: value => { footerContribution = value; return () => { footerRemoved++; }; } }, footerLive);
  assert.deepEqual(Object.keys(footerContribution).sort(), ["Component", "id"], "addChatFooterItem takes only id and Component");
  assert.equal(footerContribution.id, "deferred-messages");
  assert.equal(typeof removeFooter, "function"); removeFooter(); assert.equal(footerRemoved, 1, "the footer's cleanup is handed back");
  const footerProps = { ...props, host: { id: "host" } };
  assert.equal(footerContribution.Component(footerProps), null);
  footerQueue.items = [{ ...visibility.world.items[0], state: "pending", text: "x".repeat(10000) }];
  const pinnedTree = footerContribution.Component(footerProps);
  assert.equal(pinnedTree.props.style.paddingHorizontal, 8, "the footer gets no host gutter, so it adds the chat rows' own 8px (Paseo's streamItemWrapper)");
  const card = pinnedTree.props.children[0][0]; assert.ok(card.props.item.data.text.length <= 2001);
  footerQueue.failing = true;
  const failedFooter = footerContribution.Component(footerProps); assert.ok(JSON.stringify(failedFooter).includes("Could not refresh deferred messages")); find(failedFooter, "Retry deferred messages").props.onPress(); assert.equal(refreshes, 1);

  // Defer's own agent tools become one-line chat rows; nothing else is touched.
  const chatBuild = await build({ entryPoints: ["shared/chat.ts"], bundle: true, write: false, format: "cjs", platform: "neutral", external: ["zod"] });
  const chat = instantiateBundle(chatBuild.outputFiles[0].text, require);
  assert.equal(chat.deferToolName("mcp__paseo__defer_schedule_message"), "schedule");
  assert.equal(chat.deferToolName("paseo.defer_list_messages"), "list");
  assert.equal(chat.deferToolName("Bash"), null);
  assert.equal(chat.deferToolName("mcp__other__defer_schedule_messages"), null);
  const toolOut = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const scheduled = chat.toolRow("mcp__paseo__defer_schedule_message", "completed", { type: "unknown", input: { text: "Check the canary", trigger: { kind: "after", ms: 7_200_000 } }, output: toolOut({ id: "x", dueAt: "2026-09-02T16:00:00.000Z", state: "pending" }) }, null);
  assert.deepEqual([scheduled.tool, scheduled.state, scheduled.dueAt, scheduled.text, scheduled.reset], ["schedule", "done", "2026-09-02T16:00:00.000Z", "Check the canary", false]);
  assert.equal(chat.ToolRowSchema.safeParse(scheduled).success, true, "a row is valid renderer data");
  const refused = chat.toolRow("mcp__paseo__defer_schedule_message", "completed", { type: "unknown", input: {}, output: { isError: true, content: [{ type: "text", text: "The target session is gone." }] } }, null);
  assert.deepEqual([refused.state, refused.error], ["failed", "The target session is gone."]);
  const listed = chat.toolRow("paseo.defer_list_messages", "completed", { type: "unknown", input: {}, output: toolOut({ items: [{ id: "a", dueAt: null, text: "after reset", state: "pending" }] }) }, null);
  assert.deepEqual(listed.items, [{ dueAt: null, text: "after reset", state: "pending" }]);
  assert.equal(chat.toolRow("Bash", "completed", {}, null), null, "other tools are left alone");
  assert.equal(chat.toolRow("mcp__paseo__defer_schedule_message", "running", {}, null).state, "running");
  // Paseo 0.20.3 names the MCP server and tool on each call (`mcp`); it wins over the spelled name.
  assert.equal(chat.deferToolName("anything-a-provider-spells", { server: "paseo", tool: "defer_list_messages" }), "list", "mcp.tool is read first");
  assert.equal(chat.deferToolName("defer_schedule_message", { server: "paseo", tool: "defer_schedule_message" }), "schedule");
  assert.equal(chat.deferToolName("mcp__paseo__defer_schedule_message", { server: "other", tool: "defer_schedule_message" }), null, "another server's tool of the same name is not Defer's");
  assert.equal(chat.deferToolName("mcp__paseo__defer_schedule_message", { server: "paseo", tool: "send_agent_prompt" }), null, "a named tool overrides the regex");
  assert.equal(chat.deferToolName("mcp__paseo__defer_schedule_message", undefined), "schedule", "no mcp: the regex is the fallback");
  assert.equal(chat.deferToolName("mcp__paseo__defer_schedule_message", { server: 3 }), "schedule", "a malformed mcp falls back to the regex");
  const named = chat.toolRow("odd_spelling", "completed", { type: "unknown", input: { text: "Look at the flaky job", trigger: { kind: "after", ms: 60_000 } }, output: toolOut({ id: "y", dueAt: "2026-09-02T16:01:00.000Z", state: "pending" }) }, null, { server: "paseo", tool: "defer_schedule_message" });
  assert.deepEqual([named.tool, named.text], ["schedule", "Look at the flaky job"]);

  await manager.stop(); const count = f.world.calls.length; await manager.refresh(); assert.equal(f.world.calls.length, count);
  console.log("  ✓ deferred timeline: stable rows, edits, sending/failure visibility, sent/cancel cleanup, restart and lost-ack recovery, bounded previews, renderer and invisible settled rows");
} finally { await Promise.all(managers.map(m => m.stop())); await rm(directory, { recursive: true, force: true }); }
