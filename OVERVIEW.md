# Defer

**Send a message to an agent later.**

Queue a message for an agent and send it after a delay, at a set date and time, or when your usage window resets.
Every queued message shows when it goes out, and it is only sent once the agent is idle.

## What it does

- **Three ways to schedule.** The **Defer** button in the composer (a pill above the message box on a phone and on
  Paseo before 0.16), `/defer 2h <message>`, or Command Center. Pick a delay up to 30 days, a local time with an
  optional `YYYY-MM-DD` date, or **Session reset**, which shows when your provider's usage window resets and how much
  of it is used.
- **Each message sits in its chat** as a card with its send time and a live countdown, plus **+10m**, **Send now**,
  **Edit** and **Cancel**. The sent message carries a **Deferral details** attachment with the scheduled and actual
  send times.
- **One Deferred list** in the sidebar shows every queued message by when it goes out, with recent activity
  underneath.
- **Never mid-turn.** A due message waits for the agent to finish its turn. An unloaded session is resumed to receive
  it. The queue lives on the daemon and survives reloads, restarts and a closed app.
- **Agents schedule their own follow-ups** with `defer_schedule_message` and read their queue with
  `defer_list_messages`, only for themselves. Their calls show as one-line rows in the chat. Set the agent label
  `plugin-tools/enabled` to `"false"` to turn the tools off.
- **Works with Follow-up.** A message that couldn't be sent shows in Follow-up's Needs you, with **Dismiss**.

## What it never does on its own

It never sends a message twice: if the plugin stops mid-send, the message is marked **Not sent** with the reason, and
**Send again** is your call. If the session is archived or removed, the message is marked **Not sent** instead of
going anywhere else.

## Requirements

Paseo 0.14 or newer. Queued messages and settings stay on the daemon host, in `$PASEO_HOME/plugin-data/defer/`.
