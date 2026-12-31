---
title: mg CLI
description: Exact command syntax, graph selection, identifiers and exit codes.
---

The `mg` bin is included with MetaEngineer Graph. Product terminals put it on `PATH`.
For another terminal, add `/path/to/metaengineer-graph/bin` to `PATH` or invoke the
wrapper by its full path. It selects compiled code if available and TypeScript
otherwise. `mg --help` prints usage.

Run inside a product folder or a child folder, or pass `--product <dir>`.
Add `--json` for structured output. Node commands resolve the graph from
`--graph`, then `MG_GRAPH`, then `.current-graph`. Product terminals receive
`MG_GRAPH` and `MG_SESSION`; marks, gate opens and evidence retain the session id.
`mg graph use` changes the shared fallback without changing terminal bindings.

## Server

```sh
mg serve [--port <n>] [--detach] [--json]
mg open [graph] [--json]
```

The launcher, which starts swarm workers, runs inside the app server, so
there is one server per storage home (`$METAENGINEER_HOME`). `mg serve` starts
it in the foreground (Ctrl-C stops it) and prints the tokenised URL. If a
server already runs for that home, it prints that server's URL and pid
instead of starting a second one. `--detach` starts it in the background,
logging to `$METAENGINEER_HOME/.server.log` (owner-only, never a symlink; the
log shows the address but not the token, so use `mg open` or `mg serve` for the URL). `--port` defaults to 4410; `0`
picks a free port. A port is used only when a new server starts.

`mg open` starts a detached server if none runs, then opens the URL with
`open` (macOS), `xdg-open` (Linux) or `start` (Windows). If none of these is
available, or it fails, `mg open` prints the URL. `mg open <graph>` selects that
graph of the current product (from the working folder, `MG_PRODUCT` or
`--product`) without changing the shared current graph.

Starts take an exclusive lock (`.server.lock`, taken over when its pid is
dead), so concurrent starts give one server. A recorded server whose process
lives but does not answer within 2 s blocks a new start with a "not answering"
error; a dead pid or a refused port counts as no server. The running server records its pid, address and startup token in
`$METAENGINEER_HOME/.server.json` (owner-only, removed on shutdown). Because
the URL carries the token, `mg serve` and `mg open` refuse to run inside agent
sessions (`MG_SESSION` or `MG_WORK` set). `mg swarm start` and `mg swarm redo`
fail with `no MetaEngineer Graph server is running … Start it with: mg serve`
when no server answers for the product's home, and queue nothing.

## Commands

| Command                                                                                                                                  | Purpose                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `mg graph list`                                                                                                                          | List graphs.                                            |
| `mg graph new <id> --title "<title>" [--kind work\|architecture] [--description "…"]`                                                    | Create a graph and set the shared current graph.        |
| `mg graph write <id> [--file <path> \| stdin]`                                                                                           | Replace validated Mermaid structure.                    |
| `mg graph show <id>`                                                                                                                     | Read structure and state.                               |
| `mg graph use <id>`                                                                                                                      | Set the shared fallback graph.                          |
| `mg node set <node> [--graph <id>] [--owner agent\|human] [--agent <name>] [--role <role>] [--description "…"] [--links <graph-id,...>]` | Assign owner, agent, role, description and graph links. |
| `mg evidence <node> "<summary>" [--link <url-or-path>] [--ok \| --fail] [--graph <id>]`                                                  | Append evidence and optional check result.              |
| `mg mark <node> pending\|running\|done\|failed\|skipped [--graph <id>] [--note "…"]`                                                     | Update an agent step’s status.                          |
| `mg gate open <node> [--graph <id>] [--note "…"]`                                                                                        | Request a human decision.                               |
| `mg gate wait <node> [--graph <id>] [--timeout <seconds>]`                                                                               | Wait for a UI decision.                                 |
| `mg autonomy show [--graph <id>] [--json]`                                                                                               | Check for unexpected changes and read autonomy state.   |
| `mg autonomy off --reason "…" [--graph <id>]`                                                                                            | Stop autonomy with a required one-line reason.          |
| `mg status [--graph <id>]`                                                                                                               | Read node statuses.                                     |

Autonomy commands use `--graph`, then `MG_GRAPH`, then the current graph.
For graphs without autonomy state, `mg autonomy show --json` prints `{"on":false}`;
otherwise it prints the stored state. There is no `mg autonomy on`: only the
UI API enables it. While autonomy is on, `mg graph write` and owner changes
with `mg node set` are refused.

## Products

```sh
mg product init <id> --pattern monorepo|multirepo --repo <name>=<path> [--repo …] [--rules <file>]
mg product init <id> --add-repo <name>=<path> [--add-repo …]
mg product sync-skills
```

