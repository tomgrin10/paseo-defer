/**
 * attention-works-without-follow-up: a deferred message that wasn't sent goes to Follow-up's Needs you when Follow-up
 * is there, with a Dismiss button that calls defer.delete. Defer's own surfaces never depend on the answer: Follow-up
 * missing, too old for the RPC, slow, or unreachable leaves Defer exactly as before, and a queue with nothing failed
 * never opens a connection.
 */
import * as esbuild from "esbuild";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const out = await esbuild.build({ entryPoints: [resolve(DIR, "server/attention.ts")], bundle: true, format: "esm", platform: "node", write: false, external: ["zod"] });
const tmp = mkdtempSync(join(tmpdir(), "defer-attention-"));
const file = join(tmp, "attention.mjs");
writeFileSync(file, out.outputFiles[0].text);
const m = await import(pathToFileURL(file).href);
rmSync(tmp, { recursive: true, force: true });

const item = (over = {}) => ({ id: "m1", agentId: "agent-a", text: "invented message", trigger: { kind: "after", ms: 60_000 }, dueAt: null, anchorResetsAt: null,
  createdAt: "2026-01-01T00:00:00Z", state: "failed", settledAt: "2026-01-01T00:01:00Z", error: "The target session is gone.", ...over });
const settle = () => new Promise(r => setTimeout(r, 40));

// Only a failed message is an item, with the agent (never a guessed workspace) and Dismiss -> defer.delete.
{
  const items = m.deferAttentionItems([item(), item({ id: "m2", state: "pending", error: null }), item({ id: "m3", state: "sent", error: null })]);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], { key: "msg:m1", agentId: "agent-a", title: "Deferred message not sent", detail: "“invented message” · The target session is gone.", severity: "warning",
    action: { label: "Dismiss", plugin: "paseo-defer", rpc: "defer.delete", input: { id: "m1" } } });
  assert.equal("workspaceId" in items[0], false);
}

// The row says which message it was (its first words, short) and when it was due, so two rows can be told apart.
{
  const due = "2026-01-01T14:05:00Z";
  const [a, b] = m.deferAttentionItems([
    item({ id: "m1", text: "Rerun the flaky checkout tests and post the numbers in the thread when they finish", dueAt: due }),
    item({ id: "m2", text: "  Check\n the   deploy  ", dueAt: null }),
  ], { now: Date.parse("2026-01-01T15:00:00Z"), hour12: false });
  const clock = m.formatDueClock(due, Date.parse("2026-01-01T15:00:00Z"), false);
  assert.equal(a.detail, `“Rerun the flaky checkout tests and post…” · due ${clock} · The target session is gone.`);
  assert.equal(b.detail, "“Check the deploy” · The target session is gone.", "whitespace folds; no due time, no due part");
  assert.notEqual(a.detail, b.detail);
  assert.ok(a.detail.length <= 240);
  // A due time on another day names the day.
  const other = m.formatDueClock("2025-12-30T09:00:00Z", Date.parse("2026-01-01T15:00:00Z"), false);
  assert.match(other, /\d/);
  assert.notEqual(other, m.formatDueClock("2025-12-30T09:00:00Z", Date.parse("2025-12-30T10:00:00Z"), false), "today's shows only the clock");
  // A very long error still fits the 240-character detail.
  const [c] = m.deferAttentionItems([item({ error: "x".repeat(400) })]);
  assert.ok(c.detail.length <= 240);
}

/** A stand-in Follow-up on a stand-in connection. */
function world(kind) {
  const sent = [];
  let connections = 0;
  const withDaemon = async work => {
    connections += 1;
    if (kind === "unreachable") throw new Error("connect ECONNREFUSED");
    return work({ invokePluginRpc: async (plugin, method, input) => {
      sent.push(input);
      if (kind === "absent") throw new Error(`Plugin is not available: ${plugin}`);
      if (kind === "too-old") throw new Error(`Plugin ${plugin} does not contribute RPC ${method}`);
      if (kind === "slow") return new Promise(r => setTimeout(() => r({ accepted: 0 }), 3000).unref());
      return { accepted: input.items.length, expiresAt: "2026-01-01T01:00:00Z" };
    } });
  };
  return { sent, connections: () => connections, withDaemon };
}

// A queue with nothing failed never connects.
{
  const w = world("present");
  const a = m.deferAttention(m.defaultCaller(w.withDaemon));
  a.observe([item({ state: "pending", error: null })]);
  await settle();
  assert.equal(w.connections(), 0, "nothing failed: no connection at all");
  a.stop();
}

// Present: sent once, taken; dismissing it clears the row.
{
  const w = world("present");
  const a = m.deferAttention(m.defaultCaller(w.withDaemon));
  a.observe([item()]);
  await settle();
  assert.deepEqual(w.sent.at(-1).items.map(i => i.key), ["msg:m1"]);
  assert.equal(w.sent.at(-1).source, "paseo-defer");
  assert.equal(w.sent.at(-1).ttlMs, m.ATTENTION_TTL_MS);
  assert.deepEqual([...a.reporter.taken()], ["msg:m1"]);
  a.observe([item()]);
  await settle();
  assert.equal(w.sent.length, 1, "an unchanged queue sends nothing");
  a.observe([]);
  await settle();
  assert.deepEqual(w.sent.at(-1).items, []);
  a.stop();
}

// Without Follow-up (missing, too old, slow, unreachable): nothing is taken. Defer's own surfaces never read the answer.
for (const kind of ["absent", "too-old", "slow", "unreachable"]) {
  const w = world(kind);
  const a = m.deferAttention(m.defaultCaller(w.withDaemon));
  a.observe([item()]);
  await new Promise(r => setTimeout(r, kind === "slow" ? 2200 : 40));
  assert.equal(a.reporter.taken().size, 0, `${kind}: nothing taken`);
  assert.equal(a.reporter.lastStatus, kind === "absent" || kind === "too-old" ? "absent" : "unknown", kind);
  a.stop();
}

// Structural: no client code reads Follow-up's answer, so the Not sent card and the list can't change with it.
{
  const { readdirSync, readFileSync } = await import("node:fs");
  for (const f of readdirSync(resolve(DIR, "client"))) {
    if (!/\.tsx?$/.test(f)) continue;
    assert.equal(/attention|follow\.attention|taken\(/.test(readFileSync(resolve(DIR, "client", f), "utf8")), false, `client/${f} must not depend on Follow-up`);
  }
}

console.log("check-attention: failed messages reach Needs you only through Follow-up; without it Defer is unchanged.");
