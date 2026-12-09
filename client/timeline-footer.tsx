import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import { listTimelineDeferred } from "../shared/defer";
import { DEFER_TIMELINE_KIND } from "../shared/timeline";
import { onDeferChanged } from "./refresh";
import { DeferredMessage } from "./timeline";

type FooterProps = PluginHostProps & { agentId: string };
/** Paseo 0.20.3's chat footer (getpaseo/paseo#12336); the plugin types predate it. */
type FooterClient = PluginClientContext & {
  addChatFooterItem?: (contribution: { id: string; Component: typeof DeferredTimelineFooter }) => () => void;
};

export function DeferredTimelineFooter(props: FooterProps) {
  const list = useRpc(listTimelineDeferred);
  const queue = useQuery({ queryKey: ["defer-timeline", props.host.id, props.agentId], queryFn: () => list({ agentId: props.agentId }), refetchInterval: 10_000 });
  useEffect(() => onDeferChanged(() => { void queue.refetch(); }), [queue.refetch]);
  const items = queue.data?.items ?? [];
  if (items.length === 0 && !queue.error) return null;
  return (
    // Paseo hands the footer a bare canvas; inline chat rows sit inside an 8px gutter (streamItemWrapper).
    <View style={{ gap: 8, paddingHorizontal: 8 }}>
      {items.map(item => item.state === "pending" || item.state === "sending" || item.state === "failed" ? (
        <DeferredMessage key={item.id} {...props} timestamp={new Date(item.createdAt)} item={{ type: "plugin", kind: DEFER_TIMELINE_KIND, version: 1, data: {
          ...item, state: item.state, error: item.error, text: item.text.length > 2000 ? `${item.text.slice(0, 2000)}…` : item.text,
        } }} />
      ) : null)}
      {queue.error ? (
        <View style={{ gap: 4, padding: 12 }}>
          <Text accessibilityRole="alert" style={{ color: props.theme.colors.statusDanger }}>Could not refresh deferred messages.</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Retry deferred messages" onPress={() => void queue.refetch()}>
            <Text style={{ color: props.theme.colors.foreground }}>Retry</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Pins this session's waiting messages at the bottom of its chat, below the
 * history and above Paseo's turn row. Returns the cleanup, or null on a Paseo
 * without the footer, which keeps the inline cards instead.
 */
export function contributePinnedTimeline(client: FooterClient): (() => void) | null {
  if (!client.addChatFooterItem) return null;
  return client.addChatFooterItem({ id: "deferred-messages", Component: DeferredTimelineFooter });
}
