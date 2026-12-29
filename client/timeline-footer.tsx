import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useCallback, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { previewText } from "../shared/feed";
import { DEFER_TIMELINE_KIND } from "../shared/timeline";
import type { LiveQueue } from "./live";
import { notifyDeferChanged } from "./refresh";
import { DeferredMessage } from "./timeline";

type FooterProps = PluginHostProps & { agentId: string };
/** Paseo 0.20.3's chat footer (getpaseo/paseo#12336); the plugin types predate it. */
type FooterClient = PluginClientContext & {
  addChatFooterItem?: (contribution: { id: string; Component: (props: FooterProps) => React.ReactElement | null }) => () => void;
};

/** Draws from the window's one feed: an open chat never reads or subscribes itself (`one-feed-per-window`). */
function createFooter(live: LiveQueue) {
  return function DeferredTimelineFooter(props: FooterProps) {
    const { agentId } = props;
    const read = useCallback(() => live.pinned(agentId), [agentId]);
    const items = useSyncExternalStore(live.subscribe, read, read);
    const failing = useSyncExternalStore(live.subscribe, live.failing, live.failing);
    if (items.length === 0 && !failing) return null;
    return (
      // Paseo hands the footer a bare canvas; inline chat rows sit inside an 8px gutter (streamItemWrapper).
      <View style={{ gap: 8, paddingHorizontal: 8 }}>
        {items.map(item => item.state === "pending" || item.state === "sending" || item.state === "failed" ? (
          <DeferredMessage key={item.id} {...props} timestamp={new Date(item.createdAt)} item={{ type: "plugin", kind: DEFER_TIMELINE_KIND, version: 1, data: {
            ...item, state: item.state, error: item.error, text: previewText(item.text),
          } }} />
        ) : null)}
        {failing ? (
          <View style={{ gap: 4, padding: 12 }}>
            <Text accessibilityRole="alert" style={{ color: props.theme.colors.statusDanger }}>Could not refresh deferred messages.</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Retry deferred messages" onPress={notifyDeferChanged}>
              <Text style={{ color: props.theme.colors.foreground }}>Retry</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };
}

/**
 * Pins this session's waiting messages at the bottom of its chat, below the
 * history and above Paseo's turn row. Returns the cleanup, or null on a Paseo
 * without the footer, which keeps the inline cards instead.
 */
export function contributePinnedTimeline(client: FooterClient, live: LiveQueue): (() => void) | null {
  if (!client.addChatFooterItem) return null;
  return client.addChatFooterItem({ id: "deferred-messages", Component: createFooter(live) });
}
