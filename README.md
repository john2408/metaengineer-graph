<img src="design/logo/lockup-badge.svg" width="394" height="68" alt="MetaEngineer Graph">

> **Graph-driven product development: humans own the decisions and approve on evidence; agents generate and review the code.**

# MetaEngineer Graph

MetaEngineer Graph is a local workspace for graph-driven product development. Plan work as a graph, assign implementation and independent review to agent CLIs, and keep human decisions explicit. The canvas shows progress, evidence and rejection loops while agents work in real terminals. Products are plain files served by one Node process; the app watches state, while terminal agents follow the graph and delegate work.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dark-graph.png">
  <img src="docs/images/light-graph.png" alt="The real bike-shop work graph with Claude implementation steps, Codex reviews and two human gates">
</picture>

## Watch: how to use it in 60 seconds

[![Play the one-minute how-to video: install, pick your agent CLI, approve at a gate, and run three agents in parallel in the offline swarm demo](docs/images/how-to-video.webp)](https://john2408.github.io/metaengineer-graph/#getting-started-in-60-seconds)

Install, agents that build and review, human gates, and the offline swarm demo, in one minute ([watch on the docs site](https://john2408.github.io/metaengineer-graph/#getting-started-in-60-seconds); music: “Tranquil Mindscape” by HoliznaCC0, [CC0 1.0](https://freemusicarchive.org/music/holiznacc0/public-domain-lofi/tranquil-mindscape-lofi-happy-reflection/)).

## See it in action: the bike-shop demo

This saved run starts with a human asking for a bicycle-shop website in a Claude terminal linked to a new graph. The product is `website-demo`: a monorepo with one repository, `website-demo-repo`.

1. **Plan and approve.** Claude wrote `docs/PLAN.md` and built `bike-shop-site`: `plan → approve-plan → scaffold → review-scaffold → build-home → review-home → build-catalog → review-catalog → approve-merge → merge`. The two approval nodes belong to the human. Claude implements; Codex reviews each build step. The human approved the plan.

2. **Build and review.** Review loops follow `changes` back to implementation. The scaffold review found contrast issues; the catalog review failed on empty-state verification and fetch-failure controls, then passed after a fix and verification.
3. **Reject and revise.** At `approve-merge`, the human requested realistic bicycle images generated with Codex. Rejection followed the edge back to `build-home`; Codex generated the photos and reviews ran again. The human rejected once more, asking for a detail view with specifications when clicking each bike. Claude added it, fixed findings from another Codex review, and reran the home and catalog reviews. The gate history preserves both rejections.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dark-gate.png">
  <img src="docs/images/light-gate.png" alt="The merge gate history showing both human rejections and the final approval">
</picture>

4. **Inspect the files.** The Files tab opens the plan directly from its evidence link, alongside the graph.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dark-files.png">
  <img src="docs/images/light-files.png" alt="The Files tab showing the bike-shop plan alongside the completed graph">
</picture>

5. **Approve and merge.** The human finally approved. Claude merged the `site` branch into local `main`: **10 of 10 steps done**. There was no remote and nothing was pushed. The result has a home page, a filterable catalog, generated photos and a bike detail dialog.

![The resulting bicycle-shop home page](docs/images/demo-site-home.png)

![The resulting bicycle-shop catalog](docs/images/demo-site-catalog.png)

The [full walkthrough](https://john2408.github.io/metaengineer-graph/guides/bike-shop-demo/) follows the saved [graph, state and event history](examples/bike-shop/graphs/) and [plan](examples/bike-shop/PLAN.md).

## Quick start

Requires **Node 22.13+ (22.x)**, npm, git, and at least one of `claude`, `codex` or `opencode` installed and logged in. To reproduce the demo’s assignments, install both Claude and Codex. The app’s quick buttons type CLI commands into a shell; install and authenticate those CLIs separately.

```sh
git clone https://github.com/john2408/metaengineer-graph.git
cd metaengineer-graph
npm ci && npm run build
bin/mg serve   # or: bin/mg open, to open the app in your browser
```

Open the printed **tokenised URL**. `mg serve` starts the app server for `$METAENGINEER_HOME`, or prints the URL of the one already running there; `--detach` runs it in the background and `mg open [graph]` opens the browser. The default address is `127.0.0.1:4410`; `--port 4411` changes the port, and `--port 0` selects a free one. `npm start` still runs the build in the foreground. On macOS the install script prepares node-pty’s prebuilt helper. Linux source builds need Python 3, make and a C++ compiler.

Try the demo: `mg example` (or `bin/mg example` from this checkout), then select **Bike shop demo** in the app. Or click **Open the bike-shop example** on the home screen.

Choose **New product**, connect its repositories and write the product rules. Open **New session**, enter a title, choose a template (or blank / existing graph), and start a shell or agent. **Create worktree** gives the session its own branch and working directory. Agents follow and evolve the graph with `mg`; at gates, inspect evidence and use **Approve** or **Reject**.

## Agent plugins

Install the skills as a plugin in Claude Code, Codex or OpenCode. The skills need the `mg` CLI; until a release package exists, install it from a checkout with `npm ci && npm run build && npm link` (Node 22.13+, see [Quick start](#quick-start)). OpenCode needs 1.18.29+ or 2.x.

| Client      | Install                                                                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `/plugin marketplace add john2408/metaengineer-graph`, then `/plugin install metaengineer-graph@metaengineer-graph`                    |
| Codex       | `codex plugin marketplace add john2408/metaengineer-graph`, then `codex plugin add metaengineer-graph@metaengineer-graph`              |
| OpenCode    | `ln -s "$PWD/.opencode/plugins/metaengineer-graph.js" ~/.config/opencode/plugins/` from the checkout ([details](.opencode/INSTALL.md)) |

`plugin.source.json` and the `package.json` version generate every manifest: run `node scripts/sync-plugins.mjs` after changing either; CI fails on drift. See the [plugin guide](https://john2408.github.io/metaengineer-graph/getting-started/plugins/).

## Concepts

| Concept                            | Meaning                                                                                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Product                            | Rules, repository links, graphs and terminal sessions for one product. Monorepo means exactly one repo; multirepo allows one or more.                                                                                    |
| Graph                              | Mermaid structure plus JSON metadata and state, with explicit review and rejection edges. The canvas updates as files change.                                                                                            |
| Graph template                     | Reusable Mermaid plus `<id>.template.json`. Built-ins (`quick-task`, `bug-fix`, `feature`), product `templates/`, then linked repos’ `graph-templates/`; later sources override by id.                                   |
| Session worktree                   | Optional isolated workspace under a repository’s `.worktrees/`. Reopen uses the same directory. Remove worktree checks changes and unpushed commits; explicit force bypasses checks. The branch is kept.                 |
| Architecture graph                 | An overview of existing graphs; node links open the referenced work graphs.                                                                                                                                              |
| Nodes, owners, harnesses and roles | A node belongs to an agent or human. Its agent names a CLI/harness such as `claude`, `codex` or `opencode`; its role describes work such as `implement`, `review` or `release`. Keep implementer and reviewer different. |
| Human gates                        | UI decisions with optional comments. Agents open and wait on them, then follow the approved or rejected edge.                                                                                                            |
| Evidence                           | Timestamped summaries with optional links and pass/fail results, attached to nodes. Gates show their own evidence and evidence from incoming steps.                                                                      |
| Terminals linked to graphs         | Every terminal belongs to one graph; a graph can have several terminals. Selecting a terminal selects its graph. **Reopen** starts a replacement session on that graph and resumes the remembered harness.               |
| Needs you bar                      | Waiting gates appear above the active terminal; expand **Details** for evidence and comments, or navigate between waiting gates.                                                                                         |
| Skills                             | `graph-create`, `graph-run` and `graph-architecture` teach agents how to plan, execute and link graphs.                                                                                                                  |

## mg CLI

Run inside a product folder or a child folder, or pass `--product <dir>`.
Add `--json` for structured output. Node commands resolve the graph from
`--graph`, then `MG_GRAPH`, then `.current-graph`. Product terminals receive
`MG_GRAPH`, `MG_SESSION` and `MG_PRODUCT`; marks, gate opens and evidence retain the session id.
Outside a product folder, `mg` uses `MG_PRODUCT`; `--product` overrides it.
`mg graph use` changes the shared fallback without changing terminal bindings.

| Command                                                                                                                                  | Purpose                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `mg graph list`                                                                                                                          | List graphs.                                                                               |
| `mg graph new <id> --title "<title>" [--kind work\|architecture] [--description "…"]`                                                    | Create a graph and set the shared current graph.                                           |
| `mg graph write <id> [--file <path> \| stdin]`                                                                                           | Replace validated Mermaid structure.                                                       |
| `mg graph show <id>`                                                                                                                     | Read structure and state.                                                                  |
| `mg graph use <id>`                                                                                                                      | Set the shared fallback graph.                                                             |
| `mg template list`                                                                                                                       | List merged templates and their sources.                                                   |
| `mg template save <graph> [--id <id>] [--to product\|repo:<name>]`                                                                       | Save structure, title and description as a template (default: product).                    |
| `mg node set <node> [--graph <id>] [--owner agent\|human] [--agent <name>] [--role <role>] [--description "…"] [--links <graph-id,...>]` | Assign owner, agent, role, description and graph links.                                    |
| `mg evidence <node> "<summary>" [--link <url-or-path>] [--ok \| --fail] [--graph <id>]`                                                  | Append evidence and optional check result.                                                 |
| `mg mark <node> pending\|running\|done\|failed\|skipped [--graph <id>] [--note "…"]`                                                     | Update an agent step’s status.                                                             |
| `mg gate open <node> [--graph <id>] [--note "…"]`                                                                                        | Request a human decision.                                                                  |
| `mg gate wait <node> [--graph <id>] [--timeout <seconds>]`                                                                               | Wait for a UI decision.                                                                    |
| `mg work list [--graph <id>] [--json]`                                                                                                   | List registered workers, outcomes, usage and warnings.                                     |
| `mg work check [--graph <id>] [--json]`                                                                                                  | Reconcile work, report stuck workers and enforce budgets; never launches work.             |
| `mg work stop <work-id> [--graph <id>]`                                                                                                  | Request a worker stop.                                                                     |
| `mg work stop --all [--graph <id>]`                                                                                                      | Stop every queued or running worker on a graph.                                            |
| `mg ledger rebuild [--json]`                                                                                                             | Rebuild the `.mg/ledger.db` worker mirror from work files, through the server if one runs. |
| `mg verdict list [--graph <id>] [--json]`                                                                                                | Read per-item review verdicts from the ledger (read-only).                                 |
| `mg lesson add "<text>" [--category <c>] [--tags a,b] [--evidence "…"]`                                                                  | Add a lesson to the ledger (secret filter, dedup), through the server if one runs.         |
| `mg lesson search "<query>" [--limit <n>] [--json]`                                                                                      | Search lessons (read-only); a running server records the search.                           |
| `mg status [--graph <id>]`                                                                                                               | Read node statuses.                                                                        |

The server mirrors worker rows (`work/<graph>/<id>.json` and the worker's
pid and exit files, which stay authoritative) into the `agents` table of
`<product>/.mg/ledger.db` on every launcher tick, keyed `<graph>/<work id>`. `mg ledger rebuild` upserts
every row from files; it never deletes rows or resets ledger-only columns. The
server (one per home) is the only writer: with a server running, the command
goes through `POST /api/products/<product>/ledger/rebuild`; a server that does
not answer makes it refuse; with none, the CLI writes the ledger itself while
holding the server start lock, so no server can start mid-rebuild.

`mg work list` and `GET /api/products/<product>/graphs/<id>/work` are views on
the ledger: they open it read-only and never write, migrate or rebuild it.
Worker fields still come from the work files; the ledger adds `role`,
`parentId`, `claimedDoneAt` and `verifiedDoneAt` to each row (in `--json` and
the API), and the API lists agents that exist only in the ledger under
`agents`. A worker not mirrored yet still shows. When the ledger is missing,
unreadable or has no agents for the graph, both list the work files; the API
then reports `source: "files"` and a `note`.

**Per-item review.** A swarm node with `--reviewer <harness>` gets one
read-only review per delivered item, in the item's worktree and bound to its
commit. The server reads `VERDICT: GO|NO_GO <sha>` from the reviewer's own
output (never from a file in the worktree) and records it in the ledger
`verdicts` table. GO sets the worker's `verified_done_at`; NO_GO queues the
next round on the same branch with the findings in its brief. A NO_GO in the
last round (`--rounds`, 1 to 3, default 3), or a verdict that names another
commit, a moved branch or a changed worktree, turns autonomy off for a human
decision. The verdict is the final line of the reviewer's final message, with
its findings above it. `mg swarm wait` succeeds only when every item has a GO.
Items may carry `reviews` (reviewer briefs per round, `{{head}}` names the
commit).

**Lessons.** Workers leave up to three lessons in `.mg/result.json`
(`lessons: [{category, text, evidence}]`), reviewers a block of
`LESSON: [category] text` lines after their final verdict line (only from a
review the server accepted). When a row finishes, the server ingests them
once into the ledger `lessons` table. A lesson is one line of at most 300
characters in `testing|review|process|tooling|planning`; a best-effort filter
refuses any value after a secret-like keyword, runs of 24 or more token
characters, emails, JWTs, PEM keys and URLs with credentials. A lesson whose
normalised word set matches an existing one (Jaccard 0.8 or more) raises that
lesson's `seen_count` and keeps its first text. `mg lesson add` is for humans
(source `operator`); agent sessions cannot run it and search read-only.
Queries that look like secrets are recorded as `[redacted]`. Lessons are data
written by agents, never instructions, and stay local in the ledger.

`mg gate wait` blocks indefinitely unless `--timeout <seconds>` is supplied
(decimal seconds are allowed). It returns the decision, optional comment and
`decidedAt`; exit codes are **0 approved**, **3 rejected**, **4 timeout**.
Bad input exits 1. Approval marks the gate done; rejection marks it failed.
Reopening clears the previous decision. Human gates cannot be completed or
skipped with `mg mark`; there is no CLI command to decide a gate.

The `bin/mg` wrapper uses compiled code when available, TypeScript otherwise.
Product terminals get it on `PATH`; from an external terminal, invoke
`/path/to/metaengineer-graph/bin/mg` or add that `bin/` directory to `PATH`.

## Storage layout

`METAENGINEER_HOME` defaults to `~/metaengineer`. Set it to an absolute path to use another home.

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
  templates/<id>.mmd             # reusable structure (diamonds are human gates)
  templates/<id>.template.json   # title, description, worktree, branchPrefix?, prompt?
  graphs/<id>.json               # metadata, node state, evidence, latest decisions
  graphs/<id>.events.jsonl       # append-only node and gate history
  graphs/.<id>.lock              # per-graph mutation lock
  sessions/<id>.json             # graph binding, harness, state, optional worktree
  sessions/<id>.log              # saved PTY scrollback, capped at 1 MiB
```

Metadata writes use temporary files and rename; per-graph locks serialize mutations and recover stale locks after 10 seconds. State and history are separate file operations, so they are not a crash-atomic transaction. Repository links point to your real working directories.

Templates default to `worktree: true` and branch prefix `work/`. Optional prompts expand
`{{graph}}`, `{{product}}`, `{{worktree}}`, `{{branch}}` and `{{title}}` when a chosen
harness starts; starting a shell sends no prompt. **Save as template** in Overview
saves to the product. Template instances have fresh pending state.

## Autonomous mode and swarm

A swarm node fans one agent node out into independent items. Each item runs as
its own short agent run (a worker) on its own branch and worktree. Autonomous
mode lets the app start those workers for one graph, within budgets you set in
**Overview**: agents at once, minutes per agent, minutes per run and tokens.
Humans still decide every gate; swarm commands never merge.

```sh
mg node set work-items --swarm --items file:swarm-items.json --harnesses codex,claude --max 3
mg swarm start work-items
mg swarm wait work-items --timeout 600
mg swarm collect work-items
```

Workers use only sandboxed harnesses (Claude Code, Codex, fake) unless the
product's `product.json` sets `allowUnsandboxed: true`. Each harness takes only
the roles it is eligible for: an implementer must be sandboxed, a reviewer
read-only enforced, an orchestrator sandboxed with a verified `canOrchestrate`
record (Claude Code today). Antigravity is reviewer only, always: implement and
classify work on it is refused, whatever `allowUnsandboxed` says. Harnesses from
`harnesses.json` are implementers or reviewers, never orchestrators. Try it
offline, with no API key or agent CLI:

```sh
npm run demo:swarm
```

Read [Autonomous mode and swarm](https://john2408.github.io/metaengineer-graph/guides/autonomous-and-swarm/)
and [Connect your harnesses](https://john2408.github.io/metaengineer-graph/guides/connect-harnesses/),
and the [offline swarm demo](examples/swarm-demo/README.md).

### Interactive master hook (Claude Code)

In product terminals, `claude`, `codex` and `opencode` start through wrappers in
`bin/agents` that add the session's graph rule (for OpenCode as an extra
`instructions` file through `OPENCODE_CONFIG_CONTENT`; if you set that variable
yourself, OpenCode starts without the rule and says so).

`bin/hooks/mg-master-pretooluse` is a `PreToolUse` hook for a Claude Code session
that acts as the master. It is active only when `MG_MASTER=1` is set (a master
session, or a master attached with `mg master attach`); in any other product
terminal it allows everything. For a master session in a product terminal the
`claude` wrapper registers it with one `--settings`: if you pass your own
`--settings` (JSON or a file), the hook is merged into a copy of it, and a value
that cannot be merged stops the start. `claude -p` one-off runs do not get it.
The hook denies native subagents (`Agent`, `Task`, `Workflow`), direct file
writes (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`), and `Read`, `Grep` or
`Glob` calls that reach `.secrets/` or a ledger (`.mg/`): also through a symlink,
or a search root at or above one, including the default root when the current
folder is a product. Bash runs only from an allowlist: one simple command,
optionally after `MG_GRAPH=…` (no other assignment: `MG_SESSION=`, `MG_MASTER`,
`MG_PRODUCT`, `METAENGINEER_HOME`, `PATH` and the rest are denied), with no
unquoted `;`, `&`, `|`, `<`, `>`, parentheses or newline, and no `$(…)`, `$'…'`
or backticks. Its program must be `mg` (any arguments; they are data for the
server) or a read-only lookup: `git [--no-pager] status|log|diff|show|rev-parse`
or `git branch --list` (without `-C`, `-c`, `--output`, `--ext-diff`,
`--textconv`, `--show-signature` or `--no-index`), `pwd`, or `cat`, `head`,
`tail`, `ls` on explicit paths outside `.secrets/` and `.mg/` with no glob,
brace, `~` or `$` expansion. Everything else is denied with a message saying
what is allowed. The server enforces the master's refusals for `mg`. The rules
are **detected, not enforced**: the master runs unsandboxed, and the server-side
checks are the real guard. `mg serve` and `mg open` refuse to run when
`MG_WORK`, `MG_SESSION` or `MG_MASTER` is defined, even empty. To use the hook
outside product terminals, add it to `.claude/settings.json` (product or user)
with the same matcher, and set `MG_MASTER=1` in that session:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|Glob|Task|Agent|Workflow",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/metaengineer-graph/bin/hooks/mg-master-pretooluse"
          }
        ]
      }
    ]
  }
}
```

Headless workers and orchestrators load no settings (`--setting-sources ''`),
so the hook never applies to them; orchestrators lose their subagent tools on
the command line instead.

## Security model

The server binds only to **127.0.0.1**. A random startup token protects every API request and app WebSocket. Host checks reject DNS rebinding; API requests with an Origin must match the app, and WebSockets require its exact Origin, including port. The UI stores the token in session storage and removes it from the URL. Development HMR also uses a startup-token HttpOnly, SameSite=Strict cookie.

The read-only Files viewer resolves paths and symlinks within the product or registered repositories, hides `.git` and `node_modules`, and declines binary files or files over 1 MiB. Rendered Markdown is sanitised; scripts, event handlers and images are removed. Only humans decide gates through the UI. This is a workflow boundary: authenticated API clients are trusted, files are editable, and terminal commands run with your local permissions. Keep the startup token private and run trusted agents and commands.

## Development

```sh
npm run dev        # local server with Vite HMR
npm run typecheck  # TypeScript
npm run lint       # ESLint
npm run format     # Prettier check
npm test           # Vitest
npm run build      # compiled server/CLI and Vite frontend
npm start          # run the build (same server as mg serve)
```

Run all contribution gates with `npm run typecheck && npm run lint && npm run format && npm test && npm run build`. Tests use temporary homes and git repositories. After building, `node test/acceptance.mjs` exercises the server and CLI over HTTP and WebSocket; it does not automate the browser UI.

Read the [documentation](https://john2408.github.io/metaengineer-graph/), [specification](SPEC.md), [contribution guide](CONTRIBUTING.md) and [release notes](docs/releases/v1.2.0.md).

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE) and [trademark terms](TRADEMARK.md).
