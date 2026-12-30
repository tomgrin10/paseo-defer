<img src="https://raw.githubusercontent.com/tomgrin10/paseo-defer/main/assets/icon.png" width="80" height="80" alt="Defer icon">

# Defer

[![npm version](https://img.shields.io/npm/v/paseo-defer?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-defer)
[![npm downloads](https://img.shields.io/npm/dm/paseo-defer?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/paseo-defer)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.14.0-8A63D2?style=for-the-badge)](https://paseo.sh/plugins/tomgrin10/defer)
[![License](https://img.shields.io/github/license/tomgrin10/paseo-defer?style=for-the-badge&color=2563eb)](LICENSE)

Queue a message for an agent and send it later: after a delay, at a set date and time, or when your usage window resets. Every queued message shows the time it goes out, in the composer, in the chat and in one Deferred list. It is only sent once the agent is idle, and the queue survives reloads, restarts and a closed app.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/media/defer-hero-light.png">
  <img alt="Left: a Paseo session with two queued messages shown as cards (7:25 PM in 29m, and 9:25 PM at session reset) with +10m, Send now, Edit and Cancel, and the pill above the message box reading 2 · in 29m. Right: the Defer popover with a message copied from the prompt box, timing options 15m, 1h, 3h, In…, At… and Session reset, the line Sends today at 7:12 PM · in 15m, and the Defer button" src="docs/media/defer-hero.png">
</picture>

Screenshots use synthetic workspaces and messages.

## Install

```sh
paseo plugin install npm:paseo-defer
```

Or press Install on its [plugin page](https://paseo.sh/plugins/tomgrin10/defer).

## Use

Write your message, then press **Defer**: on Paseo 0.16 it is the clock button in the session's composer toolbar; on a phone (a window under 600px wide) and on older Paseo it is the pill above the message box. Or choose **Defer a message** from ⌘K / Ctrl+K). Defer takes what you typed. On Paseo 0.16 it empties the prompt box once the message is queued (unless you changed the box in the meantime); on older Paseo it copies the text, so clear the prompt box afterwards. Pick `15m`, `1h` or `3h`, **In…** for any wait up to 30 days, **At…** for a local time and optional `YYYY-MM-DD` date, or **Session reset**. Leave the date blank for the next matching time. The line under the options says exactly when it will send. You can also schedule straight from the composer:

```text
/defer 2h ship the release notes
/defer 9:30 pm review the changes
/defer reset continue the task
```

![Typing a message, pressing the Defer pill, choosing 1h and Defer: a countdown card appears in the chat and the pill shows the next send time; +10m then pushes it back](docs/media/defer-flow.gif)

- **On Paseo 0.16 the composer button shows the queue in its glyph and tooltip.** The timer glyph turns bright and drains toward the next send, and the tooltip reads `Defer · 2 waiting · next 4:42 PM`. On a phone and on older Paseo, **the pill shows the next send.** It counts down inside the hour (`in 47m`), shows the clock after that (`4:42 PM`), and leads with the count when more are waiting (`2 · 4:42 PM`). Its timer drains as the time gets closer.
- **Each queued message sits in its chat** (on Paseo 0.20.3 and later, together at the end of the chat, below the newest message) as a card with the send time and a live countdown, plus **+10m**, **Send now**, **Edit** and **Cancel**. The card goes away once the message is sent; the sent message carries a **Deferral details** attachment with the scheduled and actual send times. If a send fails, the card says why and offers **Send again**.
- **Deferred** in the sidebar lists every queued message by when it goes out (Due now, Today, Tomorrow, At session reset), with **Recent activity** underneath. **New message** writes to any session.

![The Deferred screen: 5 messages waiting, grouped into Due now, Today and Tomorrow, each with its send time, countdown, session and actions, then Recent activity](docs/media/defer-screen.png)

- **Agents can schedule their own follow-ups** with `defer_schedule_message` and read their queue with `defer_list_messages`. They can't target other agents. Their calls show as one-line rows in the chat.

![Defer in a chat: a waiting card; a card that could not be sent, with Send again; a card on its way; and an agent's own follow-up shown as a one-line row](docs/media/defer-chat.png)

On a phone the popover opens as a bottom sheet and the Deferred screen stacks each message's actions under it.

![Defer at phone width: the pill popover as a sheet, countdown cards in the chat, and the Deferred screen](docs/media/defer-mobile.png)

**Settings → Plugins → Defer → Display** sets where Defer shows up: the composer button (or pill) on every session, only while messages wait, or not at all, and whether the sidebar row is shown.

## How it works

- The queue is checked every 15 seconds. A due message waits until the agent finishes its turn, so it never lands mid-turn; until then it reads `due · waits for the agent to finish`.
- **Session reset** follows your provider's rolling usage window (Claude's 5-hour window, Codex's session) and sends when it rolls over. The option shows when the window resets and how much of it is used.
- **Send now** moves the time to now. It still waits for the agent to be idle.
- If the plugin stops while sending, the message is marked **Not sent** rather than retried, so it can never arrive twice. **Send again** is your call.
- If the session a message waits for is archived or removed, the message is marked **Not sent** with "The target session is gone." An unloaded session still gets it: sending resumes it.
- With Follow-up installed, a message that wasn't sent also shows in Follow-up's Needs you, with a **Dismiss** button. The row quotes the message's first words and when it was due, so two rows about the same session read differently. Defer's own card and list stay as they are, with or without Follow-up.

## For agents

- `defer_list_messages` lists the agent's own waiting, sending and failed deferred messages. Other agents' queues are
  never included.
- `defer_schedule_message` schedules one message to the agent itself: after a delay (up to 30 days), at a set time, or
  at its provider's usage reset. It uses the same queue and delivery rules as the **Defer** button, and the call shows
  as a one-line row in the chat. An agent can't schedule messages to other agents.

The tools reach interactive Claude and Codex sessions on their next idle open after Defer is installed or reloaded.
Set the agent label `plugin-tools/enabled` to `"false"` to turn them off for one agent.

## Data and access

Paseo plugins run trusted, unsandboxed code on the daemon host. Queued messages and settings live in `$PASEO_HOME/plugin-data/defer/`. The scheduler reuses Paseo's authenticated plugin connection, so a password-protected daemon normally needs no extra setup. Before the host has supplied that connection after a restart, the direct fallback reads `PASEO_PASSWORD`, then `PASEO_PASSWORD_FILE`, then `~/paseo-hub/secrets/daemon-password`, and never logs or stores it.

## Development

```sh
npm ci
npm run verify
paseo plugin install .
paseo plugin reload paseo-defer   # after changes
```

<!-- other-plugins:start (generated from paseo-plugin-kit's other-plugins/plugins.mjs; refresh with `npm run readme:other-plugins`) -->

<!-- prettier-ignore-start -->

## Other plugins

| | Plugin | What it does |
| --- | --- | --- |
| <a href="https://paseo.sh/plugins/tomgrin10/attach-secrets"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-attach-secrets/main/assets/icon.png" width="32" height="32" alt=""></a> | [Attach Secrets](https://paseo.sh/plugins/tomgrin10/attach-secrets) | Give an agent a key or password without pasting it into the chat. |
| <a href="https://paseo.sh/plugins/tomgrin10/edit-messages"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-edit-messages/main/assets/icon.png" width="32" height="32" alt=""></a> | [Changed my mind](https://paseo.sh/plugins/tomgrin10/edit-messages) | Edit and delete messages you already sent; the agent gets a short correction. |
| <a href="https://paseo.sh/plugins/tomgrin10/dictation"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/assets/icon.png" width="32" height="32" alt=""></a> | [Dictation](https://paseo.sh/plugins/tomgrin10/dictation) | Dictate with a local model, and never lose a recording. |
| <a href="https://paseo.sh/plugins/tomgrin10/follow-up"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/assets/icon.png" width="32" height="32" alt=""></a> | [Follow-up](https://paseo.sh/plugins/tomgrin10/follow-up) | Every agent, one inbox: what all your agents need from you, ranked. |
| <a href="https://paseo.sh/plugins/tomgrin10/switcher"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-switcher/main/assets/icon.png" width="32" height="32" alt=""></a> | [Navigator](https://paseo.sh/plugins/tomgrin10/switcher) | Back and forward through the workspaces, sessions and pages you visited. |
| <a href="https://paseo.sh/plugins/tomgrin10/voice"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-by-voice/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo by voice](https://paseo.sh/plugins/tomgrin10/voice) | Talk with one of your agents in the ChatGPT or Claude app, when your hands are busy. |
| <a href="https://paseo.sh/plugins/tomgrin10/slack"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-slack/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo for Slack](https://paseo.sh/plugins/tomgrin10/slack) | Write to your agents from Slack, and get their answers in the thread. |
| <a href="https://paseo.sh/plugins/tomgrin10/send-to-paseo"><img src="https://raw.githubusercontent.com/tomgrin10/send-to-paseo/main/plugin/assets/icon.png" width="32" height="32" alt=""></a> | [Send to Paseo](https://paseo.sh/plugins/tomgrin10/send-to-paseo) | Start an agent on the GitHub or Graphite pull request you're looking at. |
| <a href="https://paseo.sh/plugins/tomgrin10/smart-session"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-smart-session/main/assets/icon.png" width="32" height="32" alt=""></a> | [Smart Session](https://paseo.sh/plugins/tomgrin10/smart-session) | See when your plan runs out, and let agents compact themselves at a safe point. |
| <a href="https://paseo.sh/plugins/tomgrin10/transcript-search"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transcript-search/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transcript Search](https://paseo.sh/plugins/tomgrin10/transcript-search) | Find what was said in any past session, on every connected host. |
| <a href="https://paseo.sh/plugins/tomgrin10/transfer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transfer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transfer](https://paseo.sh/plugins/tomgrin10/transfer) | Copy or move a workspace to another host, with its history and conversations. |
| <a href="https://paseo.sh/plugins/tomgrin10/vitals"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-vitals/main/assets/icon.png" width="32" height="32" alt=""></a> | [Vitals](https://paseo.sh/plugins/tomgrin10/vitals) | CPU, RAM and disk meters, and how much memory each agent uses. |

<!-- prettier-ignore-end -->

<!-- other-plugins:end -->

## License

[MIT](LICENSE) © 2026 Tom Gringauz.
