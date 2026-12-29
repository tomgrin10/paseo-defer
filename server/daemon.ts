import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import type { deferralOptions } from "./metadata";
import { homedir } from "node:os";
import { join } from "node:path";
import { refusesQueue } from "./send-queued";
import { isTargetGoneError } from "./target-gone";

/**
 * Short-lived daemon connections for the server runtime.
 *
 * A timer does not receive a `paseo` handle directly, so it uses the plugin's
 * lasting one (`rememberPaseo`). Before there is one, or when it fails, the
 * engine falls back to a short-lived daemon connection. A long-lived reconnecting fallback
 * socket kept the event loop alive and hung Paseo's "Stopping plugin" step, so
 * every such call still opens and closes its own connection.
 */
const CONNECT_TIMEOUT_MS = 10_000;

type SendOptions = ReturnType<typeof deferralOptions> & { activeTurnBehavior?: "queue" };

/** The fields of one agent snapshot the plugin reads; every daemon payload carries them. */
interface AgentLookup {
  workspaceId?: string | null;
  status?: string;
  provider?: string;
  /** Set once the session is archived. An archived session reports `closed` too. */
  archivedAt?: string | null;
}

export interface DaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  fetchAgents(): Promise<{
    entries?: readonly {
      agent?: {
        id?: string;
        title?: string | null;
        provider: string;
        status: string;
        lastUserMessageAt?: string | null;
        updatedAt?: string | null;
        archivedAt?: string | null;
      };
      project?: { projectName?: string | null; workspaceName?: string | null };
    }[];
  }>;
  listProviderUsage(): Promise<{
    providers?: readonly {
      providerId: string;
      windows?: readonly { id: string; resetsAt?: string | null; usedPct?: number | null }[];
    }[];
  }>;
  fetchAgent?(agentId: string): Promise<{ agent: AgentLookup } | null>;
  setWorkspaceLabel?(input: { workspaceId: string; label: { name: string; color: "blue" }; assigned: boolean }): Promise<unknown>;
  sendMessage(agentId: string, text: string, options?: SendOptions): Promise<unknown>;
}

interface DaemonClientModule {
  DaemonClient: new (options: {
    url: string;
    clientId: string;
    clientType: string;
    reconnect: { enabled: boolean };
    connectTimeoutMs: number;
    suppressSendErrors: boolean;
    capabilities?: Record<string, boolean>;
    password?: string;
  }) => DaemonClient;
}

/** Structural slice of PaseoApi, avoiding a Git-install-time client dependency. */
interface AuthenticatedPaseo {
  agents: {
    list(): ReturnType<DaemonClient["fetchAgents"]>;
    ref(agentId: string): {
      refresh(): Promise<{ agent: AgentLookup } | null>;
      send(text: string, options?: ReturnType<typeof deferralOptions>): Promise<unknown>;
      timeline?: unknown;
    };
  };
  providers: {
    listUsage(): ReturnType<DaemonClient["listProviderUsage"]>;
  };
  /** Newer hosts: a workspace handle that can assign a label by name (`LabelWorkspaces`). */
  workspaces?: unknown;
}

type LabelWorkspaces = {
  ref?(workspaceId: string): { setLabel?(name: string, options: { assigned: boolean }): Promise<unknown> } | undefined;
};

/**
 * The plugin host owns this API and has already authenticated its connection.
 * Remember the one that lasts as long as the plugin so timer-driven work can use
 * it without asking the user for a plaintext daemon password a second time. It
 * is borrowed, never disposed here.
 *
 * Only `server.paseo` (Paseo 0.23+), a lifecycle hook or an agent tool may be
 * remembered (`never-keep-a-calls-client`): since 0.23 an RPC's `context.paseo`
 * is closed when its handler returns. An RPC lends its own for the length of
 * the call instead (`withCallPaseo`).
 */
let authenticatedPaseo: AuthenticatedPaseo | null = null;
const calls = new AsyncLocalStorage<{ paseo: AuthenticatedPaseo | null }>();

