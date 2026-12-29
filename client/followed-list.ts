import { keepPreviousData, useQuery, type QueryKey } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { LiveQueue } from "./live";

/** How often an open view reads without being told: the usage window's share moves by itself, and nothing pushes it. */
const USAGE_MS = 5 * 60_000;

/**
 * The list one open Defer view shows (`one-feed-per-window`). The feed carries only what waits, as previews; a view also
 * shows settled messages, whole texts and the usage window, so it reads them when it opens and again when the feed names
 * another queue. `onMoved` runs with that second read.
 */
export function useFollowedList<T extends { revision?: string | undefined }>(live: LiveQueue, options: {
  queryKey: QueryKey;
  queryFn: () => Promise<T>;
  /** Keep the list on screen while another `queryKey` is read. */
  keep?: boolean;
}, onMoved?: () => void) {
  const query = useQuery<T>({ queryKey: options.queryKey, queryFn: options.queryFn, refetchInterval: USAGE_MS, ...(options.keep ? { placeholderData: keepPreviousData as never } : {}) });
  const revision = useSyncExternalStore(live.subscribe, live.revision, live.revision);
  const failing = useSyncExternalStore(live.subscribe, live.failing, live.failing);
  const latest = useRef({ query, onMoved });
  latest.current = { query, onMoved };
  useEffect(() => {
    const { query, onMoved } = latest.current;
    if (failing || revision === null || (query.data !== undefined && query.data.revision === revision)) return;
    // The first read is still on its way and answers with the queue as it is.
    if (query.data === undefined && query.isFetching) return;
    void query.refetch();
    onMoved?.();
  }, [revision, failing]);
  return query;
}
