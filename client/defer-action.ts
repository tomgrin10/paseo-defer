import { offerComposerDraft } from "./handoff";

/**
 * "Defer a message" in the Command Center. On Paseo 0.20+ (`client.addAction`) it is an agent action, so Settings →
 * Shortcuts lists it and the user can give it a key; it ships with none, and its Command Center row runs the action.
 * Older Paseo keeps the plain row.
 */
type Cleanup = () => unknown;
type AgentContext = { agent: { id: string }; openPanel(id: string): void };
type Host = {
  addCommandCenterItem(item: Record<string, unknown>): Cleanup;
  addAction?: (action: Record<string, unknown>) => Cleanup;
  addKeybinding?: unknown;
};

const ID = "defer-message";
const TITLE = "Defer a message";
const KEYWORDS = ["later", "delay", "queue", "schedule", "snooze"];

export function contributeDeferCommand(client: unknown): () => void {
  const host = client as Host;
  const defer = ({ agent, openPanel }: AgentContext) => {
    offerComposerDraft(agent.id);
    openPanel("defer");
  };
  if (typeof host.addAction === "function" && typeof host.addKeybinding === "function") {
    const removeAction = host.addAction({ id: ID, title: TITLE, icon: "Clock", context: "agent", run: defer });
    const removeItem = host.addCommandCenterItem({ id: ID, action: ID, keywords: KEYWORDS });
    // The row goes before the action it names.
    return () => { void removeItem(); void removeAction(); };
  }
  const removeItem = host.addCommandCenterItem({ id: ID, title: TITLE, icon: "Clock", keywords: KEYWORDS, context: "agent", onSelect: defer });
  return () => { void removeItem(); };
}