export function rememberPaseo(paseo: AuthenticatedPaseo): void {
  authenticatedPaseo = paseo;
}

export function releasePaseo(paseo?: AuthenticatedPaseo): void {
  if (paseo !== undefined && authenticatedPaseo !== paseo) return;
  authenticatedPaseo = null;
}

export function hasRememberedPaseo(): boolean {
  return authenticatedPaseo !== null;
}

/** Runs one RPC's work with that call's client, which nothing can reach once the call has returned. */
export async function withCallPaseo<T>(paseo: AuthenticatedPaseo, work: () => Promise<T>): Promise<T> {
  const call: { paseo: AuthenticatedPaseo | null } = { paseo };
  try {
    return await calls.run(call, work);
  } finally {
    call.paseo = null;
  }
}

function currentPaseo(): AuthenticatedPaseo | null {
  return authenticatedPaseo ?? calls.getStore()?.paseo ?? null;
}

/** Whether a chat row can be written now: only a plugin's own client may, never a direct connection. */
export function canWriteRows(): boolean {
  return currentPaseo() !== null;
}

type RowTimeline = { append(row: unknown): Promise<unknown> };

/** The chat-row API on whichever client works at the moment of each append. */
export const rowApi = {
  agents: {
    ref: (agentId: string) => ({
      timeline: {
        async append(row: unknown): Promise<unknown> {
          let failure: unknown = new Error("No Paseo client is available yet.");
          for (const paseo of new Set([authenticatedPaseo, calls.getStore()?.paseo ?? null])) {
            if (paseo === null) continue;
            try {
              return await (paseo.agents.ref(agentId).timeline as RowTimeline).append(row);
            } catch (error) {
              if (isAnswer(error)) throw error;
              failure = error;
            }
          }
          throw failure;
        },
      },
    }),
  },
};

/** Present the SDK's authenticated API through the small surface the engine uses. */
function fromPaseo(paseo: AuthenticatedPaseo): DaemonClient {
  return {
    connect: async () => undefined,
    close: async () => undefined,
    fetchAgents: () => paseo.agents.list(),
    listProviderUsage: () => paseo.providers.listUsage(),
    fetchAgent: (agentId) => paseo.agents.ref(agentId).refresh(),
    // `queue` is newer than the oldest SDK types this builds against; an older host refuses it (`sendQueued`).
    sendMessage: (agentId, text, options) => paseo.agents.ref(agentId).send(text, options),
    // The host assigns by name and keeps an existing label's colour, so the label Defer created keeps its blue.
    async setWorkspaceLabel(input) {
      const handle = (paseo.workspaces as LabelWorkspaces | undefined)?.ref?.(input.workspaceId);
      if (typeof handle?.setLabel !== "function") throw new Error("Workspace labels are unavailable.");
      return handle.setLabel(input.label.name, { assigned: input.assigned });
    },
  };
}

/** The daemon answered: another connection would hear the same. */
function isAnswer(error: unknown): boolean {
  return isTargetGoneError(error) || refusesQueue(error);
}

/**
 * The host's client, and the plugin's own connection for any call that fails on
 * it, not only when there is no host client. Every call here may be made twice:
 * reads and labels by nature, a send because its message id is the same
 * (`server/no-answer.ts`). When the own connection can't open either, the first
 * error is the one reported.
 */
