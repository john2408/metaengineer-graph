---
title: Storage and security
description: Local file layout, mutation history, startup authentication and viewer containment.
---

## Storage

`METAENGINEER_HOME` defaults to `~/metaengineer`. Set an absolute path to change it.
Products and graphs are plain files; repository links point to real git roots.

```text
$METAENGINEER_HOME/<product>/
  product.json                   # name, pattern, repository names and paths
  AGENTS.md                      # product rules and mg/skill instructions
  CLAUDE.md                      # @AGENTS.md
  skills/<name>/SKILL.md          # shipped graph skills
  .claude/skills/<name>/SKILL.md   # copies for Claude Code
  repos/<name> -> <absolute path> # linked git repositories
  .current-graph                 # shared fallback; MG_GRAPH takes precedence
  graphs/<id>.mmd                # Mermaid structure
  graphs/<id>.json               # metadata, node state, evidence, latest decisions
  graphs/<id>.events.jsonl       # append-only node, gate and graph history
  graphs/.<id>.lock              # per-graph mutation lock
  sessions/<id>.json             # graph binding, harness, timestamps, state
  sessions/<id>.log              # saved PTY scrollback, capped at 1 MiB
```

Mermaid holds structure. JSON holds graph metadata, nodes, evidence and the latest
gate decision. History retains mark, evidence, gate-open, decision, assignment
and gate-notification events, including timestamps and session attribution when
available. Missing node metadata defaults to agent-owned/pending; stale JSON
nodes absent from Mermaid do not appear in graph reads.

Graph JSON may also contain an optional `autonomy` object with `on`, `since`,
`by`, `budget`, `used` and `stoppedReason`; its absence means off. Graph-wide
entries in `events.jsonl` omit `node` and do not affect node history or session
activity. Node events also record the node's status and owner after the change.
Autonomy events record on/off and budget changes; stop events record
the reason. Budget events use `budget` as a map from a budget name to the crossed
percentage (50, 80 or 100); autonomy events use it for the actual limits.

Metadata writes use a temporary file and rename in the same directory. Each
graph mutation takes an exclusive lock; stale locks recover after 10 seconds.
State and event appends are separate file operations, not a crash-atomic
transaction. Native directory watches detect changes, with a stat-polling fallback.
Watchers do not traverse repository links; the open file has its own change watch.
Managed storage rejects traversal and symlinks except the explicit repository links.

## Runtime settings

| Variable            | Default                  | Purpose                                                 |
| ------------------- | ------------------------ | ------------------------------------------------------- |
| `METAENGINEER_HOME` | `~/metaengineer`         | Product storage root.                                   |
| `PORT`              | `4410`                   | Local port; `0` asks for a free port.                   |
| `MG_GRAPH`          | Set in product terminals | Default graph before the shared `.current-graph`.       |
| `MG_SESSION`        | Set in product terminals | Session attribution for marks, gate opens and evidence. |

## Local server boundary

The server binds only to **127.0.0.1**. A random token is generated at startup
and printed in the URL. Every API request requires `Authorization: Bearer <token>`;
app WebSockets require the token in their query string. The UI keeps it in session
storage and removes it from the address bar after entry.

Host checks reject unexpected hosts, including DNS-rebinding attempts. API
requests with an Origin must match the local app. WebSockets require the exact
Origin, including port. Development HMR also requires a startup-token HttpOnly,
SameSite=Strict cookie obtained by opening the printed URL.

## Read-only files and Markdown

The Files API resolves canonical paths after symlinks and only reads inside the
product or registered repository roots. `.git` and `node_modules` are hidden.
Binary files and files over 1 MiB are not rendered. The viewer sanitises Markdown,
removing scripts, event handlers and images. Local links use the same containment
rules as evidence links; external URLs open separately.

## Gates and local trust

Only humans decide gates through the UI. The CLI can open gates and read decisions;
it cannot approve, reject, complete or skip human gates. Authenticated API access
is trusted to carry UI decisions, and local files remain editable. This is a
workflow boundary rather than a sandbox against untrusted local agents.

Only the UI API turns autonomy on; the tamper check turns it off on a hand edit:
autonomy on without a matching UI autonomy event, a node status that differs from
its last event, or a decided gate whose decision or owner differs from its events.
It runs every 30 seconds while the app is open and on `mg autonomy show`. While
autonomy is on, `mg graph write` and owner changes are refused. This detects
mismatches; it does not prevent trusted local processes from editing both files.

Headless workers count as sandboxed only within a recorded boundary, checked by
the escape tests. For Claude implement runs that boundary is the worker's own
worktree plus Claude Code's own temp folder, `/tmp/claude-<uid>/`. That folder is
shared by every Claude Code session of the same user, so a worker can read and
write other sessions' temp files there. `$TMPDIR` (unless it lies inside that
folder), the rest of `/tmp`, other `/tmp/claude*` folders and the home folder stay
blocked. Claude review runs have
no write tools.

Terminals execute commands with your local permissions. Keep the startup token
private and run trusted commands and agents. Agent CLI authentication and
permissions remain those of the installed CLIs.
