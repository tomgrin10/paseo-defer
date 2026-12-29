import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DeferredSchema, type Deferred } from "../shared/defer";
import { z } from "zod";

const FileSchema = z.object({ version: z.literal(1), items: z.array(DeferredSchema) });

export function dataDir(): string {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return join(home, "plugin-data", "defer");
}

const filePath = () => join(dataDir(), "queue.json");

/**
 * Single-writer store. The engine tick and RPC handlers share one process, so a
 * promise chain is enough to keep read-modify-write sequences from interleaving.
 */
let tail: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = tail.then(work, work);
  // Keep the chain alive even when a caller rejects.
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * `queue.json` is there but can't be read (`unreadable-queue-is-not-empty`). Read as an empty queue, the next save would
 * replace the file and lose every waiting message, so every read and write refuses until the file works again.
 */
class QueueUnreadableError extends Error {
  // The engine knows it by name.
  override name = "QueueUnreadableError";
  constructor() {
    super("Defer can't read its saved messages (plugin-data/defer/queue.json in Paseo's home folder), so it changed nothing. The file is kept: repair it, or move it away to start with an empty list.");
  }
}

/** The problem already in the log; the engine reads every 15 s. */
let logged: string | null = null;

function unreadable(reason: string): QueueUnreadableError {
  if (logged !== reason) console.error(`[defer] can't read queue.json (${reason}); the file is kept and nothing is saved over it`);
  logged = reason;
  return new QueueUnreadableError();
}

async function readAll(): Promise<Deferred[]> {
  let raw: string;
  try {
    raw = await readFile(filePath(), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw unreadable(code ?? "read error");
    logged = null;
    return [];
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // The parser's own message can quote the file, and with it a message.
    throw unreadable("not valid JSON");
  }
  const parsed = FileSchema.safeParse(value);
  if (!parsed.success) throw unreadable(`unknown format at ${parsed.error.issues[0]?.path.join(".") || "the top"}`);
  logged = null;
  return parsed.data.items;
}

/** Hears every saved queue (`server/attention.ts`); a listener never fails a save. */
let onWrite: ((items: readonly Deferred[]) => void) | null = null;
export function observeWrites(listener: ((items: readonly Deferred[]) => void) | null): void { onWrite = listener; }

async function writeAll(items: Deferred[]): Promise<void> {
  await mkdir(dataDir(), { recursive: true });
  const target = filePath();
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify({ version: 1, items }, null, 2), "utf8");
  await rename(temp, target);
  try { onWrite?.(items); } catch { /* the save already happened */ }
}

export const store = {
  list: (): Promise<Deferred[]> => serialize(readAll),

  add: (item: Deferred): Promise<Deferred> =>
    serialize(async () => {
      const items = await readAll();
      items.push(item);
      await writeAll(items);
      return item;
    }),

  /** Applies `patch` to one item and persists. Returns the updated item. */
  update: (id: string, patch: Partial<Deferred>): Promise<Deferred | null> =>
    serialize(async () => {
      const items = await readAll();
      const index = items.findIndex((entry) => entry.id === id);
      if (index === -1) return null;
      const updated = { ...items[index], ...patch } satisfies Deferred;
      items[index] = updated;
      await writeAll(items);
      return updated;
    }),

  /**
   * Applies `patch` only while the item is still waiting. Once the engine has
   * picked an item up, editing it could change the text mid-send or resurrect a
   * settled row, so those are refused instead.
   */
  updatePending: (
    id: string,
    patch: Partial<Deferred>,
  ): Promise<{ item: Deferred | null; reason: "missing" | "settled" | null }> =>
    serialize(async () => {
      const items = await readAll();
      const index = items.findIndex((entry) => entry.id === id);
      if (index === -1) return { item: null, reason: "missing" };
      if (items[index].state !== "pending") return { item: null, reason: "settled" };
      const updated = { ...items[index], ...patch } satisfies Deferred;
      items[index] = updated;
      await writeAll(items);
      return { item: updated, reason: null };
    }),

  removeIdle: (id: string): Promise<boolean> =>
    serialize(async () => {
      const items = await readAll();
      const item = items.find((entry) => entry.id === id);
      if (item?.state === "sending") return false;
      if (item !== undefined) await writeAll(items.filter((entry) => entry.id !== id));
      return true;
    }),

  removeSettled: (agentId?: string): Promise<number> =>
    serialize(async () => {
      const items = await readAll();
      const keep = items.filter((entry) => {
        const settled = entry.state !== "pending" && entry.state !== "sending";
        const scoped = agentId === undefined || entry.agentId === agentId;
        return !(settled && scoped);
      });
      const removed = items.length - keep.length;
      if (removed > 0) await writeAll(keep);
      return removed;
    }),

  /**
   * Recovers items left mid-send by a crash. Re-sending could duplicate a
   * message into a live session, so these fail closed instead.
   */
  recoverInterrupted: (): Promise<number> =>
    serialize(async () => {
      const items = await readAll();
      let count = 0;
      for (const item of items) {
        if (item.state !== "sending") continue;
        item.state = "failed";
        item.error = "Plugin stopped while sending; not retried to avoid a duplicate message.";
        item.settledAt = new Date().toISOString();
        count += 1;
      }
      if (count > 0) await writeAll(items);
      return count;
    }),
};
