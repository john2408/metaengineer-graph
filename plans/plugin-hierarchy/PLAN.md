# Plugins, agent hierarchy and full autonomy (plan for G1)

Status: **Approved by John on 2026-12-31 (G1: "G1 OK, push the plan as PR") with the
recommendations of decisions D1–D10.** Reviewed by Fable 5.2: rounds 1–3 NO_GO, round 4 GO.
Minor notes of round 4 applied. Builds on `plans/autonomous-swarm/PLAN.md` (phase A merged).
Each slice is one small PR against `main`, signed off (DCO), reviewed read-only by a second
model with GO on the final pushed commit, CI green, and merged only after John's OK.

## Why

Today MetaEngineer Graph is an app you clone and start. One lead agent follows a graph in one
terminal and can fan out short workers at a swarm node. Gates are decided in the UI only.

What made the setup this is modelled on productive was three things the open-source version
does not have yet:

1. **A hierarchy, not one agent.** A master session talks to the human and never implements.
   It hands the work to an orchestrator. When the orchestrator is busy, it starts temporary
   child orchestrators for groups of tasks, so it never becomes the bottleneck. Orchestrators
   start subagents that implement, review and test, each on the model that fits the step.
2. **Graphs instead of plans.** Every agent that plans writes a graph, not a plain text plan.
   The human can always open it on localhost and see who does what, what is done, what waits
   for them, and the evidence.
3. **Autonomy with gates.** Agents implement, review, merge and prepare migrations on their
   own, and stop at the human gates in the graph.

This plan brings these patterns to anyone, installable as a **Claude Code, Codex or OpenCode
plugin**, with a **local SQLite ledger** that tracks every agent. It targets general software
work: a new product or an existing one. There is no inbox or control-tower input; the triage
template of the old plan (slice 8) is dropped.

## Ideas we port (concepts only)

Only ideas move from the private setup; no code, names, graphs or integrations.

| Idea                                 | What it means here                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master never implements              | The interactive session plans with the human, starts the orchestrator, relays gates. Enforced by the role in its capability, not only by a skill. |
| Orchestrator is never the bottleneck | Waiting items or a gate decision that is not picked up trigger a temporary child orchestrator.                                                    |
| Every agent reports to one ledger    | Start, heartbeat, status, claimed-done and verified-done, parent, usage, in SQLite.                                                               |
| Claimed done is not verified done    | A row is `verified` only after its reviewer's verdict and the checks pass.                                                                        |
| Implementer and reviewer differ      | Different harness or model per step; the reviewer never grades its own work.                                                                      |
| Approval with the human's own words  | A gate can be approved in chat; the words are stored with the gate as an audit note.                                                              |
| Irreversible steps stay human        | Applying migrations, deploys: a human gate in the UI only.                                                                                        |

## Target picture

```text
Human ──chat──> Master session (claude | codex | opencode; PTY session owned by the server)
                  │  writes the run graph, asks G1, relays gates, watches the ledger
                  ▼
               Orchestrator (headless, one per run, capability "orchestrator")
                  │  runs agent steps, queues workers, starts child orchestrators
        ┌─────────┼──────────────┐
        ▼         ▼              ▼
   Child orch.  Child orch.   Workers (implement | review | test), sandboxed, own worktree
   (temporary, template sub-graph, carved budget)
        ▼
     Workers
State: graph files (structure, gate decisions, events) + SQLite ledger (runs, agents, verdicts)
View:  UI on 127.0.0.1 (`mg open`) and `mg run watch`
```

## Design

### 1. Server you can start from anywhere

- `mg serve` starts the app (or finds the running one) for `$METAENGINEER_HOME` and prints the
  tokenised URL; `mg open [graph]` opens it in the browser. The launcher, supervisor and
  ledger writer live in the server, so every launch needs it: `mg agent spawn` and
  `mg swarm start` only queue a row and fail with a clear message when no server runs.
- The release package (D5) ships `dist` (server and web), so no `tsx` or devDependency is
  needed. Web-only packages (React, xterm, …) move to devDependencies because Vite bundles them.
  `node-pty` becomes an optional dependency loaded lazily by the server terminal only, so the
  CLI works without it.
