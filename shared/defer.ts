import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** How a deferred message decides it is due. */
export const TriggerSchema = z.discriminatedUnion("kind", [
  /** Fire once, `ms` after it was created. */
  z.object({ kind: z.literal("after"), ms: z.number().int().positive() }),
  /** Fire once, at an absolute instant the client already resolved. */
  z.object({ kind: z.literal("at"), iso: z.string() }),
  /** Fire when the provider's rolling usage window rolls over. */
  z.object({ kind: z.literal("sessionReset") }),
]);
export type Trigger = z.infer<typeof TriggerSchema>;

export const DeferredStateSchema = z.enum(["pending", "sending", "sent", "failed", "cancelled"]);
export type DeferredState = z.infer<typeof DeferredStateSchema>;

export const DeferredSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  text: z.string(),
  trigger: TriggerSchema,
  /** Absolute due instant. Null only while a sessionReset anchor is unknown. */
  dueAt: z.string().nullable(),
  /** The window reset we were told about when this was created. */
  anchorResetsAt: z.string().nullable(),
  createdAt: z.string(),
  state: DeferredStateSchema,
  settledAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type Deferred = z.infer<typeof DeferredSchema>;

/**
 * When the composer pill exists. `always` keeps a `Defer` button above every
 * session — the only in-session route to the panel — and `waiting` shows the
 * pill only where something is queued, leaving the composer clear otherwise.
 */
export const PillModeSchema = z.enum(["always", "waiting"]);
export type PillMode = z.infer<typeof PillModeSchema>;

export const SettingsSchema = z.object({ pillMode: PillModeSchema.default("always") });
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({});

/** The saved display settings as the host hands them over; the queue feed carries them (`shared/feed.ts`). */
export const DisplayDocumentSchema = z.object({ status: z.string(), revision: z.string().optional(), values: z.unknown().optional(), error: z.string().optional() });

/** What one `defer.list` call gets of the sorted items (invariant `small-list`). */
export function listedItems(items: readonly Deferred[], input: { waiting?: boolean; since?: string }, hash: (text: string) => string): { items: Deferred[]; version?: string; unchanged?: boolean } {
  const wanted = input.waiting === true ? items.filter((item) => item.state === "pending" || item.state === "sending") : [...items];
  if (input.since === undefined) return { items: wanted };
  const version = hash(JSON.stringify(wanted));
  return version === input.since ? { items: [], version, unchanged: true } : { items: wanted, version };
}

/** The items a view shows after an answer to `since`: the ones it had when nothing changed. */
export function mergeListed<T extends { items: Deferred[]; unchanged?: boolean }>(previous: { items: Deferred[] } | undefined, next: T): T {
  return next.unchanged === true && previous !== undefined ? { ...next, items: previous.items } : next;
}

/** A session a message can be deferred to, as shown in the picker. */
export const SessionSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  status: z.string(),
  workspaceLabel: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
});
export type Session = z.infer<typeof SessionSchema>;

export const listSessions = defineRpc({
  name: "defer.sessions",
  input: z.object({}),
  output: z.object({ sessions: z.array(SessionSchema) }),
});

/** Not asked by this version: an app window that still runs the bundle from before the feed does. */
export const listTimelineDeferred = defineRpc({
  name: "defer.timeline",
  input: z.object({ agentId: z.string() }),
  output: z.object({ items: z.array(DeferredSchema) }),
});

export const listDeferred = defineRpc({
  name: "defer.list",
  input: z.object({
    /** Filter queue rows to one session. */
    agentId: z.string().optional(),
    /** Session whose provider usage should label the composer, without filtering rows. */
    usageAgentId: z.string().optional(),
    /** Only what still waits: all the pill, the row badges and the settings need. */
    waiting: z.boolean().optional(),
    /** What the window's feed carries, for a window without one (`one-feed-per-window`). Wins over the rest. */
    feed: z.boolean().optional(),
    /** The `version` of the items the caller has ("" for none): unchanged items aren't sent again. */
    since: z.string().optional(),
  }),
  output: z.object({
    items: z.array(DeferredSchema),
    /** In an answer to `since`: which items these are, and whether they are the ones the caller has (`items` is then empty). */
    version: z.string().optional(),
    unchanged: z.boolean().optional(),
    /** Next provider window reset, so the UI can label the sessionReset option. */
    sessionResetsAt: z.string().nullable(),
    /** Share of that window already used (0–100). Optional so older daemons still parse. */
    sessionUsedPct: z.number().nullable().optional(),
    usageError: z.string().nullable(),
    settings: SettingsSchema,
    /** Which queue was read, as the feed names it (`shared/feed.ts`). */
    revision: z.string().optional(),
    /** In an answer to `feed` only (`shared/feed.ts`). */
    problem: z.enum(["queue", "failed"]).optional(),
    display: DisplayDocumentSchema.optional(),
  }),
});

export const updateSettings = defineRpc({
  name: "defer.settings.set",
  input: SettingsSchema.partial(),
  output: z.object({ settings: SettingsSchema }),
});

export const createDeferred = defineRpc({
  name: "defer.create",
  input: z.object({
    agentId: z.string(),
    text: z.string().min(1),
    trigger: TriggerSchema,
    /** Send again: the failed message this copies. The copy keeps its author (`says-who-wrote-it`). */
    again: z.string().optional(),
  }),
  output: z.object({ item: DeferredSchema }),
});

/** What both Send again buttons ask for: a fresh copy for now, that still belongs to whoever wrote it. */
export function sendAgain(failed: Pick<Deferred, "id" | "agentId" | "text">) {
  return { agentId: failed.agentId, text: failed.text, trigger: { kind: "at" as const, iso: new Date().toISOString() }, again: failed.id };
}

export const updateDeferred = defineRpc({
  name: "defer.update",
  input: z.object({
    id: z.string(),
    text: z.string().min(1).optional(),
    /** Omit to keep the existing timing; sending one re-anchors relative triggers. */
    trigger: TriggerSchema.optional(),
  }),
  output: z.object({ item: DeferredSchema.nullable(), error: z.string().nullable() }),
});

export const cancelDeferred = defineRpc({
  name: "defer.cancel",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export const deleteDeferred = defineRpc({
  name: "defer.delete",
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

export const clearSettled = defineRpc({
  name: "defer.clear-settled",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({ removed: z.number() }),
});
