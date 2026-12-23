/**
 * Invariant `small-list`: what the app reads on its own doesn't grow with the messages already sent. Invented data at a
 * busy host's size: 140 messages of about 500 characters, 4 of them waiting.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { listedItems, mergeListed } from "./shared/defer.ts";

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const kb = (value) => JSON.stringify(value).length / 1024;
const item = (i) => ({ id: `item-${i}`, agentId: `agent-${i}`, text: `Invented message ${i}. `.repeat(22), trigger: { kind: "after", ms: 60_000 }, dueAt: "2026-12-20T12:00:00.000Z",
  anchorResetsAt: null, createdAt: "2026-12-20T11:00:00.000Z", state: i < 3 ? "pending" : i === 3 ? "sending" : i % 9 ? "sent" : "failed", settledAt: null, error: null });
const items = Array.from({ length: 140 }, (_, i) => item(i));

test("small-list: the standing read carries every waiting message and nothing else", () => {
  const answer = listedItems(items, { waiting: true }, hash);
  assert.deepEqual(answer, { items: items.slice(0, 4) });
  assert.ok(kb(answer) < 5, `${kb(answer).toFixed(1)} KB, was ${kb(items).toFixed(0)}`);
});

test("small-list: the open screen keeps its list while nothing changed, and gets a change whole", () => {
  const first = mergeListed(undefined, listedItems(items, { since: "" }, hash));
  assert.deepEqual(first.items, items);
  const second = listedItems(items, { since: first.version }, hash);
  assert.ok(kb(second) < 0.2);
  const shown = mergeListed(first, second);
  assert.deepEqual(shown.items, items);
  const changed = [{ ...items[0], state: "sent" }, ...items.slice(1)];
  assert.deepEqual(mergeListed(shown, listedItems(changed, { since: shown.version }, hash)).items, changed);
  assert.deepEqual(mergeListed(shown, listedItems([], { since: shown.version }, hash)).items, [], "a cleared list is empty, not kept");
});

test("small-list: a bare call still gets everything, from an older app or another caller", () => {
  assert.deepEqual(listedItems(items, {}, hash), { items });
});