- `npx -y <release URL> mg install` runs once and writes a stable `mg` shim to
  `$METAENGINEER_HOME/bin`; the launcher puts that absolute path on every agent's PATH (as
  `MG_AGENTS_DIR` does for sessions, `src/server/terminal.ts:399`), so sandboxed agents never
  need npx or network.

### 2. Capabilities instead of environment guesses

Today the only role signal is whether `MG_WORK` is set (`src/cli/index.ts:86-108`), which any
agent can unset. The new rule:

- The server issues a **capability token** per agent: role (`master|orchestrator|child|worker`),
  run, graph, allowed operations, expiry. Tokens are random, kept in server memory and the
  ledger (hashed), and passed to the agent's process only.
- The CLI sends state changes for orchestrators, children and the master to the server
  (`/api/agent/*`, authenticated by the token). The server decides by the token's role, not by
  the environment. Workers keep today's file-based path for their own row and evidence.
- **Two ways to be the master.** (a) A session started in the app's terminal with role
  `master`: the server puts the capability into its PTY environment at spawn. (b) A session
  the user started in their own Claude Code, Codex or OpenCode (the plugin case):
  `mg master attach` registers it and prints a pairing code; the human confirms the code once
  in the UI; the server then issues the master capability, which the CLI keeps **outside the product**
  (`$METAENGINEER_HOME/.secrets/master-<run>.token`, mode 600) and which expires with the run.
  Every launch class gets a read-deny rule for `$METAENGINEER_HOME/.secrets/`, and an escape
  test per adapter proves a sandboxed agent cannot read it (`canProtectSecrets`); a run
  is **chat-eligible** only when every non-master agent is sandboxed or a read-only-enforced
  reviewer (Antigravity) **and** has passed `canProtectSecrets`. Chat approval (D2) and
  autonomy-on from chat (D3) exist only in chat-eligible runs; this is the one rule used
  everywhere in this plan. There is one active master per run:
  `mg` resolves the token from the product's active run, so it works in a plugin shell where
  the environment does not persist; `attach` on a run that already has a master is refused
  unless the human confirms a replacement in the UI. Any unsandboxed process running as the
  user could use that token; this is why only chat-eligible runs allow chat approval. Gate nonces reach an attached master through
  `mg run watch --follow`, a long-poll on the API authenticated by the master capability, not
  through PTY typing. The launcher never forwards a parent's capability to a child (children get their own, fresh
  capability) (`workerEnv`
  strips `MG_*`, `src/server/launcher.ts:84-95`).
- **API only with a capability:** when a capability is present, the CLI makes every change
  through the server API and never writes graph files itself. `/api/agent/*` accepts
  capability auth only, and a capability authorises no other route (today every `/api` route
  needs the startup token, `src/server/app.ts:49-55`, which agents never receive).
- **Enforced vs detected.** For sandboxed agents (workers, orchestrators, children) the role
  rules are enforced: they cannot write graph files or the ledger outside the API. The master
  runs unsandboxed in the user's shell, so its refusals are enforced for `mg` commands and
  **detected** for anything else: the tamper check validates every chat decision and
  autonomy-on against the server-held nonce record, not against the events file, so a decision
  written by hand is flagged and turns autonomy off.
- **Orchestrator launch class:** an orchestrator or child runs in a scratch directory inside
  the product, sandboxed, with network access limited to `127.0.0.1` so it can reach the
  server. It never writes repos, `graphs/` or the ledger directly. Repository and GitHub
  actions it decides on (join, merge, `gh pr`) are executed **by the server** on an
  authorised API call; merge conflicts become a worker item in its own worktree. Slice 8 starts
  with a spike that confirms localhost access for Claude Code and Codex sandboxes; a harness
  that cannot reach it cannot orchestrate (`canOrchestrate` per adapter).
- **Orchestrator lifetime:** an orchestrator does not wait hours in one process. It works in
  **turns**: each launch reads the graph and ledger, advances everything it can, queues
  workers, and exits when only waits remain (gates, workers), within `workerMinutes`. The
  supervisor relaunches it on the next relevant event (worker done, gate decided, timer), and
  after a server restart, until the run ends or `runMinutes` is used. Relaunches are debounced (one pending turn per
  orchestrator, minimum 30 s apart) and capped per run (`maxTurns`, default 40); every turn is
  charged to the run budget. State lives only in
  graph files and the ledger, so every turn can resume.