`mg product init` creates a product under `METAENGINEER_HOME` (default
`~/metaengineer`), as the app's product wizard does. `--repo` is repeatable;
a monorepo takes exactly one, a multirepo at least one. Relative paths resolve
from the current folder. An existing path must be a git repository root; an
absent or empty path gets a new repository via `git init`. `--rules` reads the
product rules for `AGENTS.md` from a file. On an existing product the command
refuses unless it is given only `--add-repo`, which links more repositories into
a multirepo product.

Products keep their own copies of the skills in `skills/` and `.claude/skills/`.
`mg product sync-skills` overwrites those copies with the skills of the installed
MetaEngineer Graph; run it inside the product or with `--product <dir>`.

## Work registry

```sh
mg work list [--graph <id>] [--json]
mg work check [--graph <id>] [--json]
mg work stop <work-id> [--graph <id>]
mg work stop --all [--graph <id>]
```

Work commands use `--graph`, then `MG_GRAPH`, then the current graph. List shows
one row per run: id, item, round, harness, result, minutes, tokens (`?` when
unknown), and any failure reason or CLI version warning. JSON also includes
`lastOutputAt`, taken from the log's modification time.

Stop cancels queued rows immediately and asks running workers to stop. Their
shim sends TERM to the harness process group, then KILL after the grace period,
and saves any code changes before reporting the outcome. It also enforces each
worker's time limit while the app is closed. To stop all work before reverting
this feature, run `mg work stop --all --graph <id>` for each graph with live work.
Graph archive/delete, session delete and worktree removal refuse while work is
queued or running.

There is no `mg work start`. Only the server launcher starts registered rows,
while graph autonomy is on and within its parallel budget. Unsandboxed harnesses
require `allowUnsandboxed: true` in `product.json`; reviewers require enforced
read-only mode unless the same opt-in is set.
See [Connect your harnesses](../../guides/connect-harnesses/) and
[Autonomous mode and swarm](../../guides/autonomous-and-swarm/).

Workers receive `MG_WORK`, without the product/session variables or app token.
When `MG_WORK` is set, `mark`, `evidence`, `gate open|wait`, `graph new|write`,
`node set`, `template save`, `example`, `work stop`, `work check`, `autonomy off`
and `product init|sync-skills` refuse:
the launcher records worker results. Reading status, graphs and work, and
`autonomy show`, remain available. The lead agent, without `MG_WORK`, can still
turn autonomy off.

## Gate results

`mg gate wait` blocks indefinitely unless `--timeout <seconds>` is supplied
(decimal seconds are allowed). It returns the decision, optional comment and
`decidedAt`; exit codes are **0 approved**, **3 rejected**, **4 timeout**.
Bad input exits 1. Approval marks the gate done; rejection marks it failed.
Reopening clears the previous decision. Human gates cannot be completed or
skipped with `mg mark`; there is no CLI command to decide a gate.

## Graph format

Graph and node ids use lowercase kebab-case, start with a letter and contain at
most 100 characters. `mg graph new` requires `--title`, defaults to kind `work`,
and makes the graph current. `--links` accepts comma-separated existing graph ids.
`--ok` and `--fail` are mutually exclusive. Notes are one line.

`mg graph write` reads a file or standard input and validates the shared
Mermaid subset: `flowchart`/`graph`, TB/TD/LR directions, standard node shapes,
labelled edges and nested subgraphs. Styling and click directives are ignored;
unsupported or malformed syntax is rejected. Labels render as text. Nodes absent
from JSON default to agent-owned and pending.

## Example

```sh
mg graph new website --title "Website"
mg graph write website <<'GRAPH'
flowchart LR
  build[Build] --> review[Independent review]
  review --> approve{Approve merge?}
  approve -->|approved| merge[Merge]
  approve -->|rejected| build
GRAPH
mg node set build --graph website --agent claude --role implement
mg node set review --graph website --agent codex --role review
mg node set approve --graph website --owner human
mg evidence review "Required checks passed" --graph website --ok --link reports/review.md
mg gate open approve --graph website --note "Ready for review"
mg gate wait approve --graph website --json --timeout 540
```

This illustrates syntax; opening a gate requires the actual review evidence.
Run work through the [skills](../skills/) and follow every required review
and decision edge.

`mg work check` reconciles all work graphs in the current product; `--graph` limits
it to one graph. It applies completed exits, resolves lost runs with at most one
queued retry, reports stuck and duplicate work, clears stale checkouts, checks for
unexpected graph edits, and turns autonomy off when the run or token budget is
exhausted. It never launches workers or deletes work artifacts. Verified orphan
process groups are stopped; the command may wait through the TERM grace period
(default 30 seconds, plus up to two seconds to observe process exit). `--json`
prints the actions applied. `mg work list` marks silent workers as `(stuck)`;
being stuck alone never triggers a signal.