function withFallback(host: DaemonClient, direct: () => Promise<DaemonClient>, close: () => Promise<void>): DaemonClient {
  let failed = false;
  const call = async <T>(run: (client: DaemonClient) => Promise<T> | undefined): Promise<T> => {
    let failure: unknown = new Error("The daemon connection failed.");
    if (!failed) {
      try {
        return await (run(host) as Promise<T>);
      } catch (error) {
        if (isAnswer(error)) throw error;
        failure = error;
      }
    }
    let client: DaemonClient;
    try {
      client = await direct();
    } catch {
      throw failure;
    }
    const again = run(client);
    if (again === undefined) throw failure;
    failed = true;
    return again;
  };
  return {
    connect: async () => undefined,
    close,
    fetchAgents: () => call((client) => client.fetchAgents()),
    listProviderUsage: () => call((client) => client.listProviderUsage()),
    async fetchAgent(agentId) {
      const found = await call((client) => client.fetchAgent?.(agentId));
      if (found !== null || failed) return found;
      // "No such agent" from the host's client can also mean "in a workspace without a project": Paseo 0.22+ keeps those
      // from a plugin's own client (`every-agent-is-seen`). Only the own connection, which declares it, can tell.
      let client: DaemonClient;
      try {
        client = await direct();
      } catch {
        throw new Error("Paseo's plugin client can't see this session, and Defer's own connection couldn't check it.");
      }
      return client.fetchAgent === undefined ? null : client.fetchAgent(agentId);
    },
    setWorkspaceLabel: (input) => call((client) => client.setWorkspaceLabel?.(input)),
    sendMessage: (agentId, text, options) => call((client) => client.sendMessage(agentId, text, options)),
  };
}

let daemonClientModule: DaemonClientModule | null = null;

/**
 * Borrows Paseo's own daemon client from the host at runtime.
 *
 * The specifier is assembled rather than written as a literal so the plugin
 * compiler cannot resolve it at build time. That matters for distribution:
 * `paseo plugin add` installs from Git and deliberately runs no package
 * manager, so a statically imported dependency makes the plugin fail to
 * compile with "Could not resolve". The plugin subprocess's `require` resolves
 * from the daemon's own module graph, which always carries the matching
 * @getpaseo/client, so borrowing it also removes any chance of a version skew
 * between the plugin's copy and the daemon's protocol.
 */
