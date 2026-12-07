/**
 * "Defer a message" on Paseo 0.20+ (`client.addAction`): an agent action with no default key, so Settings → Shortcuts
 * lists it and the user can bind one; its Command Center row runs the action. Older Paseo keeps the plain row.
 */
import * as esbuild from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOptions, instantiateBundle } from "./check-lib.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(DIR, "index.client.tsx");

/** Reaches the client's own modules alongside `contribute`, in one graph. */
const EXTRA_EXPORTS = `
export { contributeDeferCommand } from "./client/defer-action";
`;

const failures = [];
function check(condition, description) {
  if (condition) return;
  failures.push(description);
}

const noop = () => undefined;
const stubs = {
  react: { useCallback: (fn) => fn, useMemo: (fn) => fn(), useRef: (v) => ({ current: v }), useState: (v) => [v, noop], useEffect: noop, useSyncExternalStore: (_s, get) => get(), createElement: noop },
  "react/jsx-runtime": { Fragment: "Fragment", jsx: noop, jsxs: noop },
  "react-native": { View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ScrollView: "ScrollView" },
  "@tanstack/react-query": { useQuery: noop, useMutation: noop, useQueryClient: noop },
  "@getpaseo/plugin/client/ui": { SettingsAction: () => null, SettingsCard: () => null, SettingsSection: () => null, SettingsSwitch: () => null },
  "@getpaseo/plugin": { defineSettings: (d) => d, settingsRpc: (id) => ({ read: { name: `settings.${id}.read` } }), defineRpc: (d) => d },
  "@getpaseo/plugin/client": { useRpc: noop, useAgent: noop, useWorkspace: noop },
  "@getpaseo/plugin/client/react-native": { Icon: noop, Modal: noop, useToast: noop },
};

async function loadClientGraph() {
  const source = readFileSync(ENTRY, "utf8");
  const built = await esbuild.build(buildOptions(ENTRY, DIR, `${source}${EXTRA_EXPORTS}`, "client"));
  const zod = await import("zod");
  return instantiateBundle(built.outputFiles[0].text, (id) => {
    if (id === "zod") return zod;
    if (!(id in stubs)) throw new Error(`Module "${id}" is not available in plugin client code`);
    return stubs[id];
  });
}

/** A host that offers the contribution, and one that predates it. */
function fakePlugin(actions) {
  const registered = [];
  const items = []; const acts = []; const bindings = [];
  const plugin = {
    handle: noop,
    addSettingsScreen: () => noop,
    addSurface: () => noop,
    addSidebarItem: noop,
    addWorkspacePanel: noop,
    addAgentPanel: () => noop,
    addScreen: () => noop,
    addSidebarHeaderItem: () => noop,
    addCommandCenterItem: (item) => { const r = { item, live: true }; items.push(r); return () => { r.live = false; }; },
    ...(actions ? {
      addAction: (action) => { const r = { action, live: true }; acts.push(r); return () => { r.live = false; }; },
      addKeybinding: (binding) => { bindings.push(binding); return noop; },
    } : {}),
    addSlashCommand: (contribution) => registered.push(contribution),
    addComposerPill: () => noop,
    addAttachmentSource: noop,
    addTheme: noop,
    addTimelineTransformer: noop,
    addTimelineRenderer: noop,
    paseo: {
      agents: { list: async () => ({ entries: [] }), subscribe: () => noop },
    },
    rpc: async () => ({ items: [], settings: { pillMode: "always" } }),
    openPanel: noop,
    openScreen: noop,
    openSettings: noop,
  };
  return { plugin, registered, items, acts, bindings };
}


try {
  const graph = await loadClientGraph();

  // Paseo 0.20+: an agent action, no default key, its row runs it.
  const now = fakePlugin(true);
  const stop = graph.default(now.plugin);
  const action = now.acts.find((a) => a.action.id === "defer-message")?.action;
  check(!!action, "a host with actions gets the Defer a message action");
  check(action?.title === "Defer a message", "it keeps its title");
  check(action?.context === "agent", "it belongs to the focused session");
  check(now.bindings.length === 0, "it ships with no key: the user picks one in Settings → Shortcuts");
  const row = now.items.find((r) => r.item.id === "defer-message")?.item;
  check(row?.action === "defer-message" && !("onSelect" in (row ?? {})) && !("title" in (row ?? {})), "its Command Center row runs the action");
  check(Array.isArray(row?.keywords) && row.keywords.includes("later"), "the row keeps its keywords");
  check(now.items.some((r) => r.item.id === "defer-message-to-session" && typeof r.item.onSelect === "function"), "the overview row stays a plain row");
  const opened = [];
  await action?.run?.({ context: "agent", agent: { id: "agent-7" }, openPanel: (id) => opened.push(id) });
  check(opened[0] === "defer", "running it opens the Defer panel, offering the session's draft as before");
  await stop?.();
  check(now.items.every((r) => !r.live) && now.acts.every((a) => !a.live), "cleanup removes the row and the action");

  // Older Paseo: the plain row.
  const old = fakePlugin(false);
  graph.default(old.plugin);
  const oldRow = old.items.find((r) => r.item.id === "defer-message")?.item;
  check(oldRow?.title === "Defer a message" && typeof oldRow?.onSelect === "function" && oldRow?.context === "agent", "older Paseo keeps the plain row");
  const oldOpened = [];
  oldRow?.onSelect?.({ agent: { id: "agent-8" }, openPanel: (id) => oldOpened.push(id) });
  check(oldOpened[0] === "defer", "the plain row opens the Defer panel");
} catch (error) {
  failures.push(`could not run: ${error?.stack ?? error}`);
}

if (failures.length) {
  console.error(`check-action: ${failures.length} failed`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("check-action: ok");
process.exit(0);
