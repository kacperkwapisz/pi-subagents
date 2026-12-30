# pi-subagents

Let Pi hand work to subagents and watch them do it. Each subagent runs in its own Pi process
with a fresh context and your extensions loaded, and you can steer it while it works.

## Install

```bash
pi install git:github.com/kacperkwapisz/pi-subagents
```

Requires Pi 1.x.

## Use

Ask for it in plain words, for example "review the auth module and check the docs, in
parallel". The model starts the agents, and a list above the editor shows each one: what it is
doing right now, its model and account, time, tokens and cost. When they finish, their answers
go back to the model, and each one gets a short summary in the chat (Ctrl+O shows the full
answers).

Agents are one-off: each one closes by itself 30 seconds after it finishes, unless it gets more
work in that time, so finished agents don't pile up. The model can keep one open longer when it
plans follow-ups, and stops agents it no longer needs. A closed agent leaves the list above the
editor at once; `/agents` still shows it for 5 minutes (or until your next message).

Agents report what they are working on in their own words ("Reading the auth module", "Found 2
races; checking the tests"), shown next to their name with the current step after it. The model
can also set how much each agent thinks (`off` to `max`), for example little for a quick lookup
and a lot for a hard review.

Agents normally start with only their task. For work that depends on the conversation, such as
"review what we just changed", the model can start one with a copy of the conversation instead
(without your session's system prompt; the agent has its own). That costs more tokens, so it is
used only when needed.

When the model starts agents in the background and carries on, their results come back on
their own: you get a notification, and the main agent picks up the answer in its next turn.
Pressing Esc while the main agent waits for agents stops the main agent, not the agents: they
keep working and report back the same way. To stop an agent, use Ctrl+X in `/agents`.
A message you send while the main agent waits (Enter) ends the wait, so it can answer you right
away while the agents keep working. A follow-up (Alt+Enter) still comes after the wait.
Waiting has a limit too: after 5 minutes the main agent gets a check-in with how far each agent
got and decides whether to wait longer, steer it or stop it. The agents keep working meanwhile,
and Pi's working line says which ones it is waiting for.

Press `←` in an empty editor, or run `/agents`, to open the agents view: your agents on the
left, the selected one's live work on the right, and a box to steer it. In Pi's fullscreen mode (the default) you can also click a row in the list above the editor to open that
agent, click agents in the view to switch, and scroll with the mouse wheel.

| Key | |
|---|---|
| typing, Enter | Steer the agent (or give a finished one more work) |
| Alt+Enter | Queue a follow-up for when it's done |
| ↑ ↓ | Switch agents |
| PgUp PgDn | Scroll; paging back down follows the live output again |
| Ctrl+C | Interrupt its current run (the agent stays) |
| Ctrl+X twice | Stop the agent |
| Esc | Back to the chat |

Moving, paging and closing follow your own key bindings (`tui.select.*` in
`~/.pi/agent/keybindings.json`), and the hints show the keys you use.

When an extension inside an agent asks something (a confirmation, a choice), the question
shows up in this view; with the view closed it opens as a normal Pi dialog.

## Agent types

An agent type is a Markdown file with a short header and the agent's instructions:

```markdown
---
name: reviewer
description: Code review for bugs and security issues
tools: read, grep, find, ls, bash
---

You are a code reviewer. ...
```

`tools` limits what the agent can use (everything your Pi has otherwise); the main agent sees
the list when it picks a type. The included types name `web_search` and `web_fetch`, which work
when one of your extensions provides them, and `codemode`, which Pi needs to reach your MCP
servers: a type with a `tools` list and no `codemode` can't call them. Scout, planner and
reviewer are told to use MCP only to look things up; that is an instruction, not a block. Add `model:
provider/model` to give a type its own model; without it, agents use the same model and account
as your session, and with [pi-multi-account](https://github.com/kacperkwapisz/pi-multi-account)
they move to your next account on their own when that one hits its limit.

Four types are included (scout, planner, reviewer, worker). Your own go in
`~/.pi/agent/agents/`, and a project can add some in `.pi/agents/` once you trust it. Yours
replace included ones with the same name.

## How it works

Each agent is `pi --mode rpc` started with your Pi, model and thinking level. Its session file
is kept in `~/.pi/agent/subagents/`. Agents end when they close after finishing, when you stop
them, or when you quit Pi (see [Restarts](#restarts) for what happens next time).

For the model there are five tools: `agent_start` (one or more agents; waits for their answers
unless told not to; per agent you can set its type, model, thinking level and how long it stays
open after finishing, and whether it starts with the conversation), `agent_wait` (both wait up to
a check-in time), `agent_send`, `agent_list` and `agent_stop`.

When an agent fails, or can't start, its error includes the provider's status page (for example
"status.claude.com: Partially Degraded Service. Elevated errors on Claude Opus"), so you and the
model can tell an outage from a problem on your side. This needs
[pi-subscription-usage](https://github.com/kacperkwapisz/pi-subscription-usage); without it,
errors look as before.

## Restarts

When Pi stops (you quit, `/reload`, switch session, or Pi crashes) while agents are working,
they pick up again the next time this session opens (`pi -c`, `/resume`, `/reload`):

- An agent that was working starts again on its own session file (`pi --session <file>`), so it
  keeps everything it had done, and is told that Pi restarted, to carry on from where it
  stopped and to re-check anything that was running. At most 3 resume at once; the others wait
  for a free slot, so a restart doesn't start every agent together. Their results come back
  like any background agent's.
- Agents that had finished come back to the list as they were, without being prompted:
  `agent_wait` gives their answer and `agent_send` gives an open one more work (its Pi starts
  then).
- You get a one-line notice, and the main agent gets a message naming the agents that came
  back, in case it was waiting for them.

A new session (`/new`) or a fork (`/fork`, `/clone`) starts without agents; the original
session keeps its own and resumes them when you go back to it. If another Pi still has the
session open, its agents are left alone.

The list lives in `agents.json` in the session's folder,
`~/.pi/agent/subagents/<session id>/`, next to the agents' session files. It is rewritten
whole (written to a temporary file, then renamed) whenever an agent's state changes, and holds
each agent's name, type, task, session file, folder, model and thinking level, the arguments it
was started with, how long it stays open, its state (running, idle, finished or failed),
whether it was mid-run, its last answer or error, and its Pi's process id.

### No leftover processes

Each agent's Pi runs in its own process group. Stopping an agent (or closing it, or quitting
Pi) sends SIGTERM to that group and to the groups of everything it started, since Pi's bash
tool runs each command in a group of its own, then SIGKILL to whatever is left 2 seconds later.
So a test run or dev server an agent started ends with the agent. An agent whose Pi loses its
parent (Pi crashed) ends what it started before it exits.

On the next start, if `agents.json` names an agent whose old Pi or its process group is still
around, those processes are ended before the agent resumes. The old Pi is only touched if its
command line is still that agent's (`--mode rpc` with its session file); if its Pi is gone,
only processes left in its process group that started after it did are ended.

Not covered: a command an agent sends to the background itself (`cmd &`, `nohup`, `setsid`)
leaves the agent's process tree when its bash call returns, so it isn't found. Pi's own
cleanup doesn't track those either.

## For other extensions

Like bg-jobs, pi-subagents answers on Pi's `pi.events` bus, so for example a goal loop can wait
for background agents:

```ts
pi.events.emit("pi-subagents:query", { reply: (names, agents) => { /* agents still working, and what each is doing */ } });
pi.events.on("pi-subagents:finished", ({ name, status, triggersTurn }) => { /* one finished */ });
```

`triggersTurn` is false when the user stopped the agent; otherwise its result starts the main
agent's next turn.

An extension that restyles Pi can draw the transcript entries and state icons of the agents view too:

```ts
pi.events.on("pi-subagents:view", ({ use }) => use({
  item: (item, width, theme) => undefined, // lines for one entry, or undefined for the usual ones
  stateIcon: (state, theme) => undefined,
}));
```

## Development

```bash
npm install
npm run check
npm test
```

`scripts/visual-check.py` runs the real interactive Pi with a scripted model in a
pseudo-terminal and prints the screen (`SCENARIO=browser` for the agents view), so the UI can be
checked without an account.
