# Repository instructions

## Project

- This is the trusted, unsandboxed Paseo plugin `paseo-defer`; minimum supported Paseo is 0.14.0.
- Check the current plugin docs at `https://paseo.sh/docs/plugins.md` and `https://paseo.sh/docs/plugins/reference.md` before changing runtime code.
- Never commit credentials, queued messages, daemon configuration, logs, or local paths.

## Code boundaries

- Keep `index.client.tsx` and `index.server.ts` focused on contribution wiring.
- `client/`: React Native UI and client hooks. Use `theme.colors` for text/backgrounds and `layout.compact` for responsive spacing.
- `server/`: Node APIs, filesystem access, daemon connections, and backend behavior.
- `shared/`: Zod RPC contracts and plain values safe in both runtimes.
- On Paseo 0.16 (`supportsComposerItem`: the host has `addComposerItem`, `useComposer` and `Action`), a phone still gets the pill: Paseo folds every composer item into the overflow sheet behind the model button when `useIsCompactFormFactor()` is true (Unistyles breakpoint `xs`/`sm`, below 600px; on web tracked by `matchMedia("(min-width: 600px)")`), so `client/form-factor.ts` follows exactly that query (`Dimensions` on native) and `contributeClient` registers pills only while `itemMode()` is false (compact), removing them the moment the window widens; the item renders nothing from that same source (not from `props.layout.compact`, so a disagreeing native width can never leave a session with no control), so Defer is never in the phone sheet and never shown twice. Crossing into compact closes any open Defer dialog (`closeAll`), or it would reopen by itself on widening. Re-check the breakpoint against the host's `isCompactBreakpoint` when Paseo moves. On a desktop-width window `client/pill.tsx` registers no pills: it registers one composer item from `client/composer-item.tsx`, which renders the host's own `Action` (toolbar icon, or a row in the composer's overflow sheet) and opens Paseo's `Modal` with `DeferPopoverBody` (`inDialog`). A composer item is not told which agent it belongs to, so the entrypoint still follows the session stream and tags each live session that lacks it with `metadata["defer.agentId"] = id` (`client.paseo.agents.ref(id).setMetadata`, once per session per client, never when already tagged); the item reads it from `useComposer().agent.metadata` and draws nothing without it, in a draft, or on New workspace. The item reads `pillMode` on the store's announcement, so `sync()` marks the queue read *before* `store.replaceItems` (a hidden "Every session" control until the next poll was the bug). A wide composer mounts the item twice (toolbar plus overflow sheet), so only the first mounted instance per session draws the dialog. `withButtonVisibility` gates `addComposerItem` on `enable_composer_button` like the pill. On older hosts, `client/pill.tsx` registers the composer pill; `client/popover.tsx` is what actually draws when it is pressed. The live v0.8 app renders a composer pill purely from `button` (icon, label, `behavior`) — it never reads the legacy top-level `Component`/`onPress` fields the contribution also carries, so `contributeClient`'s hand-rolled preview card, its hover timers and its `cardPressedAt`/`CARD_ECHO_MS` echo-guards are dead code on the host this plugin targets, kept only for a hypothetical pre-descriptor host. What actually opens on press is `button.behavior: { kind: "popover", Content: DeferPopoverContent }`, a host-native popover anchored to the pill (positioning and dismissal owned by Paseo, the same primitive header-button menus use) rather than a workspace tab. Paseo 0.20 stopped padding and scrolling popover bodies (getpaseo/paseo#12088), so the body is drawn in the kit's `popover-canvas` (vendored at `client/popover-canvas`, built once in `contributeClient`): on 0.20+ it pads 12px, scrolls the body and pins the phone's "All deferred messages" button below it; on older Paseo it passes the body through, so nothing doubles. `DeferPopoverContent` narrows `PluginButtonContentProps` to the agent-context variant once, before any hook runs, then renders this session's waiting items above a `DeferComposer` and calls `close()` once a message is queued. Under the default `pillMode: "always"` the entrypoint keeps one registration per *live session* — not per queue — because the pill is the plugin's only in-session UI. Under `pillMode: "waiting"` only a session with a queue carries one. The entrypoint therefore tracks the agent stream itself and must drop a registration when a session closes, is removed, or moves workspace. Start that stream with an owned `agents.list({ subscribe: {} })` observation and release its handle during cleanup; `agents.subscribe()` alone is only a local listener and receives no newly created agents on current Paseo. The button's `icon` is a live component (`PillIcon`, the draining timer glyph) that reads the same store as the label, and its `title` is a short summary (`2 deferred · next 4:42 PM`) because the host also uses it as the phone sheet's title. The same poll publishes the queue to `client/live.ts` for the sidebar row; keep one poll. On Paseo 0.17.1+ (`addWorkspaceRowBadgeItem` and `WorkspaceRowBadge`, feature-detected), `client/row-badge.tsx` puts that queue on each sidebar workspace row in the pill's words (`pillLabel`, muted, nothing when none wait). It learns which workspace a message belongs to from the same agent stream: the entrypoint keeps every listed session's workspace, closed ones too, and hands it to `live.placeAgents`. Never open a second agent list or read an agent to place it, which would wake a dormant one. Hiding it is the host's own Show-menu toggle, not a Defer setting.
- **Invariant: client bundles never open a full directory listing on mount; read host client state (`client-reads-host-state`).** Paseo's own lists come from its replica cache, so an `agents.list` / `workspaces.list` observation a plugin opens on app open is the whole directory on the phone's socket and the daemon's main thread in the first seconds of every open. On a host with declarative pill items and client-state hooks (`supportsPillItem` in `client/pill-item.tsx`: `addComposerPillItem`, `useAgent`, `useAgents`; Paseo 0.20+), `contributeClient` follows no agent stream: it registers one pill item, which the host mounts per *visible* agent tab with its `agentId`. The item draws nothing; it reads that agent's status and `AGENT_TAG` with `useAgent` and reports the live session as on screen, so `sessions` holds only the visible live sessions and the usual reconcile keeps one descriptor pill (`addComposerPill`) each, removed when the tab leaves the screen or the session closes, and tags it for the composer control on wide and compact layouts alike. Keep the descriptor rather than drawing `ComposerPill` from the item: the host shows a pill item's fixed registration `title` as the phone sheet title for every session, while the descriptor's `title` updates live with the summary (`2 deferred · next 4:42 PM`). The row badge places waiting messages with one `useAgents` for all rows (`ClientStateRowBadge`, mounted only while something waits; `row-costs-nothing`). Data missing from the snapshots is fetched lazily for the one agent and moment that needs it, never the directory on mount; a feature that truly needs the full list opens it only while its UI is shown and releases it when closed. The stream described above stays only as the older-host fallback. `check-no-listing.mjs` guards it.
- A `sessionReset` item is anchored to the provider's reported window end, which is re-derived on every upstream read and so differs by milliseconds between reads of the *same* window. Compare those instants with `SAME_WINDOW_MS` of slack, never as strings or for exact equality; a real rollover moves the end by hours. Normalize any provider timestamp through `server/daemon.ts`'s single entry point so one shape reaches the queue.
- Timing lives in `shared/format.ts`, parsers included, so both runtimes and every check read the same rules. Any user-facing clock time must go through `formatClock`, which follows the device's own 12- or 24-hour convention; never hard-code a 24-hour string. Explicit dates use the unambiguous local `YYYY-MM-DD` field and `parseLocalDateTime`; a blank date retains the next-matching-time behavior. Provider reset labels go through `formatResetLabel`: show the clock inside the next 24 hours and a locale-aware calendar date after that. Keep `formatDuration` output parseable by `parseDuration`, since an edit round-trips a typed wait through its own label to avoid re-anchoring it.
- The component draws *inside* the host pill's own padding, so its hover region has to cancel that padding with an equal negative margin (`HOST_PILL_INSET`) or the pointer is only answered over the label. Mirror `composerPillStyles` in `packages/app/src/composer/pill-styles.ts` if the host chrome changes.
- `index.client.tsx` owns client registrations including `/defer`; `index.server.ts` owns RPC handlers. `check-bundles.mjs` guards the directory boundary.
- `client/handoff.ts` carries the text already typed in a session's composer into the Defer box, because Paseo hands a plugin no composer state: `onPress` takes no arguments and neither the pill nor the panel props carry the draft. It reads the app's *own* persisted draft store (`localStorage["paseo-drafts"]`, records keyed `agent:<serverId>:<agentId>`, only a lifecycle `active` record holds live text), so it works on the desktop and web apps and quietly finds nothing anywhere else. Treat every read as best effort — a moved schema must read as "no draft", never as an error — and keep it a *copy*: the app's in-memory draft is the source of truth and does not watch its own storage, which is why the composer says the prompt box still holds the text. Re-check the shape against `packages/app/src/stores/draft-store` when the supported Paseo version moves, and drop the whole file for the host API once 0.15 support ends. On Paseo 0.16, `client/host-composer.ts` holds the host's `client.composers({ agentId })` (attached from the raw host context in `index.client.tsx`, feature-detected): `readComposerDraft` prefers the live prompt, and after a successful `defer.create` of text that is still exactly what was taken from the prompt box (an offer with `fromComposer: true`, not a `/defer` line), `clearComposerIfUnchanged` empties the box, but only if it still holds that text. Never clear before the create resolves or on failure.
- `client/refresh.ts` is the in-app notifier between the Defer views and the pill. Paseo has no server-to-client push for plugin state, so a mutation must call `notifyDeferChanged()` or the pill stays stale for a poll interval.
- Add nothing to `dependencies`. The server bundle must compile with no installed packages or `paseo plugin add` breaks; `server/daemon.ts` borrows Paseo's daemon client from the host through a runtime `require` for exactly that reason. `check-gitinstall.mjs` enforces it.
- Background reads and delivery must prefer the authenticated `PaseoApi` remembered from server handlers and lifecycle hooks. The startup fallback is a short-lived direct daemon connection and must use `server/daemon.ts`'s `resolvePassword()`: prefer `PASEO_PASSWORD`, then `PASEO_PASSWORD_FILE`, then `~/paseo-hub/secrets/daemon-password`. Never log, persist, return, or interpolate the resolved password into an error, and never dispose the host-owned API.
- Preserve the versioned `queue.json` and `settings.json` schemas and the `$PASEO_HOME/plugin-data/defer` data path; add migrations for incompatible changes. Paseo has no plugin-settings API, so preferences are the plugin's own file, carried to clients on `defer.list` because the pill already polls it.
- **Invariant: Defer works the same without Follow-up (`attention-works-without-follow-up`).** `server/attention.ts` hands each failed message to Follow-up's Needs you (`follow.attention-set`, kit `call-plugin`) when the queue file changes, and resends every half hour (TTL 1 h) only while one waits. It adds a row and changes nothing of Defer's own: the Not sent card, the list and the pill never read the answer. It sends the agent id only: never read an agent to find its workspace (that can wake a dormant one). A row says which message it was: its detail quotes the message's first words (`messagePreview`, at most `PREVIEW_CHARS`), when it was due (`formatDueClock`) and why it failed, so two rows about one gone session can be told apart. That preview goes only to the row, never to a log.
- **Invariant: workspace labels only on change (`labels-only-on-change`).** The engine ticks every 15 s and calls `lifecycle.refreshLabels`, which is `WorkspaceLabels.refreshIfChanged()`: with the waiting agents unchanged since the last successful pass (and no error), a tick opens no daemon connection and sends no `setWorkspaceLabel`. A full pass runs on a changed waiting set, after a failed pass, on every explicit `refresh()` (handlers, agent tools) and every `REPLACE_MS` (10 min) to follow a session that moved workspace without a queue change. Acknowledged assignments live on the manager across passes, so a pass never re-sends a label it already set (each send is a workspace update broadcast to every client); a lost acknowledgement is never recorded, so it is retried, and ownership is still written to `workspace-labels.json` before each assignment. Passes go through `withLabelDaemon`: the remembered authenticated `PaseoApi` (`workspaces.ref(id).setLabel`, which keeps the existing label's colour) when present, the direct connection only before any handler or hook has run. `check-label-churn.mjs` guards it.
- Keep daemon connections short-lived and ensure every timer/resource is released by plugin cleanup. Do not log secrets or message bodies.
- Do not restart the daemon to load changes, and do not enable plugins or edit Paseo daemon config without explicit permission. The web-UI check in `Verify changes` needs no config change: its loopback origin is a permanent allowlist entry.

## Verify changes

Never restart the Paseo daemon; it can kill the agent doing the work. Reloading the plugin is safe.

### 1. Local checks

```sh
npm ci
npm run verify
```

`test` runs eighteen checks, each guarding something typecheck cannot see; `verify` runs typecheck and then `test`. Keep them passing and keep `check-lib.mjs` aligned with the Paseo version in the README badge, since every check models Paseo's compiler from it.

| Check | Guards |
| --- | --- |
| `check-bundles.mjs` | The dual-bundle boundary, and the app's own registration validation. A server identifier in `contribute()`'s shared body silently drops every contribution. |
| `check-format.mjs` | The timing parsers and every label built from them (pill text, row times, day groups, +10m, Recent activity, the timer glyph), against a fixed `from` and an explicit clock convention: a bare wait is minutes, a bare 1–12 on an AM/PM device takes the sooner half of the day, explicit `YYYY-MM-DD` dates preserve the chosen local day, and a shown wait or time can be typed straight back in. It also covers the `/defer` line: only a leading word that can *only* be a time is taken as one, a colon means the time of day, and a line naming no time comes back with none rather than a guess. |
| `check-engine.mjs` | The scheduler's due-selection, against a stubbed store and daemon. A `sessionReset` item must fire on the rollover and not on a re-read of the same window: the provider re-derives the reset instant on every upstream read, so comparing it exactly sent messages hours early. It also covers first-window adoption and a daemon that cannot answer. |
| `check-timeline.mjs` | Stable queued timeline rows, the countdown card's +10m / Send now / Edit / Cancel and a failed card's Dismiss, Defer's agent-tool chat rows, edit updates, invisible settled rows, restart and lost-ack cleanup, bounded previews, renderer and invisible settled rows; a waiting message whose session is gone settled once (never re-appended), and failed appends backing off (1 min, doubling to 30 min). |
| `check-delivery.mjs` | Deferral context attachments for every trigger, fresh edits, atomic delivery claims, cancellation/rescheduling races, busy-session waits, and a session whose lookup failed waiting rather than failing as gone, every wording of "no such agent" settling with the one plain reason, and `settleGoneTarget` settling only a confirmed-gone session. |
| `check-labels.mjs` | Deferred workspace aggregation, saved ownership across reloads, lost acknowledgements, workspace moves, cancellation races, other-label preservation, and resource cleanup. |
| `check-label-churn.mjs` | `labels-only-on-change`: N engine ticks with an unchanged waiting set open 0 connections and send 0 labels; an explicit pass re-sends nothing acknowledged; a new waiting agent, a cancelled one and a move found after `REPLACE_MS` still label correctly; `withLabelDaemon` uses the host's workspace handle and opens no connection, falling back to the direct one; the engine tick and the labels are wired to exactly those. |
| `check-daemon-auth.mjs` | The provider-scoped usage cache, including the share of the window already used; reuse of the host's authenticated `PaseoApi` for background reads and delivery; agents beyond the agent list's single page (or hidden from it) looked up by id, with a failed lookup waiting rather than reading as gone; and direct-fallback password precedence and secrecy without leaking the password. |
| `check-composer.mjs` | The composer's timing controls, including explicit delivery dates, the send time named under them, the copied-draft warning, the usage share on the reset option, an edit that opens on **Keep** (the message's own time), mounted against a small hook runtime and pressed: which trigger each option builds, that the AM/PM controls appear only on an AM/PM device, and that editing the text of a typed wait does not re-anchor it. It also covers a handed-over composer draft filling an empty box and never overwriting a message being written, and on a modelled 0.16 host: the live prompt preferred over the draft store, the prompt box emptied only after a successful create, and left alone when it changed meanwhile, the create failed, the Defer text was rewritten, or the text came from `/defer`. Runs itself once per clock convention under `LC_ALL`. |
| `check-send-now.mjs` | Panel, popover, and overview scheduling handlers: duplicate-click protection, pending state, idle-only feedback, per-view invalidation, server/network failures and refresh recovery. |
| `check-handoff.mjs` | The composer hand-over: the app's draft-store shape, including the emptied record a send leaves behind, and an offer that survives until the panel mounts, is handed over exactly once, expires, and never reaches another session. |
| `check-slash.mjs` | The `/defer` command, against a host new enough to offer it — which no other check models, since `check-bundles.mjs` deliberately models one without it. What each line queues, and that a line missing the time or the message opens the panel carrying what *was* written instead of inventing the rest. |
| `check-composer-item.mjs` | The 0.16 composer control: one item instead of pills only on a host with all three of `addComposerItem`, `useComposer` and `Action`; a phone (the host's `(min-width: 600px)` query, or `Dimensions` on native) keeps one pill per live session and an item that draws nothing, and repeated crossings swap them without a duplicate registration or a leaked listener; each live untagged session tagged with its own id exactly once and nothing else written; no control in drafts, New workspace or untagged composers; titles; `pillMode`; and the saved mode in place when the first queue read is announced. |
| `check-row-badge.mjs` | The 0.17.1 workspace-row badge: registered only with both `addWorkspaceRowBadgeItem` and `WorkspaceRowBadge`; each row reads like the pill for every waiting message of its sessions, closed ones included, and draws nothing otherwise; moves and removals carry messages along; no extra agent list (the pill's observation is reused); cleanup removes it. |
| `check-no-listing.mjs` | `client-reads-host-state`: on a 0.20+ host, no `agents.list`, `agents.subscribe` or `workspaces.list` on mount, refresh or cleanup in either layout; one pill item; a descriptor pill only for sessions on screen, per `pillMode`, none on a closed session, on a wide window or before the saved mode is read, gone on unmount; its title (the phone sheet title) the live summary; each live untagged session tagged once. |
| `row-rows.test.mjs` | `row-costs-nothing`: the row badge drawn with real React on 200 workspaces and 1,000 agents: one agent's change is one look at the agents and no drawing; a queue reading draws only the rows whose messages changed; messages follow their session when it moves, closes or goes, also after the row that carries the reading leaves the screen. |
| `check-pill.mjs` | The composer-pill entrypoint: a pill per live session in each `pillMode`, sessions that close, are removed or move workspace, and every timer and subscription released on cleanup. It also asserts the registered `button.behavior` is `{ kind: "popover", Content }` — the part the live app actually renders — and, calling the legacy `Component` as a plain function against a fake React, still covers that fallback's own wiring: the preview card's open/close/open-the-panel behaviour, the composer draft travelling with each press, the card's quick-defer chips, and the hover region reaching the host pill's edges. |
| `check-attention.mjs` | `attention-works-without-follow-up`: a failed message goes to Follow-up's Needs you (agent id only, its first words and due time in the detail, Dismiss calls `defer.delete`) only through `follow.attention-set`; Follow-up missing, too old, slow or unreachable leaves Defer unchanged; a queue with nothing failed never connects; no client file reads the answer. |
| `check-gitinstall.mjs` | That `paseo plugin add` compiles the plugin with no `node_modules`. It also warns about source files that are not committed yet, which a Git install would miss. |
| `check-teardown.mjs` | That the subprocess can exit after cleanup. A leaked timer leaves the plugin stuck `Stopping` and wedges reload for the life of the daemon. |

When changing a check, confirm it still fails for the right reason: break the thing on purpose, watch it fail, then restore. A check that cannot fail is worse than no check.

### 2. Load it

```sh
paseo plugin reload paseo-defer
paseo plugin ls
paseo plugin logs paseo-defer
```

Require `running`, no `ERROR` column, and a `Plugin ready` log with no stack traces.

### 3. Backend, over the protocol

Reaches the RPCs without any UI, which is the fastest way to prove the borrowed daemon client resolved and the provider-usage read works. Run it from the plugin directory so `@getpaseo/client` resolves from the dev dependencies.

```js
// probe.tmp.mjs — delete when done
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
const c = new DaemonClient({ url: "ws://127.0.0.1:6767/ws", clientId: "defer-probe",
  clientType: "cli", reconnect: { enabled: false }, connectTimeoutMs: 10000, suppressSendErrors: true,
  ...(process.env.PASEO_PASSWORD ? { password: process.env.PASEO_PASSWORD } : {}) });
await c.connect();
try {
  const call = (m, i) => c.invokePluginRpc("paseo-defer", m, i);
  // The reset is read from the provider of the session named here, so pass any live
  // session id (`paseo ls`); without one, sessionResetsAt is null by design.
  console.log(await call("defer.list", { usageAgentId: process.env.PROBE_AGENT_ID }));
  console.log((await call("defer.sessions", {})).sessions.length);
} finally { await c.close(); }
```

Run it with `PROBE_AGENT_ID=<a live session id>`. `usageError: null` with a real `sessionResetsAt` is the signal that matters: it only works through the host-provided daemon client.

When testing `defer.create`, target a session that is **not** the one you are working in, use a trigger hours away so nothing is ever delivered, and cancel it afterwards. A delivered test message lands in someone's real conversation.

### 4. Git install

Proves the published install path without pushing anything. `paseo plugin add` accepts `file://` URLs.

```sh
rm -rf /tmp/defer-work /tmp/defer-remote.git
mkdir -p /tmp/defer-work && cp *.ts *.tsx *.mjs *.json *.md LICENSE /tmp/defer-work/
rm -f /tmp/defer-work/package-lock.json
cd /tmp/defer-work && git init -q && git add -A \
  && git -c user.email=t@l -c user.name=t commit -qm snapshot
cd /tmp && git clone --bare -q /tmp/defer-work /tmp/defer-remote.git
paseo plugin add file:///tmp/defer-remote.git --id defer-gittest
paseo plugin ls        # defer-gittest must be running
paseo plugin status defer-gittest
```

The data path is fixed at `$PASEO_HOME/plugin-data/defer`, so a second install shares the real queue and runs a **second scheduler over it**. Keep this check short, and do not run it while anything is waiting that you would mind being delivered twice or early.

Confirm the managed checkout under `~/.paseo/plugins/defer-gittest/*/checkout` has **no** `node_modules`, then run the §3 probe against `defer-gittest` as well. Clean up with `paseo plugin remove defer-gittest` and delete both temp directories.

### 5. Web UI

Paseo's hosted app cannot reach a local daemon from a browser: Chrome blocks an insecure loopback WebSocket from an HTTPS page and the daemon sends no Private-Network-Access header. The daemon's own bundled web UI is off by default and enabling it needs a restart. So serve Paseo's own bundle over loopback instead.

`http://127.0.0.1:8787` is a standing entry in this daemon's `daemon.cors.allowedOrigins`, so there is normally nothing to change and nothing to restore. Serve the bundle on that exact port — the origin is what is allowlisted, not the directory.

```sh
python3 -m http.server 8787 --bind 127.0.0.1 \
  --directory "/Applications/Paseo.app/Contents/Resources/app-dist" &
# open http://127.0.0.1:8787/ — it auto-connects to localhost:6767
```

`http.server` has no single-page-app fallback, so deep links 404. Always load `/` and click through. The app's own settings, including the theme, live in that origin's `localStorage`, so switching theme there does not touch the desktop app. Stop the server when you are done.

If the app loads but never connects — or you are on a machine that has never run this check — confirm the origin is allowlisted before touching anything else. An allowed origin completes the upgrade; a rejected one is refused outright:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -m 5 \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" -H 'Origin: http://127.0.0.1:8787' \
  http://127.0.0.1:6767/ws       # 101 (then curl holds the socket open and times out); 403 means not allowlisted
```

Adding the entry, or restoring a removed one, is a config edit: ask the owner first, apply it with `paseo reload --json` rather than a restart, and say whether it is meant to stay.

What to assert, in order:

1. **Deferred** appears in the sidebar with the next send on the right (`2 · 4:42 PM`); opening it shows a status title (`3 messages waiting`) and a line ending `Session resets HH:MM (NN% used)`, which is the live provider-usage read.
2. Press **New message**, pick a session, type a message, choose a trigger hours away, press **Defer**. The row appears under its day group (`Today`, `Tomorrow`, `At session reset`). Then check the typed routes: **In…** with `3` must read `Sends today at … · in 3m`, and **At…** must offer an optional `YYYY-MM-DD` date and a time prompted in the device's own convention — `21:30` on a 24-hour device, `9:30 PM` with **AM**/**PM** controls on an AM/PM one — resolving to a named day and time as you type. Enter a date at least a week away and confirm the line names that day; clear it and confirm the same time resolves within the next 24 hours. Every preset also names its send time under the options. Leave these unqueued unless the wait is long enough to cancel afterwards.
3. Press the session link under that row. It navigates to the session — this and step 7 are the only tests of the `navigation` capability, which is undefined on older hosts.
4. Type something into a session's own prompt box and press its **Defer** pill: the popover opens holding that text, with a line saying it was copied and the prompt box still has it. Type in the Defer box, close and reopen the popover, and the typed message must survive. (Only the desktop and web apps keep drafts where the plugin can read them; on iOS the box opens empty.)
5. The pill sits directly above that session's composer, showing the timer glyph and the next send: `in 47m` inside the hour, the clock time after that, `2 · …` with more than one. Open a session with nothing deferred: the same pill reads `Defer` with a plain clock. In **Settings → Plugins → Defer → Display**, set **Composer button** to **Only while messages wait** — every `Defer`-only pill must disappear within a poll while the queued session keeps its pill — then **Off**, then back to **Every session**.
6. The session's chat shows an outlined card per waiting message: the clock time, a live countdown (seconds in the last minute), the text, and **+10m**, **Send now**, **Edit**, **Cancel**. **+10m** moves the time ten minutes later and the pill follows within a poll. A reset trigger offers no **+10m**.
7. Defer a second message from ⌘K **Defer a message**. Pressing **Defer** must land back on the session's transcript with a toast naming the clock time, leaving the Defer tab open but unfocused. Then **Edit** a waiting row: saving a change must *not* navigate.
8. Press **Cancel** on both. The cards disappear, **Recent activity** lists them as `Cancelled` in the muted colour, and the pill goes back to reading `Defer` rather than going blank or vanishing.
9. On a phone-width window (under 600px) Paseo 0.16 shows the pill, not a toolbar control, and the model button's sheet has no Defer row. The popover opens as a bottom sheet titled with the pill's summary (`2 deferred · next 4:42 PM`), and the screen's row actions stack under each message.
10. **⌘K** with `defer` typed: the `Defer` section sorts above **Agents** and **Files**.
11. `/defer` in the composer lists the command, `/defer 2h ship it` queues it and turns the pill into a countdown without opening anything, and `/defer ship it` opens the panel holding `ship it` with no timing chosen.

Check both a light and a dark theme, and a narrow window for the compact layout. Screenshot anything visual.

## Release notes and channels

Publishing runs paseo-plugin-kit's reusable workflow (`.github/workflows/publish-npm.yml` calls `tomgrin10/paseo-plugin-kit/.github/workflows/publish-npm.yml@vX`). It uses the `paseo-kit` bin from the `paseo-plugin-kit` devDependency. Bump the workflow tag and the devDependency together.

- **Channels.** A version with a prerelease part (`X.Y.Z-beta.N`, `-rc.N`) publishes to npm's `beta` dist-tag and is a GitHub prerelease. A stable version publishes to `latest`. After publishing, on the retry path too, `paseo-kit check-dist-tag` fails the run if the dist-tag is wrong or a prerelease is `latest`.
- **Betas** get generated notes: the titles of the PRs merged since the previous tag, grouped `feat` → New, `fix` → Fixed, anything else user-visible → Improved. `docs`, `chore`, `ci`, `test`, `refactor` and `build` PRs, bots and merge lines are dropped. So write PR titles as a sentence a user can read: `fix: remember which Follow-up plugin id answered`. No PR numbers, no em dashes.
- **Stable and rc** need curated notes: add `release-notes/<version>.md` (an rc uses its final version's file) before tagging. Start with one summary sentence, then `### New`, `### Improved` and `### Fixed` with plain-words bullets, grouped by what the user gets and merged across every beta since the last stable, omitting empty groups. `paseo-kit release-notes --check <tag>` fails such a tag before anything is published.
- The workflow creates the GitHub release, or updates an existing one, with that body. Preview it with `npx paseo-kit release-notes <tag>`. In-app What's new popups stay major-only; this is GitHub only.

## Create a release

- Release permission (Tom, 2026-12-08: "Please don't release minor version before me approving the release notes in an rc" / "patch versions are fine, I trust you"). Features and fixes ship as betas (`X.Y.Z-beta.N`, npm `beta` tag) by default; betas need no ask. A minor or major stable (`X.Y.0`, npm `latest`) ships only after an rc (`X.Y.0-rc.N`) carried its final curated notes, was installed, and Tom approved those notes: cut the rc, install it, tell him, and wait. His OK naming the version is not enough on its own; never infer it from a plan. A patch (fixes only) needs no per-version ask: beta first, then tell Tom it shipped. A hotfix is a patch too and needs no ask either (Tom, 2026-12-05: "If it's not that hard I give you perms to release a patch by yourself"); it may skip its own beta when the fixed code already ran live in a beta. Tell Tom after it ships. For this directory-installed plugin, installing merged main on Tom's VM counts as a beta.
- **Betas.** Tag `vX.Y.Z-beta.N` after bumping `package.json` and its lockfile to that version. The publish workflow puts it on npm's `beta` dist-tag and marks the GitHub release a prerelease (see Release notes and channels). Install with `paseo plugin update paseo-defer --version X.Y.Z-beta.N`.
- Ordinary feature and bug-fix PRs do not update the package version, lockfile version, pinned README install commands, tags, or release notes. Do not block an implementation PR because release metadata is absent.
- After the intended user-facing features, bug fixes, compatibility changes, data migrations, or installer changes have merged, prepare a separate release-only change from the current clean `main`. One release may contain multiple merged PRs. Documentation-only edits normally do not need a release.
- Only perform versioning, tagging, publishing, and public-install verification when asked to create a release, or for a beta or patch under the permission rule above.
- Use SemVer: patch for compatible fixes, minor for backward-compatible features, and major for breaking behavior, storage, or compatibility changes.
- Update the version in `package.json` and its lockfile, plus the pinned npm and Git versions in the README install section. Keep badge styles consistent; update the Paseo minimum only when compatibility changes.
- Release notes must include a short summary, user-visible changes, the `paseo plugin add` install command, minimum Paseo version, and any breaking, migration, security, or upgrade considerations. Omit empty sections.
- Before pushing the release tag, require a clean current `main`, verified GitHub and npm ownership, passing checks, `npm pack --dry-run`, a successful plugin reload, clean logs, and a secret audit of the exact release snapshot.
- Tag the exact release commit as `vX.Y.Z` (or `vX.Y.Z-beta.N`) and push the tag. `.github/workflows/publish-npm.yml` verifies that the tag matches `package.json`, reruns the release checks, inspects the package, and publishes through npm Trusted Publishing; do not run `npm publish` manually except to recover from a diagnosed workflow failure.
- Wait for the publish workflow and npm registry propagation, then verify installation with `paseo plugin install npm:paseo-defer@X.Y.Z` on Paseo 0.9 or newer. Title the GitHub release `paseo-defer vX.Y.Z`, and test the public tag-pinned installer and badge URLs.

Never move or rewrite a published tag. Ship corrections as a new patch release.

**After every stable, update the plugin's listing.** As soon as npm's `latest` shows the new stable (never a beta or an rc), open a PR on [getpaseo/plugins](https://github.com/getpaseo/plugins) titled `Bump tomgrin10/defer to X.Y.Z`. Don't wait for the registry's bump bot. In `plugins/tomgrin10/defer.json`, repin the artifact (version, `resolved` and `integrity` from npm), set `repository.commit` to the commit `vX.Y.Z` points to and `reviewedAt` to now. Replace the previous release's review evidence: rewrite every `passed` entry that names the old version (the `integrity` summary at least) for the new tarball, and point `review.reviewUrl` at the new PR once it is open (a second commit on the same branch). Then compare the old and new npm tarballs and update the `review` block to match what the new version does: a `changes` entry, plus every capability, note or dependency entry the release widens ([REVIEW.md](https://github.com/getpaseo/plugins/blob/main/REVIEW.md)). Never understate it. Run `npm run validate -- --changed --online` there, open the PR, and never merge it or nudge the maintainers. If the icon, name, description or screenshots changed, check that https://paseo.sh/plugins/tomgrin10/defer shows the new ones too.

## Display settings

`shared/display.ts` defines host-scoped native display settings. Register them in the server entry. `client/display.tsx` owns the sidebar row (`addSidebarHeaderItem`, trailing the next send from the shared live queue in `client/live.ts`) and the Display settings screen. Its **Composer button** control spans two stores on purpose: **Off** is the host-scoped `enable_composer_button`, while **Every session** / **Only while messages wait** is Defer's own `pillMode` in `settings.json`; neither format changed. The Deferred list is a screen (`addScreen("overview")`, opened with `openScreen`), and the per-session panel is an agent panel (`addAgentPanel`). Command Center actions remain available when the sidebar is hidden. Preferences in the older plugin-owned settings files are otherwise preserved.

## Automated publishing recovery

The npm release workflow supports `workflow_dispatch` with an existing `tag` for recovery without rewriting tags. It checks that the checked-out tag is on `main` and matches package versions. Use Node 24 and npm 11.20.0 with GitHub OIDC; do not set `registry-url` on setup-node or configure token-placeholder authentication. Retrying an already-published package requires its registry integrity to match the packed snapshot. A new publish is verified against the registry before downstream release steps continue.

## Deferred timeline and message context

`server/timeline.ts` owns stable per-message timeline rows and the private `timeline-items.json` ownership journal. Paseo has no timeline delete API: settled rows replace the same identity with a text-free tombstone and its plugin-scoped renderer returns null with no content or chrome. The host rejects timeline transformers selecting plugin rows. Pending, sending, and failed rows stay visible; clearing failed history hides its row. Never send timeline rows through the borrowed CLI connection: only the plugin-owned handler/hook `paseo` can append them. `client/timeline.tsx` edits through the full fresh queue record, never the truncated timeline preview. A waiting card offers **+10m** (an `at` trigger ten minutes past its due time, or past now when it is already due), **Send now**, **Edit** and **Cancel** (`defer.cancel`, so it stays in Recent activity); a failed card offers **Send again** (a fresh `defer.create` of the full queued text for now, then `defer.delete` of the failed row; never automatic, since a failed send may already have reached the agent) and **Dismiss**, which is `defer.delete`. The Deferred screen offers the same **Send again** on failed Recent activity rows. Failed rows carry the failure reason in an optional `error` field. `client/chat.tsx` turns Defer's own agent tool calls into one-line rows; `shared/chat.ts` holds the parsing so the checks read the same rules. It reads the call's `mcp: { server, tool }` first (Paseo 0.20.3+, getpaseo/paseo#12492: server `paseo`, and a named tool that is not Defer's is never matched by spelling), and falls back to the provider spelling (`mcp__paseo__defer_*`, `paseo.defer_*`) only when `mcp` is unset (older daemons, or a server Paseo could not tell). `defer.delete` uses the store's serialized `removeIdle`: refuse a sending item, delete only the selected idle item, and treat an already-removed ID as success. Every successful mutation notifies the other views. `client/timeline-footer.tsx` registers Paseo 0.20.3's chat footer (`client.addChatFooterItem`, getpaseo/paseo#12336), feature-checked and never version-sniffed, and returns its cleanup or null. The footer has no `replaces`, so `index.client.tsx` passes `pinned` to `contributeTimeline`: with the footer, the inline renderer stays registered (an unregistered plugin row would show as unknown) but draws nothing, so a message is never shown twice; without it, the inline card is the full card. Paseo skips the footer in read-only (archived) chats, so there a waiting row is not shown at all; a message to an archived session fails as gone anyway. The footer reads active messages independently of loaded chat history, scopes queries by host and agent, preserves stale cards on errors, and offers Retry. Only owned failed rows belong there. `server/metadata.ts` attaches JSON deferral context to the unchanged message text, including original creation time, current schedule and trigger, usage-window anchor, and actual send time.

## Public repo: no real identifiers

This repository is public, and so is everything built from it: npm packages, release files, PR and issue text. A name that lands in a commit stays in git history and in every published package, and removing it later takes a history rewrite, npm unpublishes and GitHub Support. Keep real-world identifiers out of everything you write here.

- **Never write** the developer's employer or its domain, GitHub org or repo names, Slack or Linear workspace URLs, cloud project, service, registry or deploy-label names, customer names, colleagues' GitHub logins, work email addresses, real machine hostnames, or absolute home paths. This covers code, defaults, tests, fixtures, docs, screenshots, commit messages, PR titles and descriptions, review replies and issues.
- **Use fictional stand-ins:** org `example`, repo `example/app`, project `acme`, host `dev-box`, email `alice@example.com`, path `/home/user`. Ticket keys such as `ABC-123` and first names on their own are fine.
- **Machine-specific values live on the machine.** Which services to watch, who reviews, local paths: read them from local settings. Never ship them as defaults in the code.
- **Output from real data stays local.** Logs, sample results and screenshots from a run on the developer's real setup don't go into a commit or PR as-is. Describe them, or swap every real value for a fictional one first.
- **Commit only source.** Never commit symlinks, `node_modules`, or anything that points into the local machine. Before every commit, read `git diff --cached` for absolute paths and real names.
- **Found one already in the repo?** Fix it in a commit whose message doesn't quote the value (for example "replace a real name with a fictional one"), and tell the developer so they can decide whether history and npm need cleaning too.

- A persistent per-item timeline error must never be retried on every refresh. Drop missing-agent journal rows and fingerprints; retry other unchanged payloads at most once a minute.

- Invariant (`small-list`): the app's standing `defer.list` reads ask for `waiting` messages only, and the open Deferred screen sends `since`, so its whole list is sent again only when it changed. Sent messages pile up with their full text (113 KB a read at 140 of them, 2026-12-23). A bare call still gets everything. Test: `small-list.test.mjs`.
- Invariant (`row-costs-nothing`): a sidebar row costs nothing when some other session changes. The host runs every mounted `useAgents` over every agent on every agent change, so one per row was rows x agents (2026-12-23). `client/row-store.tsx` (the same file as Smart Session's) keeps one grouped `useAgents` for all rows, carried by the first row on screen and mounted only while something waits; a row draws again only when its own messages changed. Never put `useAgents`/`useWorkspaces` in anything drawn per row or per agent; `useAgent(id)` is a map read and fine. Test: `row-rows.test.mjs`.
- Display settings use the kit subscription feed, with a one-minute read only while unavailable. Release the feed on unload. Vendored `client/settings-feed` and `server/settings-feed` must match the pinned kit; edit the kit first.

## Screenshots

Screenshots live in one place, so nobody has to hunt for them and nothing stray ships in the package.

- **README and listing images** (cover, plugin page media, release-note images): `docs/media/`, shipped in the package.
- **Every other screenshot** (PR evidence, before/after pairs, review renders): `docs/screenshots/<topic>/`, not in
  package.json `files`. Never `docs/pr/`, `docs/evidence/`, `.github/pr-media/` or a new folder per feature.
- Both use synthetic data only (see above).