- **Native subagents** (a harness's own subagent tool) never reach the ledger and would share
  the parent's environment. Headless orchestrators and children: blocked on the command line
  of the orchestrator launch class (the adapter's disallowed-tools option; the spike in slice
  8 verifies the flag per harness, because `claude -p` runs with `--setting-sources ''` and
  loads no plugin hooks, `src/core/harnesses/claude.ts:56-61`). Interactive master: the Claude
  plugin ships a `PreToolUse` hook that blocks the subagent tool in MetaEngineer sessions;
  skills forbid it. For other harnesses this is a documented limit.

### 3. SQLite ledger

- File: `<product>/.mg/ledger.db`, one per product.
- **Authoritative for:** `runs`, `agents`, `verdicts`, `capabilities`, `lessons`.
- **Stays in graph files (authoritative):** graph structure (`.mmd` + JSON), gate decisions,
  `graphs/<id>.events.jsonl`, autonomy and its tamper check. Unchanged write path under the
  graph lock.
- **Mirrored:** worker rows (`work/<graph>/<id>.json`, pid, exit and result files written by
  `bin/mg-worker`) stay the files the shim and supervisor use; the server mirrors them into
  `agents` and can rebuild the mirror from files (`mg ledger rebuild`). Rebuild upserts by
  work id and never deletes rows or resets ledger-only columns (orchestrator rows,
  `verified_done_at`, capabilities). Readers move to the ledger only for views (`mg work list`,
  `mg run watch`, UI agent tree). Sandboxed agents read through the API, never the database
  file (a read-only WAL open still needs the `-shm` file).
- Tables (schema v1, forward-only migrations in code):
  - `runs` (id, graph, started_at, ended_at, status, budget, used)
  - `agents` (id, run, parent_id, role, harness, model, node, item, worktree, branch, pid,
    status, claimed_done_at, verified_done_at, started_at, heartbeat_at, ended_at, tokens)
  - `verdicts` (agent, reviewer_agent, head_sha, verdict `GO|NO_GO`, file, at)
  - `capabilities` (id, agent, role, run, token_hash, ops, expires_at, revoked_at)
- **Concurrency:** one writer helper in the server; WAL mode, `busy_timeout` 5 s,
  `BEGIN IMMEDIATE` for writes, short transactions. The CLI never writes the database; it calls
  the server (or, for views without a server, opens it read-only).
- **Nonces:** table `nonces` (hash, run, gate or `autonomy`, issued_at, used_at), so a
  restart does not invalidate valid chat decisions. An unsandboxed master can still write the
  database file, so for the master this is detection, not prevention.
- **Engine (D1):** Node 22.13+ and the built-in `node:sqlite`. Slice 1 starts with a spike:
  `node-pty` 1.1.0 prebuilds and `scripts/prepare-pty.mjs` on Node 22 and 24, vitest resolving
  `node:sqlite`, `@types/node` update; `engines`, `ci.yml`, `release.yml` and `README.md`
  change in the same slice.

### 4. Hierarchy

- `mg agent spawn --role orchestrator|child --parent <agent> --graph <g> [--harness]` queues a
  row; the server's launcher starts it with a fresh capability. Depth limit: master →
  orchestrator → child → worker (children cannot start children). Only adapters with
  `canOrchestrate` can be orchestrators.
- **Master refusals (server side):** the master capability cannot mark agent steps done,
  cannot start workers, cannot commit through `mg`. It can write the run graph before
  autonomy is on, start the orchestrator, read everything, and record chat approvals (§6).
- **Child orchestrators (D8):** a child takes over a group of items of a node that is already
  part of the approved graph. Its sub-graph is generated from a fixed template (`implement →
review → verify` per item), so it is not a new, unapproved plan. It inherits the run's
  autonomy, and its budget is carved from the parent's remaining budget inside the
  supervisor's budget transaction; the run total never grows. Trigger: more than `childAfter`
  items waiting (default 3) or items released by an already decided gate are not picked up within
  `childAfterMinutes` (default 5); the child takes over those items, the gate itself was
  decided by the human. The parent node shows the child graph as a link and completes when it does.
  Anything outside the template is a deviation: the orchestrator stops and asks.
- `mg run watch [--follow] [--json]`: the master's view (agents by parent, stale heartbeats,
  claimed vs verified, gates waiting). The master skill relays gates to the human in chat.