function loadDaemonClientModule(): DaemonClientModule {
  if (daemonClientModule !== null) return daemonClientModule;
  const specifier = ["@getpaseo", "client", "internal", "daemon-client"].join("/");
  try {
    daemonClientModule = require(specifier) as DaemonClientModule;
  } catch (error) {
    throw new Error(
      `This Paseo host does not expose its daemon client (${specifier}), which Defer needs to read provider usage and deliver messages: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return daemonClientModule;
}

let cachedUrl: string | null = null;

const VM_PASSWORD_FILE = join(homedir(), "paseo-hub", "secrets", "daemon-password");

async function readPasswordFile(path: string, required: boolean): Promise<string | undefined> {
  try {
    const password = (await readFile(path, "utf8")).trim();
    if (password !== "") return password;
    if (required) throw new Error("PASEO_PASSWORD_FILE is empty.");
    return undefined;
  } catch (error) {
    if (required) {
      if (error instanceof Error && error.message === "PASEO_PASSWORD_FILE is empty.") throw error;
      throw new Error("PASEO_PASSWORD_FILE could not be read.");
    }
    return undefined;
  }
}

/**
 * Resolve the daemon's plaintext password without ever reading the bcrypt hash
 * in config.json or including a secret in logs/errors. The standard Paseo env
 * wins; an explicit secret file is next; the paseo-vm secret is a final
 * zero-configuration fallback for plugin subprocesses on hub hosts.
 */
export async function resolvePassword(): Promise<string | undefined> {
  const fromEnv = process.env.PASEO_PASSWORD?.trim();
  if (fromEnv) return fromEnv;

  const configuredFile = process.env.PASEO_PASSWORD_FILE?.trim();
  if (configuredFile) return readPasswordFile(configuredFile, true);

  return readPasswordFile(VM_PASSWORD_FILE, false);
}

async function resolveUrl(): Promise<string> {
  if (cachedUrl !== null) return cachedUrl;
  const fromEnv = process.env.PASEO_DAEMON_URL;
  if (fromEnv !== undefined && fromEnv !== "") {
    cachedUrl = fromEnv;
    return cachedUrl;
  }
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  let listen: string | undefined;
  try {
    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as {
      daemon?: { listen?: string };
    };
    listen = raw.daemon?.listen;
  } catch {
    // Fall through to the documented default.
  }
  cachedUrl = `ws://${listen ?? "127.0.0.1:6767"}/ws`;
  return cachedUrl;
}

async function connectDirect(): Promise<DaemonClient> {
  const { DaemonClient } = loadDaemonClientModule();
  const password = await resolvePassword();
  const client = new DaemonClient({
    url: await resolveUrl(),
    clientId: "paseo-defer",
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    suppressSendErrors: true,
    // Paseo 0.22.0+ hides agents in a workspace without a project from a client that doesn't declare this
    // (`every-agent-is-seen`). The host's own plugin client doesn't declare it either, so an agent it calls unknown is
    // looked up here (`withFallback`). Older hosts ignore it.
    capabilities: { projectless_workspaces: true },
    ...(password === undefined ? {} : { password }),
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await closeQuietly(client);
    throw error;
  }
}

/** Teardown must not mask the original result or error. */
async function closeQuietly(client: DaemonClient): Promise<void> {
  try {
    await client.close();
  } catch {
    // Nothing left to release.
  }
}

/** Runs `work` against a connection that is always closed before returning. */
export async function withDaemon<T>(work: (client: DaemonClient) => Promise<T>): Promise<T> {
  const client = await connectDirect();
  try {
    return await work(client);
  } finally {
    await closeQuietly(client);
  }
}

/**
 * Prefer Paseo's authenticated host connection for background reads, labels and
 * delivery. The short-lived direct connection takes over when there is none yet
 * (immediately after a daemon restart) and for whatever fails on it.
 */
export async function withAuthenticatedDaemon<T>(work: (client: DaemonClient) => Promise<T>): Promise<T> {
  const paseo = currentPaseo();
  if (paseo === null) return withDaemon(work);
  let opened: Promise<DaemonClient> | null = null;
  const close = async () => {
    const client = await opened?.catch(() => null);
    if (client) await closeQuietly(client);
  };
  try {
    return await work(withFallback(fromPaseo(paseo), () => (opened ??= connectDirect()), close));
  } finally {
    await close();
  }
}

/** Workspace labels go the same way, so a label pass on a working host opens no connection of its own. */
export const withLabelDaemon = withAuthenticatedDaemon;

/** `unknown`: the daemon could not answer for this agent right now; try again later. */
export type AgentState = "initializing" | "idle" | "running" | "error" | "closed" | "unknown";

/**
 * Current status per agent id. Absent means the session is gone: the daemon no
 * longer knows it, or it was archived. A `closed` session that is not archived is
 * only unloaded, and a message resumes it.
 *
 * The agent list is one page (the most recently updated agents, 200 on current
 * Paseo) and leaves out background agents, so an id missing from it is not yet
 * gone: each id in `wanted` that the page lacks is looked up on its own, and
 * only a lookup that answers "no such agent" leaves it absent.
 */
export async function readAgentStates(
  client: DaemonClient,
  wanted: readonly string[] = [],
): Promise<Map<string, AgentState>> {
  const payload = await client.fetchAgents();
  const states = new Map<string, AgentState>();
  const archived = new Set<string>();
  for (const entry of payload.entries ?? []) {
    const agent = entry.agent;
    if (agent?.id && !agent.archivedAt) states.set(agent.id, agent.status as AgentState);
    else if (agent?.id) archived.add(agent.id);
  }
  for (const agentId of new Set(wanted)) {
    if (states.has(agentId) || archived.has(agentId)) continue;
    const found = await lookUpAgent(client, agentId);
    if (found === "unknown") states.set(agentId, "unknown");
    else if (found !== null && !found.archivedAt) states.set(agentId, (found.status ?? "unknown") as AgentState);
  }
  return states;
}

/**
 * One agent by id: its snapshot, null when the daemon has no such agent, or "unknown".
 * An error that says the agent doesn't exist is an answer (null), not a failure to
 * ask: read as "unknown" it kept a gone session's message waiting forever.
 */
async function lookUpAgent(client: DaemonClient, agentId: string): Promise<AgentLookup | null | "unknown"> {
  if (client.fetchAgent === undefined) return null;
  try {
    return (await client.fetchAgent(agentId))?.agent ?? null;
  } catch (error) {
    return isTargetGoneError(error) ? null : "unknown";
  }
}

export interface SessionRow {
  id: string;
  title: string | null;
  provider: string;
  /** Daemon status string; kept loose because the daemon may add states. */
  status: string;
  /** "project / workspace", so a picker can tell two same-titled sessions apart. */
  workspaceLabel: string | null;
  lastActivityAt: string | null;
}

function instant(value: string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Live sessions a message could be deferred to, most recently active first. */
export async function readSessions(client: DaemonClient): Promise<SessionRow[]> {
  const payload = await client.fetchAgents();
  const rows: SessionRow[] = [];
  for (const entry of payload.entries ?? []) {
    const agent = entry.agent;
    if (!agent?.id || agent.status === "closed") continue;
    const place = entry.project;
    const label = [place?.projectName, place?.workspaceName]
      .filter((part): part is string => typeof part === "string" && part !== "")
      .join(" / ");
    rows.push({
      id: agent.id,
      title: agent.title ?? null,
      provider: agent.provider,
      status: agent.status,
      workspaceLabel: label === "" ? null : label,
      lastActivityAt: agent.lastUserMessageAt ?? agent.updatedAt ?? null,
    });
  }
  rows.sort((a, b) => instant(b.lastActivityAt) - instant(a.lastActivityAt));
  return rows;
}

const SESSIONS_TTL_MS = 5_000;
let sessionsCache: { at: number; rows: SessionRow[] } | null = null;

/**
 * Same list, cached briefly: the picker and the overview both poll, and each
 * miss costs a fresh daemon connection.
 */
export async function fetchSessions(): Promise<SessionRow[]> {
  const now = Date.now();
  if (sessionsCache !== null && now - sessionsCache.at < SESSIONS_TTL_MS) return sessionsCache.rows;
  const rows = await withAuthenticatedDaemon(readSessions);
  sessionsCache = { at: Date.now(), rows };
  return rows;
}

let pickerCache: { at: number; rows: SessionRow[] } | null = null;

/**
 * The sessions a person can pick, read on Defer's own connection: the host's plugin client leaves out agents in a
 * workspace without a project (`every-agent-is-seen`). Only for a screen someone has open; timer work keeps to
 * `fetchSessions`, which opens no connection. Without the own connection the host's shorter list is still useful.
 */
export async function fetchPickerSessions(): Promise<SessionRow[]> {
  if (pickerCache !== null && Date.now() - pickerCache.at < SESSIONS_TTL_MS) return pickerCache.rows;
  const rows = await withDaemon(readSessions).catch(() => fetchSessions());
  pickerCache = { at: Date.now(), rows };
  return rows;
}

const USAGE_TTL_MS = 60_000;
/** The provider's rolling window as Defer reads it: when it ends, and how much of it is spent. */
export interface SessionWindow {
  resetsAt: string | null;
  /** 0–100 when the provider reports it; only ever shown, never used to schedule. */
  usedPct: number | null;
}

const usageCache = new Map<string, { at: number; window: SessionWindow }>();

function selectWindow(
  payload: Awaited<ReturnType<DaemonClient["listProviderUsage"]>>,
  provider: string,
): SessionWindow {
  const entry = payload.providers?.find((candidate) => candidate.providerId === provider);
  // Provider integrations currently expose their rolling window as either
  // `five_hour` or `session`.
  const window =
    entry?.windows?.find((candidate) => candidate.id === "five_hour") ??
    entry?.windows?.find((candidate) => candidate.id === "session");
  const used = window?.usedPct;
  return {
    resetsAt: normalizeInstant(window?.resetsAt),
    usedPct: typeof used === "number" && Number.isFinite(used) ? Math.min(100, Math.max(0, used)) : null,
  };
}

/**
 * One canonical shape for a provider timestamp, which arrives with microseconds
 * and a numeric offset ("2026-09-02T15:50:00.309167+00:00"). Normalizing here,
 * at the only place such a value enters the plugin, keeps a stored anchor
 * comparable with a later read and keeps an unparseable value out of the queue,
 * where it would otherwise sit forever as a due date that never arrives.
 */
function normalizeInstant(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    console.error("[defer] provider reported an unreadable window reset; ignoring it");
    return null;
  }
  return new Date(ms).toISOString();
}

const PROVIDER_TTL_MS = 60_000;
/** Providers found by a lookup of their own, so a poll or a tick doesn't repeat it (and may not open a connection). */
const lookedUp = new Map<string, { at: number; provider: string }>();

/** Get the provider name and return it based on provided agent id */
export async function getProviderByAgentId(agentId: string | undefined): Promise<string | null> {
  if (agentId === undefined || agentId === "") return null;
  const listed = (await fetchSessions()).find((s) => s.id === agentId);
  if (listed !== undefined) return listed.provider;
  const known = lookedUp.get(agentId);
  if (known !== undefined && Date.now() - known.at < PROVIDER_TTL_MS) return known.provider;
  lookedUp.delete(agentId);
  // The session list is one page of recent, foreground agents; look the rest up
  // on their own before calling them gone. A failed lookup throws, so callers
  // keep waiting instead of settling a live session's message as gone.
  const found = await withAuthenticatedDaemon((client) => lookUpAgent(client, agentId));
  if (found === "unknown") throw new Error("The daemon could not look up this session.");
  // A closed (unloaded) agent still exists and resumes on the next message;
  // an archived one is gone, although it reports closed as well.
  if (found === null || found.archivedAt) return null;
  if (found.provider) lookedUp.set(agentId, { at: Date.now(), provider: found.provider });
  return found.provider ?? null;
}

/**
 * Whether the session is gone: the daemon doesn't know it, or it was archived.
 * A closed (unloaded) session still exists. Throws when the daemon can't answer.
 */
export async function isAgentGone(agentId: string): Promise<boolean> {
  if ((await fetchSessions()).some((s) => s.id === agentId)) return false;
  const found = await withAuthenticatedDaemon((client) => lookUpAgent(client, agentId));
  if (found === "unknown") throw new Error("The daemon could not look up this session.");
  return found === null || Boolean(found.archivedAt);
}

/**
 * End of the provider's rolling usage window ("Session" in Paseo's usage UI).
 * Cached, because the daemon fetches it from the provider upstream.
 */
export async function fetchSessionResetsAt(provider: string): Promise<string | null> {
  return (await fetchSessionWindow(provider)).resetsAt;
}

/** The same cached read, with the share of the window already used. */
export async function fetchSessionWindow(provider: string): Promise<SessionWindow> {
  const now = Date.now();
  const cached = usageCache.get(provider);
  if (cached !== undefined && now - cached.at < USAGE_TTL_MS) return cached.window;
  const window = await withAuthenticatedDaemon(async (client) => selectWindow(await client.listProviderUsage(), provider));
  usageCache.set(provider, { at: Date.now(), window });
  return window;
}

/** Same value, reusing a connection the caller already opened. */
export async function readSessionResetsAt(
  client: DaemonClient,
  provider: string,
): Promise<string | null> {
  const window = selectWindow(await client.listProviderUsage(), provider);
  usageCache.set(provider, { at: Date.now(), window });
  return window.resetsAt;
}

export function clearCaches(): void {
  usageCache.clear();
  lookedUp.clear();
  sessionsCache = null;
  pickerCache = null;
}
