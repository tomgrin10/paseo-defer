/** Proves every short-lived daemon connection receives the best available password. */
import * as esbuild from "esbuild";
import * as asyncHooks from "node:async_hooks";
import path from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instantiateBundle } from "./check-lib.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const built = await esbuild.build({
  entryPoints: [resolve(DIR, "server/daemon.ts")],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["node:fs/promises", "node:os", "node:path"],
  logLevel: "silent",
});
const CODE = built.outputFiles[0].text;

const failures = [];
function check(condition, description) {
  if (!condition) failures.push(description);
}

function load(files = new Map(), own = {}) {
  const options = [];
  const reads = [];
  const usageReads = [];
  class DaemonClient {
    constructor(input) {
      options.push(input);
    }
    async connect() { if (own.refuses) throw new Error("refused"); }
    async fetchAgents() { return { entries: own.agents ?? [] }; }
    async close() {}
    async listProviderUsage() {
      usageReads.push(true);
      return {
        providers: [
          {
            providerId: "provider-a",
            windows: [{ id: "session", resetsAt: "2026-09-02T15:00:00Z", usedPct: 86.4 }],
          },
          {
            providerId: "provider-b",
            windows: [{ id: "session", resetsAt: "2026-09-02T20:00:00Z" }],
          },
        ],
      };
    }
  }
  const graph = instantiateBundle(CODE, (id) => {
    if (id === "node:path") return path;
    if (id === "node:async_hooks") return asyncHooks;
    if (id === "node:os") return { homedir: () => "/home/paseo" };
    if (id === "node:fs/promises") {
      return {
        async readFile(file) {
          reads.push(file);
          if (files.has(file)) return files.get(file);
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      };
    }
    if (id === "@getpaseo/client/internal/daemon-client") return { DaemonClient };
    throw new Error(`Unexpected module ${id}`);
  });
  return { graph, options, reads, usageReads };
}

const previous = {
  url: process.env.PASEO_DAEMON_URL,
  password: process.env.PASEO_PASSWORD,
  passwordFile: process.env.PASEO_PASSWORD_FILE,
};

async function connect(runtime) {
  await runtime.graph.withDaemon(async () => undefined);
  return runtime.options[0];
}

try {
  process.env.PASEO_DAEMON_URL = "ws://127.0.0.1:6767/ws";

  process.env.PASEO_PASSWORD = " standard-secret ";
  process.env.PASEO_PASSWORD_FILE = "/run/paseo/password";
  let runtime = load(new Map([["/run/paseo/password", "file-secret\n"]]));
  check((await connect(runtime))?.password === "standard-secret", "PASEO_PASSWORD wins");
  check(runtime.options[0]?.capabilities?.projectless_workspaces === true, "every-agent-is-seen: agents in a workspace without a project are not hidden from Defer");
  check(runtime.reads.length === 0, "the password file is not read when the env password exists");

  delete process.env.PASEO_PASSWORD;
  runtime = load(new Map([["/run/paseo/password", "file-secret\n"]]));
  check((await connect(runtime))?.password === "file-secret", "PASEO_PASSWORD_FILE is supported");

  delete process.env.PASEO_PASSWORD_FILE;
  const vmFile = "/home/paseo/paseo-hub/secrets/daemon-password";
  runtime = load(new Map([[vmFile, "vm-secret\n"]]));
  check((await connect(runtime))?.password === "vm-secret", "the paseo-vm secret convention works");

  runtime = load();
  check(!("password" in (await connect(runtime))), "password is omitted when no source exists");

  const firstProvider = await runtime.graph.fetchSessionResetsAt("provider-a");
  const secondProvider = await runtime.graph.fetchSessionResetsAt("provider-b");
  const firstProviderAgain = await runtime.graph.fetchSessionResetsAt("provider-a");
  check(firstProvider === "2026-09-02T15:00:00.000Z", "the first provider's reset is selected");
  check(secondProvider === "2026-09-02T20:00:00.000Z", "a second provider does not reuse the first provider's cache");
  check(firstProviderAgain === firstProvider, "a provider reuses its own cached reset");
  check(runtime.usageReads.length === 2, "usage is fetched once per provider within the cache window");
  const firstWindow = await runtime.graph.fetchSessionWindow("provider-a");
  const secondWindow = await runtime.graph.fetchSessionWindow("provider-b");
  check(firstWindow.usedPct === 86.4 && firstWindow.resetsAt === firstProvider, "the window read carries the share already used");
  check(secondWindow.usedPct === null, "a provider that reports no share claims none");
  check(runtime.usageReads.length === 2, "the share comes from the same cached read");

  // `every-agent-is-seen`: the picker lists sessions in a workspace without a project, which only the own connection sees.
  const listed = id => ({ agent: { id, title: id, status: "idle", provider: "provider-a", updatedAt: "2026-09-02T15:00:00Z" }, project: id === "hidden" ? null : { projectName: "shop", workspaceName: "Gift cards" } });
  const hostClient = { agents: { list: async () => ({ entries: [listed("seen")] }) }, providers: {}, workspaces: {} };
  for (const refuses of [false, true]) {
    runtime = load(new Map(), { agents: ["seen", "hidden"].map(listed), refuses });
    runtime.graph.rememberPaseo(hostClient);
    const names = (await runtime.graph.fetchPickerSessions()).map(session => session.id).sort().join();
    if (refuses) check(names === "seen", `the picker still lists what the host shows when the own connection can't open: ${names}`);
    else check(names === "hidden,seen", `the picker lists a session in a workspace without a project: ${names}`);
    const opened = runtime.options.length;
    await runtime.graph.fetchPickerSessions();
    check(runtime.options.length === opened && opened === 1, `a second read within the cache window opens nothing: ${runtime.options.length}`);
  }
  runtime = load(new Map(), { agents: ["seen", "hidden"].map(listed) });
  runtime.graph.rememberPaseo(hostClient);
  await runtime.graph.getProviderByAgentId("seen");
  check(runtime.options.length === 0, "work that runs on a timer still opens no connection for a session the host shows");

  // Once any server handler or lifecycle hook has supplied Paseo's own API,
  // background work must reuse that authenticated connection. Opening a second
  // socket would require the plaintext daemon password all over again.
  runtime = load();
  const sdkCalls = [];
  const paseo = {
    agents: {
      list: async () => {
        sdkCalls.push("agents.list");
        return { entries: [] };
      },
      ref: (agentId) => ({
        refresh: async () => {
          sdkCalls.push(`agents.refresh:${agentId}`);
          return { agent: { workspaceId: "workspace-1" } };
        },
        send: async (text) => sdkCalls.push(`agents.send:${agentId}:${text}`),
      }),
    },
    providers: {
      listUsage: async () => {
        sdkCalls.push("providers.listUsage");
        return { providers: [] };
      },
    },
  };
  runtime.graph.rememberPaseo(paseo);
  await runtime.graph.withAuthenticatedDaemon(async (client) => {
    await client.fetchAgents();
    await client.listProviderUsage();
    await client.fetchAgent?.("agent-1");
    await client.sendMessage("agent-1", "later");
  });
  check(runtime.options.length === 0, "the authenticated Paseo API avoids a second daemon connection");
  check(
    sdkCalls.join("|") ===
      "agents.list|providers.listUsage|agents.refresh:agent-1|agents.send:agent-1:later",
    "background reads and delivery use the authenticated Paseo API",
  );
  runtime.graph.releasePaseo(paseo);
  await runtime.graph.withAuthenticatedDaemon(async () => undefined);
  check(runtime.options.length === 1, "the direct daemon connection remains the startup fallback");

  // The agent list is one page of recent foreground agents. An agent missing
  // from it is looked up on its own before it is called gone.
  runtime = load();
  const lookups = [];
  const snapshots = {
    "paged-out": { status: "idle", provider: "provider-b" },
    retired: { status: "closed", provider: "provider-a" },
    archived: { status: "closed", provider: "provider-a", archivedAt: "2026-12-01T08:00:00Z" },
  };
  const pagedPaseo = {
    agents: {
      list: async () => ({
        entries: [
          { agent: { id: "listed", provider: "provider-a", status: "running" } },
          { agent: { id: "listed-archived", provider: "provider-a", status: "closed", archivedAt: "2026-12-01T08:00:00Z" } },
        ],
      }),
      ref: (agentId) => ({
        refresh: async () => {
          lookups.push(agentId);
          if (agentId === "flaky") throw new Error("socket closed");
          if (agentId === "removed") throw new Error(`Unknown agent '${agentId}'`);
          if (agentId === "deleted") throw new Error("Agent not found");
          return snapshots[agentId] === undefined ? null : { agent: snapshots[agentId] };
        },
        send: async () => undefined,
      }),
    },
    providers: { listUsage: async () => ({ providers: [] }) },
  };
  runtime.graph.rememberPaseo(pagedPaseo);
  const states = await runtime.graph.withAuthenticatedDaemon((client) =>
    runtime.graph.readAgentStates(client, ["listed", "paged-out", "gone", "flaky", "paged-out", "retired", "archived", "listed-archived", "removed", "deleted"]),
  );
  check(!states.has("removed") && !states.has("deleted"), "a lookup that throws \"no such agent\", however worded, reads as gone, not unknown");
  check(states.get("listed") === "running", "a listed agent keeps its listed status");
  check(states.get("paged-out") === "idle", "an agent beyond the listed page is found by its own lookup");
  check(!states.has("gone"), "only an agent the daemon does not know reads as gone");
  check(states.get("flaky") === "unknown", "a failed lookup reads as unknown, so delivery waits instead of failing");
  check(states.get("retired") === "closed", "an unloaded session stays deliverable");
  check(!states.has("archived"), "an archived session reads as gone, although it reports closed");
  check(!states.has("listed-archived"), "an archived session on the listed page reads as gone");
  check(
    lookups.join("|") === "paged-out|gone|flaky|retired|archived|removed|deleted",
    "listed agents, listed archived agents and repeated ids are not looked up again",
  );
  check(
    (await runtime.graph.getProviderByAgentId("paged-out")) === "provider-b",
    "a session beyond the listed page still resolves its provider",
  );
  check((await runtime.graph.getProviderByAgentId("retired")) === "provider-a", "a closed (unloaded) session keeps its provider");
  check((await runtime.graph.getProviderByAgentId("archived")) === null, "an archived session has no provider");
  check((await runtime.graph.getProviderByAgentId("gone")) === null, "an unknown session has no provider");
  check((await runtime.graph.getProviderByAgentId("removed")) === null, "a session the daemon calls unknown has no provider");
  check((await runtime.graph.isAgentGone("removed")) === true, "a session the daemon calls unknown is gone");
  check((await runtime.graph.isAgentGone("archived")) === true, "an archived session is gone");
  check((await runtime.graph.isAgentGone("retired")) === false, "an unloaded session is not gone");
  check((await runtime.graph.isAgentGone("listed")) === false, "a listed session is not gone");
  await runtime.graph.isAgentGone("flaky").then(
    () => failures.push("a failed lookup must not answer whether a session is gone"),
    () => undefined,
  );
  await runtime.graph.getProviderByAgentId("flaky").then(
    () => failures.push("a failed session lookup must not read as a gone session"),
    () => undefined,
  );
  runtime.graph.releasePaseo(pagedPaseo);

  process.env.PASEO_PASSWORD_FILE = "/run/paseo/missing";
  runtime = load();
  await runtime.graph.resolvePassword().then(
    () => failures.push("an unreadable explicit password file must fail closed"),
    (error) =>
      check(
        String(error) === "Error: PASEO_PASSWORD_FILE could not be read.",
        "the explicit-file error reveals no secret material",
      ),
  );
} catch (error) {
  failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  for (const [key, value] of [
    ["PASEO_DAEMON_URL", previous.url],
    ["PASEO_PASSWORD", previous.password],
    ["PASEO_PASSWORD_FILE", previous.passwordFile],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

for (const failure of failures) console.error(`  ✗ ${failure}`);
if (failures.length > 0) {
  console.error("Daemon authentication check failed.");
  process.exit(1);
}
console.log("  ✓ daemon auth and provider-scoped usage caching behave");