### 5. Plugins and onboarding

- One source file, three generated manifests, a sync script and a CI drift check:
  - Claude Code: `.claude-plugin/plugin.json` + `.claude-plugin/marketplace.json`.
  - Codex: `.codex-plugin/plugin.json` + `.agents/plugins/marketplace.json`.
  - OpenCode: `.opencode/plugins/metaengineer-graph.js` registering the skills directory.
- Skills: `graph-create`, `graph-run`, `graph-architecture` (existing); `product-init`
  (ships with slice 4); `graph-master`, `graph-orchestrate`, `graph-autonomous` (slice 20).
- The plugin needs the `mg` CLI. Skills check `mg --version`; if it is missing they show the
  one-line `mg install` command (D5) and run it only after the user agrees.
- `mg product init <name> --pattern monorepo|multirepo --repo <name>=<path> [...]
[--rules file]` creates a product as the Wizard does; on an existing product it fails unless
  `--add-repo` (new core function `addRepo`). Products keep their copied skills (clone users
  depend on them; `AGENTS.md` points at `skills/…`); `mg product sync-skills` refreshes them.
- Skill `product-init`: new or existing product? For existing: which repositories to focus on,
  then `mg product init`, `mg serve`, `mg open`, first graph. For new: name and `git init`.

### 6. Full autonomy

- **Per-item review** (old slice 6): a different harness reviews each result;
  `VERDICT: GO|NO_GO <sha>` goes into `verdicts`; at most 3 rounds, then stop.
- **Join and local merge** (old slice 7): `mg swarm join` builds one integration branch from
  verified items; `mg merge` merges it after the merge gate is approved, at the exact head that
  was reviewed (base and head tamper check).
- **Remote PR steps (D4):** `mg pr open` and `mg pr merge` through `gh`, only on a branch the
  run owns, after an approved gate naming the exact head SHA, with
  `gh pr merge --match-head-commit <sha>` and required checks green; then the local base is
  re-synced so the base-head check stays valid. Never force push, never push to the default
  branch directly.
- **Migrations:** writing a migration file is ordinary code (implement + review). Applying it,
  a deploy, or any node with `irreversible: true` is a gate that autonomy never passes and chat
  approval cannot pass (UI only). Honest limit: agents have a shell, so this is a rule the tool
  enforces for its own commands and the skills, not a sandbox guarantee; workers are
  sandboxed, the master and orchestrators are bound by their skills.
