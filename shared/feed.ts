import { z } from "zod";
import { DeferredSchema, DisplayDocumentSchema, SettingsSchema, type Deferred } from "./defer";

/** Longest message text the feed carries; the full text is read when a message is edited or sent again. */
export const FEED_TEXT_CHARS = 2000;

/**
 * Everything an app window shows about the queue outside a Defer view (`one-feed-per-window`): the messages every chat,
 * the pill, the sidebar and the row badges filter, the pill mode and the display settings.
 */
export const QueueDocumentSchema = z.object({
  /** Waiting messages, and the failed ones that stay pinned in their chat. */
  items: z.array(DeferredSchema),
  settings: SettingsSchema,
  /** Which queue this is, settled messages included: an open Defer view reads its list again when it moves. */
  revision: z.string().optional(),
  /** "queue": the queue can't be read, so `items` says nothing. "failed": only the failed messages are missing. */
  problem: z.enum(["queue", "failed"]).optional(),
  display: DisplayDocumentSchema.optional(),
});
export type QueueDocument = z.infer<typeof QueueDocumentSchema>;

/** A plain contract, so clients on older SDKs stay compatible. */
export const queueFeed = { name: "defer.feed", input: z.object({}), event: QueueDocumentSchema };

export const isWaiting = (item: Pick<Deferred, "state">): boolean => item.state === "pending" || item.state === "sending";
export const previewText = (text: string): string => (text.length > FEED_TEXT_CHARS ? `${text.slice(0, FEED_TEXT_CHARS)}…` : text);
