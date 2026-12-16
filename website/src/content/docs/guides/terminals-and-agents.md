---
title: Terminals and agents
description: Graph-linked shells, harnesses, session continuity and gate notifications.
---

## Link a terminal to a graph

**New session** offers [templates, blank and existing graphs](../sessions-and-templates/). Each session
belongs to exactly one graph; a graph can have several sessions. Its shell
starts in its worktree (or product folder) with `mg` on `PATH`, `MG_GRAPH` set to the graph id,
`MG_PRODUCT` to the product folder and `MG_SESSION` to the session id.

Selecting a terminal selects its graph. Selecting a graph chooses its most
recently active session, if one exists. The rail shows the session’s graph,
harness, live/exited state and activity derived from its latest marks.
`mg graph use` only changes the product’s shared fallback; it does not rebind
an existing terminal. Use `--graph <id>` for an explicit CLI override.

## Harnesses and delegation

Quick buttons type `claude`, `codex` or `opencode` into the shell. Install and
log in to those CLIs separately. Tabs show the detected foreground harness,
with the last quick button as a fallback. You can run shell commands directly.

The terminal agent follows the graph and invokes another CLI for independent
review. MetaEngineer Graph does not schedule steps or supervise an agent loop. An
assigned reviewer must remain different from the implementer; do not silently
substitute a different CLI. Read [the shipped skills](../../reference/skills/)
for the execution protocol.

## Continuity and Reopen

Live sessions survive pane switches, page reloads and reconnects while the
server runs. Closing a live session asks for confirmation before ending its PTY.

After the server restarts, previous sessions appear as **Exited** with saved
scrollback, read only. **Reopen** creates a replacement session on the same
graph with the same title and resumes the remembered harness:

| Harness  | Reopen command        |
| -------- | --------------------- |
| Claude   | `claude --continue`   |
| Codex    | `codex resume --last` |
| OpenCode | `opencode --continue` |
| Shell    | A plain shell         |

The old session leaves the session list and its saved log remains. Resume
behaviour uses the CLI’s own conversation history; the app does not reconstruct
it from scrollback. Logs are capped at 1 MiB per session.

## Gate notifications

When a human decides a gate in the UI, the app sends a short notification and
Enter to recognised live agent foreground processes on that graph. It tells
the agent to run `mg gate wait <node> --json` and continue from the stored
decision. Human comments stay in the decision JSON, outside the injected line.
A `gate-notified` history event records each notified session.

Shells and unknown foreground processes are not notified. A remembered harness
alone is insufficient: the app checks the foreground process conservatively.
After a restart, use **Reopen** and have the agent read the gate decision.

## Needs you without leaving Terminal

The **Needs you** bar above the terminal uses that session’s graph, independently
of the canvas. It shows a waiting gate with **Approve**, **Reject** and **Details**.
Expand it to inspect evidence and add a comment; navigate between gates if
several are waiting. File links open Files. A decision removes the gate from the
bar and shows a brief status message. See [gates and evidence](../gates-and-evidence/).