- **Chat approval (D2):** a gate with `"approval": "chat"`, when it becomes pending, gets a
  one-time nonce from the server, delivered only to the master (its PTY, or the attached
  master's `mg run watch --follow`). The master
  records the approval with `mg gate approve <node> --nonce <n> --quote "<human's words>"`.
  The server accepts it only with the master capability, a valid nonce for that gate, a
  non-empty quote, a non-irreversible gate, and only in a chat-eligible run (§2). The quote is an audit note, not proof that the human wrote it; the UI shows it and
  can overrule. The tamper check learns the `chat` channel (decision + nonce event pair).
- **Autonomy on from the master (D3):** same mechanism: `mg autonomy on --nonce --quote`,
  `by: 'chat'`; `turnOn` and `checkAutonomy` (`src/core/autonomy.ts:56-81, 192-195`) accept
  the `chat` channel with its nonce event. Orchestrators and workers can only turn it off.

### 7. Client coverage: who can be master, who can be a subagent

Three layers, so any existing agent user can join:

| Layer                                     | What it needs                                                      | Clients                                                                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Master (plugin)                           | Plugin install: skills + hook                                      | Claude Code, Codex, OpenCode                                                                                                    |
| Master (skills only)                      | Reads `AGENTS.md` and the copied `skills/`; runs `mg` in its shell | Any agent with a shell that reads `AGENTS.md` (e.g. Antigravity); verified per client in slice 20                               |
| Subagent (worker, reviewer, orchestrator) | A headless CLI the launcher can start                              | Built-in adapters: claude, codex, opencode, antigravity (reviewer only), fake; any other CLI through `<product>/harnesses.json` |

Grok: no built-in adapter today. If a Grok coding CLI with a headless mode is available, it
joins through `harnesses.json` as a worker or reviewer. Generic harnesses are never sandboxed
(`src/core/harnesses/generic.ts:5-8`): they need `allowUnsandboxed`, can never orchestrate,
and switch chat approval off for that run; a built-in adapter only after a spike
(D9). The same applies to any new client: the generic adapter is the open door.

The `mg` CLI and server are the shared engine behind every client; the plugin and skills only
teach each client how to use it. That is why the engine ships once (D5) and not per client.

### 8. Harness coverage

- `bin/agents` wrappers exist for `claude` and `codex`; add `opencode`.
- Antigravity is `sandboxed: false, readOnlyEnforced: true`: reviewer only, never implementer
  or orchestrator in autonomous runs.

### 9. Lessons learned (learning loop)

Every subagent leaves what it learned; the next plan starts from it.

- **Capture, by role.**
  - Workers write up to 3 lessons into `.mg/result.json` (`lessons: [{category, text,
evidence}]`), which the shim already copies (`bin/mg-worker:370-377`); the server ingests
    them on exit.
  - Reviewers (read-only tools, `src/core/harnesses/claude.ts:63-64`) add `LESSON:` lines next
    to `VERDICT:` in their final message; the server parses them.
  - Orchestrators and children use `mg lesson add` through the API, once per run phase (not
    per turn), to keep the volume low.
  - Fixed NO_GO findings become a lesson automatically (from `verdicts`).
  - The ledger stores agent, role, harness, model, run, node, repo and time.
- **Shape and safety.** One line, at most 300 characters, categories `testing|review|process|
tooling|planning`. Lessons are written by agents that read untrusted text, so they are a
  possible injection path: skills present them as **data, never as instructions**; a
  best-effort secret filter (token and key patterns) runs on text, evidence and export and
  refuses matches.
- **Dedup.** Word-set Jaccard similarity on normalised text, threshold 0.8, plain TypeScript;
  a repeated lesson increments `seen_count` and links the new run.
- **Lookup before planning.** Planner skills run `mg lesson search --repo <r> --topic "<task>"`
  before writing a graph. The server records every search per run, and the graph's JSON stores
  that reference (`lessonsSearch`). `mg graph write` warns on stderr when a run has no recorded
  search (`--json` output and 1.2.0 behaviour unchanged). Search uses FTS5 if `node:sqlite`
  has it (checked in the slice 1 spike), else `LIKE`.
- **Reuse in orchestration.** Harness statistics (first-pass review rate per harness and kind
  of item, review rounds, recurring failure nodes) are computed from `verdicts` and `agents`
  only, never from free text (`mg lesson stats`). Only **promoted, human-approved** rules change
  what the orchestrator does; open lessons are context for planners, nothing more.
- **Promote to rules (humans curate).** `mg lesson promote <id>` proposes a rule for a lesson
  seen at least 3 times. It is shown at a promotion gate that is **UI-only** (like
  `irreversible`; chat approval cannot pass it), because it writes `AGENTS.md` rules for all
  future agents. Nothing is promoted automatically.
- **Durability.** Lessons exist only in the ledger; `mg ledger rebuild` cannot restore them.
  `mg lesson export` writes them to a file the user chooses as backup. They stay local.
- Tables `lessons` (id, hash, category, text, evidence, seen_count, first_seen, last_seen,
  status `open|promoted|dismissed`, rule_ref), `lesson_seen` (lesson, agent, run, at),
  `lesson_searches` (run, agent, query, at).

### 10. End-to-end example: `bike-shop-live`

The existing `bike-shop` example stays unchanged (README demo, `docs/images` and
`examples.test.ts` depend on it). A new example starts from the finished static shop as its
first commit; the swarm turns it into a live shop. All data is fake.

- **Product:** tables `bikes` (seeded from `site/data/bikes.json`), `service_slots`,
  `bookings`; migrations `db/migrations/0001…0003.sql` + `db/seed.sql` + a small
  `scripts/migrate.mjs` with `schema_migrations`; API on `node:http` (`GET /api/bikes`,
  `GET /api/bikes/:id`, `GET /api/slots`, `POST /api/bookings`); pages catalog (now from the
  API), bike detail, book-a-service. Handlers take a `db.query` interface, so worker tests use
  a stub and need no database or network.
- **Run graph `shop-live`:** `plan` (master, lesson search) → `approve-plan` (chat gate) →
  `schema` (swarm, 3 items, migration files only) → `apply-migrations` (**irreversible,
  UI-only**) → `migrate` (server-executed) → `build` (swarm, 6 items; two child orchestrators:
  backend `api-*` with Codex implementing and Claude reviewing, frontend `page-*` the other
  way round) → `join` → `verify` (integration test against the database) → `approve-merge`
  (UI gate at the exact SHA) → `merge` → `promote-lesson` (UI-only).
- **Database (D10):** PGlite (Postgres in WASM, in-process) by default: no Docker in CI or on
  workshop laptops; a real **local** Postgres through `DATABASE_URL` as an option (a development database on
  the user's machine; never a shared or production database). The dependency lives in
  the example's own `package.json` and as a devDependency of the tool for the acceptance test;
  the tool gains no runtime dependency. Supabase-like parts: migrations + seed layout and one
  row-level-security policy if PGlite supports it (spike). Out: auth, PostgREST, storage,
  realtime.
- **Offline mode (CI):** the `fake` harness gains `FAKE_COPY <fixture> <dest>` (multi-line
  files from the example's fixtures), round-aware briefs, and `FAKE_LESSON`. Scripted:
  `api-bookings` round 1 accepts a booking for a taken slot → reviewer `NO_GO` → round 2 fixes
  it with a test → `GO`; one lesson ("validate input at the API boundary, failing test first")
  arrives three times and reaches `seen_count` 3.
- **Real mode (demo, workshop):** same graph with prose briefs; master in Claude Code via the
  plugin; budget 3 parallel, 30 min per worker, 60 min per run.
- **Acceptance test asserts:** ledger tree (master, orchestrator, two children, ≥10 workers
  with correct parents; verified only after GO; NO_GO then GO on `api-bookings`); child graphs
  linked and from the template; chat decision with nonce on `approve-plan`, chat refused on
  `apply-migrations` and `promote-lesson`, no agent decides a gate; no tables before the UI
  decision, exactly three migrations after; merge parent equals the approved SHA and a later
  commit makes `mg merge` refuse; after merge `GET /api/bikes` returns the seed count and a
  taken-slot booking returns 409; lesson search recorded before `plan`, `seen_count` 3,
  `AGENTS.md` rule only after the UI gate; a second test with a tiny token budget turns autonomy
  off with no new launches.
- **Grows with the slices:** scaffold early (slice 4b), then slices 10/11, 14, 15, 16 and
  21–22b each add their assertions to the same test; slice 23 only wires `mg example
autonomous`, the real-mode guide and the workshop text.

## Superseded invariants

| Old rule (plans/autonomous-swarm/PLAN.md, SPEC.md) | New wording                                                                                                                                                                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No new runtime dependency and no database          | No new runtime npm dependency of the tool (the example may depend on PGlite, the tool only as a devDependency); a local SQLite ledger via built-in `node:sqlite` (SPEC.md:285 "deferred until cross-run history" now applies). |
| No CLI path decides a gate                         | Only the UI, or the master capability with a server nonce on a `chat` gate; never an irreversible gate.                                                                                                                        |
| Only the UI turns autonomy on                      | The UI, or the master capability with a server nonce. Others can only turn it off.                                                                                                                                             |
| Nothing is launched outside the launcher           | Unchanged; orchestrators and children are launched by the launcher too.                                                                                                                                                        |
| No graph-structure change while autonomy is on     | Unchanged for the run graph; child sub-graphs come only from the fixed template.                                                                                                                                               |
| No push or PR (Decision 7)                         | `mg pr open` and `mg pr merge` behind exact-SHA gates; no deploys.                                                                                                                                                             |
| Only sandboxed adapters work autonomously          | Workers and orchestrators sandboxed; reviewers may be read-only-enforced (Antigravity).                                                                                                                                        |

`SPEC.md` and the README security section are updated in the slice that changes each rule.

## Slices

Target: one purpose per PR, about 5 changed files without tests and generated manifests.

### Phase A: foundation

1/26 **Ledger core + Node 22.** Spike (node-pty, vitest, types), `src/core/ledger.ts`, schema v1,
WAL/busy/immediate writer, engines, CI, README. No callers yet.
2/26 **Ledger mirror.** Server mirrors worker rows into `agents`; `mg ledger rebuild`. Depends 1.
3/26 **Views on the ledger.** `mg work list` and the run API read the ledger. Depends 2.
4/26 **`mg product init` + `product-init` skill.** Create, `--add-repo`, `sync-skills`.
Independent.
4b/26 **Example scaffold `bike-shop-live`.** Example repo from the static shop, fixtures per
item, `FAKE_COPY` and round-aware briefs in the fake harness, `migrate.mjs`, PGlite spike
(incl. row-level security); acceptance test at today's level (swarm fan-out, human gate).
Independent.
5/26 **`mg serve` / `mg open`** and `dist` packaging of server and web. Independent.
6/26 **Plugin manifests.** Source, sync script, three manifests, CI drift check, install docs.
Depends 4, 5.
7/26 **Release package and `mg install` (D5).** Spike on clean macOS and Linux, Node 22, cold
and warm npm cache; `files`/`bin` incl. `scripts/prepare-pty.mjs`; `node-pty` optional and
lazy; web deps to devDependencies; package attached to each GitHub release; `mg install`
shim. Depends 5, 6.

### Phase B: hierarchy

8/26 **Spike and capability store.** Sandboxed localhost access and disallowed-tools flag per
harness (`canOrchestrate`), capability table, token issue/verify/revoke. Depends 1, 5.
9/26 **Agent API and CLI client.** `/api/agent/*` with capability-only auth, CLI API-only mode
when a capability is present. Depends 8.
9b/26 **`mg master attach`.** UI pairing, token outside the product, read-deny rule and escape
test per adapter (`canProtectSecrets`), one master per run. Depends 9.
10/26 **`mg agent spawn` and orchestrator turns.** Queue row, depth limit, master refusals,
budget carve, turn model with supervisor relaunch, `fake` harness orchestrator for tests.
Depends 9.
11/26 **Child orchestrators (core + CLI).** Template sub-graph, inherited autonomy, roll-up,
trigger rule. Depends 10.
12/26 **UI: linked child graphs and agent tree.** Depends 3, 11.
13/26 **`mg run watch` and heartbeats (CLI).** Long-poll, nonce delivery to the attached
master, stale detection. Depends 3, 9b, 10.

### Phase C: autonomy end to end

14/26 **Per-item review and verdicts** (old slice 6). Depends 2.
15/26 **Join and local merge, executed by the server** (old slice 7), conflicts as worker
items. Depends 14, 9.
16/26 **Chat approval and irreversible gates.** `nonces` table, `mg gate approve`, tamper check
against the nonce record, UI quote and overrule. Depends 9b, 13.
17/26 **Autonomy on from the master (D3).** Depends 16.
18/26 **Remote PR steps (D4), executed by the server.** Depends 15, 16.
19/26 **Harness wrappers and roles.** `bin/agents/opencode`, Antigravity reviewer-only, Claude
`PreToolUse` hook for the interactive master. Depends 8.
20/26 **Skills.** `graph-master`, `graph-orchestrate`, `graph-autonomous`. Depends 10–19.
21/26 **Lessons: capture, dedup, search.** Tables, result.json and `LESSON:` ingestion,
`mg lesson add|search`, Jaccard dedup, secret filter, search recording. Depends 9, 14.
22/26 **Lessons: stats and use in skills.** `mg lesson stats` from verdicts/agents, graph
`lessonsSearch` reference and stderr warning, planner skills look up first. Depends 21, 20.
22b/26 **Lessons: promotion.** `mg lesson promote`, UI-only promotion gate writing `AGENTS.md`
rules, `mg lesson export`. Depends 22, 16.
23/26 **Example wiring and docs.** `mg example autonomous` for `bike-shop-live`, real-mode
guide, workshop text, website guide, SPEC.md. Depends 20, 22b.

Parallel lanes: {1→2→3}, {4}, {4b}, {5→6→7}, {8→9→9b, 10→11→12, 13}, {14→15}, {16→17}, {19};
{21→22→22b}; 18, 20 and 23 last.

## Invariants (hold across all slices)

- Every agent that plans writes a graph; no step runs that is not a node in a graph.
- Every plan's lesson lookup is recorded (warned if missing); lessons become rules only through a UI-only human gate; free-text lessons never steer orchestration.
- Roles come from server-issued capabilities, never from environment variables alone.
- Workers, orchestrators and children never decide a gate.
- Irreversible gates are decided in the UI only.
- Graph files stay the source of truth for structure, gate decisions and events; the ledger
  for runs, agents, verdicts, capabilities, nonces, lessons and lesson searches. Both stay local; nothing is sent anywhere.
- No force push, no direct push to a default branch, no deploy command in the tool.
- The offline `fake` harness can run every feature in tests and the example.
- A graph without the new fields behaves exactly as in 1.2.0.
- No AURA code, names, graphs or data.

## Decisions for John

| #   | Decision                                | Recommendation                                                                                                                                                                                                                                                                                                  |
| --- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | SQLite engine                           | Node 22.13+ with built-in `node:sqlite` (Node 20 is end of life): no new dependency. Alternative: `better-sqlite3`.                                                                                                                                                                                             |
| D2  | Chat approval of gates by the master    | Yes, with a server nonce per gate, opt-in per gate, quote stored as an audit note, UI overrule, never for irreversible gates, only in chat-eligible runs (every non-master agent sandboxed or a read-only-enforced reviewer, and passed `canProtectSecrets`). Alternative: UI only, the master relays the link. |
| D3  | Who turns autonomy on                   | The UI, or the master with the same nonce mechanism, in chat-eligible runs only.                                                                                                                                                                                                                                |
| D4  | Remote PR steps                         | In scope, behind exact-SHA gates, through `gh`. Deploys stay out.                                                                                                                                                                                                                                               |
| D5  | Distribution of the `mg` CLI and server | A prebuilt package attached to each GitHub release; `npx -y <release URL> mg install` once, pinned to the plugin version, writes a stable `mg`: no npm account or token, no global install. npm publishing stays optional for later.                                                                            |
| D6  | Drop the triage template                | Yes.                                                                                                                                                                                                                                                                                                            |
| D7  | Implementers and reviewers              | Claude Opus subagents and Codex in parallel lanes; every PR reviewed by the other model; GO on the final commit.                                                                                                                                                                                                |
| D9  | Grok and further clients                | Generic adapter (`harnesses.json`) now; built-in adapter only after a spike shows a headless mode.                                                                                                                                                                                                              |
| D10 | Database of the E2E example             | PGlite in-process by default (no Docker), a real local Postgres (development database on the user's machine) via `DATABASE_URL` optional.                                                                                                                                                                       |
| D8  | Child orchestrators                     | Only from a fixed template over items of an approved node, inherited autonomy, carved budget. Alternative: a human gate per child graph.                                                                                                                                                                        |

## Spike outcomes

| Spike                                         | If it fails                                                                                                                                                            |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slice 1: Node 22, `node-pty`, vitest, FTS5    | Stay on Node 20 with `better-sqlite3` (D1 alternative); `LIKE` search.                                                                                                 |
| Slice 7: release package on clean macOS/Linux | Install by clone + `npm ci` + `npm link`, documented in the plugin's install step.                                                                                     |
| Slice 8: `canOrchestrate`                     | Harness by harness; if none passes, the orchestrator runs in an app terminal session, unsandboxed, with chat approval off. That needs John's decision before slice 10. |
| Slice 9b: `canProtectSecrets`                 | Chat approval and autonomy-on from chat (D2, D3) fall back to UI only; the master relays the link.                                                                     |

## Risks

- `node:sqlite` is marked experimental in Node 22 and prints a warning. Mitigation: wrap it in
  `ledger.ts`, tests on 22 and 24.
- A harness sandbox may not reach `127.0.0.1`: that harness cannot orchestrate (spike in 8).
- Chat approval weakens "only a human in the UI decides". Mitigation: nonce, opt-in, audit
  note, overrule, irreversible excluded, chat-eligible runs only (§2).
- Native subagents bypass the ledger on harnesses without a blocking hook: documented limit.
- Plugin formats of Codex and OpenCode change fast: generated from one source, drift check.

## Out of scope

- Inbox or control-tower watching, triage template.
- Deploys, applying migrations to any database outside the product's own local development
  database (the example's `migrate` step runs only after its UI-only irreversible gate, against
  local PGlite or a local `DATABASE_URL`), cloud or container workers.
- Remote or multi-user server; authentication beyond the local token and capabilities.
