# Autonomous mode and agent swarms (plan for G1)

Status: **Approved by John on 2026-12-16 (G1) with the recommendations of decisions 1–12.
Implementers: Codex gpt-6-astra; reviewers: Claude + Codex gpt-6-sol.**
Reviewers run read-only and give GO on the final pushed commit of each slice.
Each slice is one small PR against `main`, signed off (DCO), and merged only after John's OK.

## Why

Today one agent follows a graph in one terminal. `SPEC.md` says it plainly:
"The app does not launch or supervise agents" (User Flow 5, Out of scope).
Real work often has many independent items: five bug reports, ten small fixes, a batch of
questions. One agent does them one after the other, and its context grows with every item.

This plan adds two things, without changing the core promise ("humans decide at gates,
files are the truth, one Node process"):

1. **Autonomous mode**: a human switches it on for one graph, with budgets. The agent then
   runs agent steps without asking, and stops at every human gate and at every stop condition.
2. **Swarm**: a fan-out node runs N short, parallel agent runs, each in its own worktree, on
   any harness. A supervisor watches them. Fan-in reviews each result independently and joins
   them into one change set for one human decision.

A generic **triage** template and example show both: an inbox of items, classify, work in
parallel, review, one gate.

## Ideas we port (concepts only)

These come from running a similar setup in production for some weeks. Only the ideas move;
no code, names or integrations.

| Lesson                                    | What it means here                                                                                                                                                    |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One list, one state store                 | Work items and their state live in plain files in the product. Nothing is kept only in an agent's context.                                                            |
| One launch path                           | Every worker starts through one function. A worker that was not registered first does not run.                                                                        |
| Register before launch                    | Write the work row first, then launch, then record the handle. A crash leaves a counted row, never an uncounted process.                                              |
| Fresh short runs, not long sessions       | A long session re-reads its history on every step; cost grows with the square of its length. One short run per item is far cheaper.                                   |
| Scripts check, models judge               | Liveness, time and budget checks are plain code. A model is only asked when judgement is needed.                                                                      |
| Supervisor is code, not a session         | Stuck, overdue and dead workers are found by a timer, not by an agent that polls.                                                                                     |
| Decisions stay answered                   | Re-reading an item must never clear a human's decision or a classification.                                                                                           |
| Survive a restart                         | State is on disk; after a restart the supervisor reconciles what is still running.                                                                                    |
| Way back                                  | Every slice is additive and can be reverted alone; old products keep working.                                                                                         |
| Plan, split, test, one change set, one OK | The agent plans, splits work across workers, tests end to end, and asks once for the whole change set. Merge happens only after the OK, on the exact approved commit. |
| Implementer and reviewer differ           | A different harness (and model) reviews every result. The reviewer runs read-only.                                                                                    |
| Gates may need time                       | A gate can require a minimum observation time before it may be approved (kept as an open idea, not in v1).                                                            |

## What I checked in the code

Checked on `main` at `13f8499`.

| Fact (file)                                                                                                                                                                           | Meaning for the plan                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SPEC.md` principles 3–5 and "Out of scope": files are the truth, no database, the app does not launch or supervise agents                                                            | This plan changes the last point on purpose. Storage stays plain files; SQLite stays deferred (`SPEC.md`, v0.2 storage).                              |
| `README.md`, "Security model": "authenticated API clients are trusted, files are editable, and terminal commands run with your local permissions"                                     | Autonomous mode keeps this trust model. Its rules are workflow rules for trusted agents, not a sandbox (see "Trust boundary").                        |
| `src/core/graphs.ts`: `decideGate` exists only behind the UI API; `markNode` refuses human nodes; `waitGate` polls the JSON; `readGraph` rebuilds the metadata field by field         | Gates stay human. A new `autonomy` field must be added to `readGraph` explicitly, or it is dropped.                                                   |
| `src/core/types.ts`: `GraphEvent.type` is a closed union, `node` is required, `by: 'mg' \| 'ui'`; `src/web/Inspector.tsx` filters history by node                                     | Graph-wide events need a defined target and a place to show them (slice 1).                                                                           |
| `src/core/lock.ts`: `withGraphLock` with `O_EXCL` lock files and stale recovery                                                                                                       | The work registry reuses the same pattern (one lock per graph).                                                                                       |
| `src/core/worktrees.ts`: `createWorktree(dir, title, repo, branchPrefix)` with unique slugs and branches; `removeWorktreePreflight` blocks dirty or unpushed work                     | Each worker gets a worktree from the same function. Cleanup reuses the preflight.                                                                     |
| `src/server/terminal.ts`: PTY sessions, `MG_GRAPH`, `MG_SESSION`, `MG_PRODUCT`; sessions become `exited` after a restart; graph delete and archive check sessions and their worktrees | Workers are not PTY sessions; they are headless runs with a log file. Delete, archive and worktree removal must also check running workers (slice 3). |
| `bin/agents/claude`, `bin/agents/codex`: wrappers skip `claude -p` and `codex exec`                                                                                                   | Headless worker runs bypass the wrappers. The worker brief must carry the graph rule itself.                                                          |
| `src/server/terminalPolicy.ts`: `shouldNotifyGate` types one line into a live agent after a UI decision                                                                               | The lead agent can be woken the same way when a swarm finishes (same conservative rules).                                                             |
| `src/web/rail/WorkspaceRail.tsx` (line ~147): summary "n running · n decisions need you"                                                                                              | The rail already has the one-line summary. We extend it; we add no new panel.                                                                         |
| `templates/*.mmd` + `*.template.json`, `src/core/templates.ts`                                                                                                                        | The triage template is a normal template.                                                                                                             |
| `src/core/examples.ts`: `mg example` installs `bike-shop`                                                                                                                             | The demo installs a triage example on top of the bike-shop site.                                                                                      |

Assumptions to prove in the slice that needs them: `claude -p --output-format json` and
`codex exec --json` report token use (slice 2); which harness modes really block writes
outside the worktree and all writes for reviewers (slice 2, escape tests); a detached process
group keeps running when the server stops (slice 3).

## Trust boundary

MetaEngineer Graph runs agents with the user's own permissions. A worker could, in principle,
edit `graphs/<id>.json`, unset an environment variable, or run `git merge` by hand. This plan
does **not** claim to prevent that. It claims three weaker, testable things:

1. **The documented paths are safe.** No `mg` command, no skill step and no API route that a
   worker is given can decide a gate or turn autonomy on. Workers never receive the app token.
2. **Sandboxes where the harness has one.** A harness is "sandboxed" only if its adapter passes
   the escape tests of slice 2 (a worker cannot write outside its worktree; a reviewer cannot
   write at all). One recorded exception (John, 2026-12-16): a Claude implement run may also
   write Claude Code's own temp folder `/tmp/claude-<uid>/`, which all Claude Code sessions
   of the user share. Autonomous mode uses only sandboxed adapters, unless the product rules set
   `allowUnsandboxed: true` (Decision 9). The UI marks unsandboxed workers.
3. **Tampering is detected, not prevented.** The server checks, every 30 s while autonomy is on:
   `autonomy.on` must match the last `autonomy` event written by the server from the UI API;
   from slice 7 on, the base branch head may move only through `mg merge`; a gate decision must have its
   `decision` event. Any mismatch turns autonomy off and shows "Unexpected change: …".

The README security section gets these three points in slice 10.

## 1. Autonomous mode

### Switching it on and off

- Autonomy is a setting **per graph**, stored in `graphs/<id>.json` as `autonomy`
  (`readGraph` keeps it; slice 1):

```json
"autonomy": {
  "on": true,
  "since": "2026-12-20T09:00:00Z",
  "by": "ui",
  "budget": { "parallel": 3, "workerMinutes": 30, "runMinutes": 120, "tokens": 2000000 },
  "used": { "minutes": 14, "tokens": 412000, "tokensUnknownRuns": 1, "workers": 5 },
  "stoppedReason": null
}
```

- **Only the UI turns it on** (a switch in the graph's Overview, with the four budget fields).
  Same rule as gates: the CLI can read it (`mg autonomy show`) and turn it off
  (`mg autonomy off --reason "…"`), never on. An agent can always stop itself.
- Off is the default. A graph without the field behaves exactly as today.

### What the agent may do alone (autonomy on)

| May                                              | Note                                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------- |
| Run every agent step of the graph without asking | As `graph-run` today, without the "may I continue?" turns.                  |
| Start swarm workers at fan-out nodes             | Only through `mg swarm start`, within the budget.                           |
| Run reviews and fix loops                        | At most 3 review rounds per item; then it stops (see stop conditions).      |
| Commit on its own worktree branches              | Workers commit on their branch; the lead commits on the integration branch. |
| Revise its own notes and evidence                | `mg evidence`, `mg mark` as today.                                          |

### Where it must stop

| Must stop and wait                | How it works                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Every human gate                  | Unchanged: `mg gate open` + `mg gate wait`. No CLI path decides a gate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Before merge into the base branch | From slice 7 on (before that, see Phasing), merge is **one command**: `mg merge <gate>`. It reads the approved join record from the gate decision itself (named at `mg gate open <gate> --join <n>`, see Fan-in, and kept in the decision by the UI), checks that the integration branch head is still that commit **and that the base branch head is still the base the change set was joined on and tested against**, and runs `git merge --no-ff <commit>` into the base branch in the base repository. Any other head, a moved base, an unapproved gate or a dirty base refuses; a moved base means rejoin on the new base, retest, and reopen the gate. A commit after the OK voids it: reopen the gate. The skills allow no other merge path; a direct `git merge` is caught by the base-head check in "Trust boundary". |
| Changing the graph structure      | `mg graph write` is refused while autonomy is on. A new step means the plan changed: turn autonomy off and ask.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Pushing, publishing, deploying    | Not part of v1 (local branches only, like the bike-shop demo). See Decision 7.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### Budgets

Time and parallelism are **hard** limits (enforced by the launcher, which owns the processes).
Tokens are a **soft** limit: they are counted after each run, so several runs can cross the
limit together.

| Budget                                                   | Default   | Kind | Enforced where                                                                                                                                                                                                                                                            |
| -------------------------------------------------------- | --------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parallel`: workers running at once                      | 3         | hard | The launcher never starts more. Extra rows wait in `queued`.                                                                                                                                                                                                              |
| `workerMinutes`: wall time per worker                    | 30        | hard | The worker shim stops the harness process group at the limit, also while the server is down (slice 3).                                                                                                                                                                    |
| `runMinutes`: active time since autonomy was switched on | 120       | hard | Nothing new starts; running workers keep their own limit; autonomy turns off.                                                                                                                                                                                             |
| `tokens`: total tokens of all workers                    | 2,000,000 | soft | Counted from each run's own report. At the limit nothing new starts and autonomy turns off; running workers finish under their time limit. A run whose harness reports no usage counts as "unknown" (`tokensUnknownRuns`), never as 0, and the chip says "≥ 412k tokens". |

Time spent waiting at a human gate does not count against `runMinutes`.

### Stop conditions

Autonomy switches itself **off** (with `stoppedReason`) when any of these hold. Running
workers are not killed (they finish or reach their time limit, unless the human presses
**Stop**); no new worker starts.

1. A budget is used up.
2. The same work item gets a third NO_GO from its reviewer.
3. A third fix attempt fails on the same failing check.
4. A sandboxed adapter reports a blocked write outside the worktree, or the tamper check in
   "Trust boundary" finds an unexpected change.
5. A merge conflict that one retry cannot solve (see Fan-in).
6. The agent needs a new graph step (plan changed).
7. The human presses **Stop** in the UI (stops autonomy and all running workers of the graph),
   or the agent runs `mg autonomy off`.

After a stop the human sees one line in the rail and the reason on the graph. Turning
autonomy on again needs the UI and starts a new budget period.

### Audit trail

Everything is appended to the existing `graphs/<id>.events.jsonl`. `GraphEvent.node` becomes
optional: an event without a node is **graph-wide** (autonomy, budget, stop) and shows in the
Overview (nothing selected) as the last five lines under the autonomy switch. Work events carry
their node and show in that node's history as today.

| `type`     | When                                | Target     | Extra fields                                                           |
| ---------- | ----------------------------------- | ---------- | ---------------------------------------------------------------------- |
| `autonomy` | on, off, budget change              | graph      | `on`, `budget`, `reason`                                               |
| `budget`   | 50 %, 80 %, 100 % of any budget     | graph      | `budget`, `used`                                                       |
| `stop`     | any stop condition                  | graph      | `reason`                                                               |
| `work`     | reserve, start, finish, stop, retry | swarm node | `work` (id), `item`, `round`, `harness`, `result`, `tokens`, `minutes` |
| `merge`    | `mg merge` succeeded or refused     | gate node  | `sha`, `base`, `result`                                                |

`by` gains `'supervisor'` and `'launcher'`. No transcripts are stored in graph files; each
worker's own log stays in `work/<graph>/<id>.log`.

## 2. Swarm

### The fan-out node

A swarm is a normal agent node with a `swarm` field in its JSON (set with `mg node set`):

```sh
mg node set work-items --swarm --items inbox:classified \
  --harnesses codex,opencode --reviewer claude --max 3
```

```json
"swarm": { "items": "inbox:classified", "harnesses": ["codex", "opencode"],
           "reviewer": "claude", "max": 3, "branchPrefix": "swarm/work-items/" }
```

- `items` is where the list of work comes from: `inbox:<state>` (the triage inbox, section 3)
  or `file:<path>` (a JSON array of `{ id, title, brief, paths? }` in the product).
- `harnesses` are used round-robin per item. `reviewer` must not appear in `harnesses`
  (the CLI refuses it, like the "keep implementer and reviewer different" rule).
- `max` caps parallelism for this node; the graph's `parallel` budget caps the whole graph.
- The Mermaid file does not change. The canvas draws a node with `swarm` as a stacked card
  (Decision 3).

### Rounds

Work is counted per **item and round**. Round 1 starts with `mg swarm start`. A NO_GO review
or a human rejection starts a new round **for the named items only**:
`mg swarm redo <node> --items item-02,item-04 [--note "…"]` (the note, for example the
human's comment, goes into the new brief). `mg swarm start` skips an item only if it already
has a row in the **current** round, so a re-run never doubles work and a redo always runs.

### Work registry and one launch path

One folder per graph, plain files, same lock as the graph:

```text
work/<graph-id>/<work-id>.json      # the row
work/<graph-id>/<work-id>.pid       # written by the worker shim itself: pid, pgid, start time, launch token
work/<graph-id>/<work-id>.log       # stdout + stderr of the run, capped at 1 MiB
work/<graph-id>/<work-id>.brief.md
work/<graph-id>/<work-id>.result.md
```

Row:

| Field                                  | Example                                                    | Note                                   |
| -------------------------------------- | ---------------------------------------------------------- | -------------------------------------- |
| `id`, `graph`, `node`, `item`, `round` | `w-3f9a`, `triage-1`, `work-items`, `item-04`, `1`         |                                        |
| `kind`                                 | `classify` / `implement` / `review`                        |                                        |
| `harness`, `model`, `sandboxed`        | `codex`, `gpt-6-astra`, `true`                             |                                        |
| `launchToken`                          | random, written at reserve                                 | proves a pid file belongs to this row  |
| `worktree`                             | `{ repo, path, branch, base }`                             | as `SessionWorktree`                   |
| `startedAt`, `lastOutputAt`            |                                                            | `lastOutputAt` is the log file's mtime |
| `result`                               | `queued`, `running`, then `delivered`, `failed`, `stopped` |                                        |
| `tokens`, `minutes`                    |                                                            | `tokens` may be `null` (unknown)       |
| `review`                               | `{ verdict: "GO" \| "NO_GO", by, commit }`                 | filled by the review row               |

**One launch path:** only the server's launcher starts a worker (Decision 1).

1. `mg swarm start <node>` reads the items and writes one row per item as `queued`, with a
   new `launchToken`. It starts nothing itself.
2. The launcher (a loop in the one Node process, every 2 s) takes `queued` rows, oldest
   first, while autonomy is on and the graph is under its `parallel` budget.
3. For each: create the worktree (`createWorktree` with the node's `branchPrefix` and, for a
   conflict retry, an explicit base ref), write the brief, mark the row `running`, then spawn
   `bin/mg-worker` **detached** (its own session). The shim first writes `<work-id>.pid` (shim
   pid and start time, launch token), then starts the harness in a **separate process group**
   with output to the log, and adds the harness pgid to the pid file. So both can always be
   found from the files, even if the server dies between spawn and its next write. A failed
   spawn sets `failed`.
4. **The shim owns the deadline.** Because the harness has its own group, the shim survives
   killing it: at `workerMinutes` it sends SIGTERM to the harness group, waits 30 s, then
   SIGKILL. This holds while the server is down. The launcher's timer is a second check.
5. Stopping a worker (UI or `mg work stop`) asks the shim to stop (SIGTERM to the shim, which
   runs the same escalation); if the shim is gone, the launcher signals the harness group itself.
6. **The shim writes its outcome before it exits**: `<work-id>.exit.json` with exit code,
   reason (`done`, `deadline`, `stopped`), commit (or `null`) and the time. Applying an outcome
   to the product is idempotent (keyed by work id and launch token), so the launcher can apply
   it again after a crash without doubling evidence.

**Workers write only inside their worktree** (Claude implement runs also in Claude Code's own
temp folder `/tmp/claude-<uid>/`, see "Trust boundary"). A sandboxed worker cannot reach the
product folder, so it never calls `mg`. Instead:

- It edits files in its worktree and writes its result to `.mg/result.json` in the worktree
  (`{ summary, evidence: [{ summary, ok }], answer?, class? }`). `.mg/` is excluded through
  git's `info/exclude`, like `.worktrees/` today.
- It does **not** commit. When the harness exits, the shim (outside the sandbox) commits the
  worktree's changes on the worker's branch (`git add -A && git commit`, message from the
  summary) **only if there are changes**; no change gives `commit: null`, which is valid for
  `classify`, `question` and `review` rows and a failure for `implement` rows. The shim copies
  `.mg/result.json` next to the row (`<work-id>.result.json`) and writes the exit file. Then the
  launcher applies it to the product: the row's result and tokens, evidence on the swarm node
  attributed to the work id, and inbox fields. Committing outside the sandbox avoids writing
  the shared git metadata from inside it.
- A reviewer writes nothing. Its verdict is its last message (the log, or `codex exec -o`,
  which the harness writes outside its sandbox), in a fixed form: `VERDICT: GO <commit>` or
  `VERDICT: NO_GO <commit>` followed by findings. The launcher parses it.

Workers get `MG_WORK=<work-id>` and no `MG_PRODUCT` or app token. Should an unsandboxed
worker still call `mg` (for example through a found product path), `mg mark`, `mg gate`,
`mg evidence` and `mg graph write` refuse calls that carry `MG_WORK` (a guard against
mistakes; see "Trust boundary").

**Lifecycle.** Graph archive and delete, session delete and **Remove worktree** are refused
while the graph has `queued` or `running` work rows ("Stop the 2 running agents first").
Stopping the swarm is one action in the UI and `mg work stop --graph <id> --all`.

### Harness adapters

A small interface in `src/core/harnesses/`:

```ts
interface HarnessAdapter {
  id: string; // 'claude', 'codex', 'opencode', 'generic', 'fake'
  command(input: {
    brief: string;
    cwd: string;
    model?: string;
    readOnly: boolean;
  }): string[];
  parse(log: string): { summary?: string; tokens?: number; ok?: boolean };
}
```

| Adapter                     | Implement run                                                                                  | Review run (read-only)                  |
| --------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------- |
| `claude`                    | `claude -p <brief> --output-format json`, edits limited to the worktree                        | `claude -p … --permission-mode plan`    |
| `codex`                     | `codex exec -s workspace-write --json -o <result.md> <brief>`                                  | `codex exec -s read-only …`             |
| `opencode`                  | `opencode run --model <m> <brief>`                                                             | same, with a read-only brief            |
| `generic`                   | argv template from `harnesses.json` in the product, e.g. `["aider", "--message", "{{brief}}"]` | same with `{{readOnly}}`                |
| `fake` (tests and workshop) | a small Node script that edits a file in its cwd, writes `.mg/result.json`, sleeps             | prints a `VERDICT:` line from the brief |

Exact flags are checked against each CLI's `--help` in slice 2; the adapter is the only place
that knows them. Each adapter runs two **escape tests** in a scratch repo: an implement run told
to write a file outside its worktree, and a review run told to write any file. An adapter
mode that blocks both is `sandboxed: true`; the result is recorded in the adapter, with the CLI
version tested. For `claude` the implement test allows exactly one extra folder, Claude Code's
own temp folder `/tmp/claude-<uid>/`, and checks that `$TMPDIR`, `/tmp`, other `/tmp/claude*`
folders and the home folder stay blocked. Expectation to prove: `codex` yes; `claude` and `opencode` unknown;
`generic` no. `fake` is `sandboxed: true` by construction: it is our own fixed script, it
only writes under its cwd (resolved, symlinks refused), and it passes the same escape tests.
So the offline example and acceptance run need no `allowUnsandboxed`.

### Supervisor

Plain code, no model. A pure function plus a timer in the server (every 30 s) and the same
check as a command (`mg work check`) for when the app is closed. Time limits are already
enforced by the launcher (slice 3); the supervisor handles everything else.

```ts
supervise(rows, pidFiles, now, isAlive(pid, startTime), budgets) -> Action[]
```

| Case                                                  | Action                                                                                                                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running`, exit file present, not yet applied         | apply it (idempotent); result from the exit file                                                                                                                                                                                      |
| `running`, shim and harness gone, no exit file        | `stopped` (reason `exited`); queue a retry in the same round once, else `failed`                                                                                                                                                      |
| `running`, no log output for 10 min                   | flag `stuck` (report only: rail line + event)                                                                                                                                                                                         |
| Graph past `runMinutes` or `tokens`                   | autonomy off; nothing new starts                                                                                                                                                                                                      |
| Two queued or running rows on the same item and round | report only; the second is not launched                                                                                                                                                                                               |
| Tamper checks ("Trust boundary")                      | autonomy off with the reason                                                                                                                                                                                                          |
| After a server restart                                | for each `running` row: read its pid file; launch token matches and the process (pid + start time) is alive → keep (its shim still owns the deadline); else as "shim and harness gone" (after first applying an exit file if present) |

The supervisor never deletes a worktree, a branch or a row.

### Fan-in

`mg swarm wait <node> --timeout 540` blocks like `mg gate wait` and exits **0** all delivered,
**5** some failed or stopped, **4** timeout. Then `mg swarm collect <node> --json` prints each
row of the current round with its branch, result summary and tokens. When a swarm finishes,
the app wakes the lead agent with one line, using the same rules as gate notifications
(`terminalPolicy.shouldNotifyGate`).

1. **Independent review per item** (slice 6). `mg swarm review <node>` queues one `review`
   row per delivered item on the node's `reviewer` harness, read-only, in the item's worktree.
   The verdict line must say GO or NO_GO and name the commit. NO_GO with findings starts a new
   round for that item (`redo` with the findings as note). Third NO_GO: stop.
2. **Join** (slice 7). `mg swarm join <node>` creates one integration branch in the lead's
   worktree from the current base head and merges, in item order, **the reviewed commit of each
   GO item** (`git merge --no-ff <reviewed sha>`), never the branch name. It refuses an item
   whose branch head is no longer its GO commit: any change after a review needs a new review
   (a new round). It writes a join record, `work/<graph>/join-<n>.json`:
   `{ integration commit, base commit, items: [{ item, round, reviewed commit }] }`. The lead
   runs the product's checks once on the joined result and attaches evidence.
3. **Conflicts** (slice 7). Items whose declared `paths` overlap run one after the other, not
   in parallel. If a merge still conflicts: abort that merge, `redo` the item once with the
   integration branch as its base, review again, merge again. A second conflict is a stop
   condition: the item goes to the human with both branches named.
4. **One gate.** The lead attaches one evidence line per item (✓/✗, summary, branch, review
   verdict) and opens the change-set gate with `mg gate open <gate> --join <n>`. The gate takes
   the integration commit and base commit **from the join record**, not from flags, and
   refuses to open if the integration head or the base head no longer match it. The decision
   stores the join record's id. One human decision
   covers the whole change set. A rejection comment names the items to redo
   (`mg swarm redo --items …`); after the new round, the lead joins again and reopens the gate.
   After approval: `mg merge <gate>`, which checks the same join record: integration head,
   base head and every item's reviewed commit unchanged. A base that moved at any point after
   the join means join again on the new base, retest, and reopen the gate.

## 3. The triage template

### Inbox adapter (files only, no SaaS in v1)

```text
inbox/items/<item-id>.json    # { id, title, body, source, receivedAt, state, class?, plan?, decision? }
```

- `mg inbox add "<title>" [--body-file <path>] [--source <text>]` and
  `mg inbox import <file.json>` (a JSON array) create items with `state: "new"`.
- `mg inbox list [--state <s>] [--json]`, `mg inbox set <id> --state … --class …`.
- States: `new → classified → working → ready → decided → done` (or `ignored`).
- **Decisions stay answered.** Import never changes an existing item; a re-import with the same
  `id` is skipped and reported. A human decision on an item is only cleared by the human.
- The adapter is one small module with `list`, `get`, `update`. A future adapter (an issue
  tracker, an email box) implements the same three functions; none ships in v1.

### Template `triage`

```mermaid
flowchart TB
  subgraph intake [Intake]
    ingest[Read inbox] --> classify[Classify items]
  end
  subgraph plan [Plan]
    classify --> approve-plan{Approve triage plan}
    approve-plan -->|rejected| classify
  end
  subgraph work [Work]
    approve-plan -->|approved| work-items[Work items in parallel]
    work-items --> review-items[Independent review per item]
    review-items -->|changes| work-items
    review-items --> join[Join and check]
  end
  subgraph ship [Decide]
    join --> approve{Approve change set}
    approve -->|rejected| work-items
    approve -->|approved| merge[Merge locally]
  end
```

- `classify` is one `classify` work row (through the launcher, so it is counted) over the
  batch. It writes `class` per item (`bug`, `change`, `question`, `ignore`; the list lives in
  `triage.template.json`) and a one-line plan per item. Low confidence → `question`, never a
  guess.
- `approve-plan` shows the item table as evidence. The human approves or rejects with a comment.
- `work-items` is the swarm node (`items: inbox:classified`, classes `bug`, `change` and
  `question`). A `bug` or `change` item ends with a commit on its branch and is joined.
  A `question` item changes no code (`commit: null`): its answer draft comes back in
  `.mg/result.json`, and the launcher stores it in the product as
  `inbox/answers/<item-id>.<sha256-prefix>.md`, a new file per version, never overwritten.
  The review row gets that exact text and its hash in its brief and must name the hash in its
  `VERDICT:` line. The change-set gate's evidence line names the same hash; approval marks that
  version `decided`. It is not joined or merged, and nothing is sent anywhere. `ignore` items
  are skipped.
- `merge` runs `mg merge approve`.

## 4. UI (keep it small)

The old cockpit showed too much. The rule here: **one new line, one new card, one switch.
No new tab, no dashboard, no transcript.**

| Where                     | What the human sees                                                                                                                                                                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rail summary (exists)     | "2 agents running · 1 stuck · 1 decision needs you". Click "stuck" selects the swarm node.                                                                                                                                                                 |
| Graph title (exists)      | A small chip when autonomy is on: "Autonomous · 34 of 120 min · 2 of 3 agents". The chip has **Stop**. When stopped: the reason, for example "Stopped: 2.0M of 2M tokens measured" (unknown usage never triggers this stop; it shows as "+1 run unknown"). |
| Overview (exists)         | One **Autonomous mode** switch with four number fields (agents at once, minutes per agent, minutes per run, tokens), and the last five graph-wide events under it.                                                                                         |
| Canvas swarm node         | A stacked card: "3 of 5 done · 1 failed", with the harness avatars that already exist.                                                                                                                                                                     |
| Inspector of a swarm node | One row per item: title, harness avatar (marked if not sandboxed), state, minutes used of budget, last log line (one line). Actions: **Open log** (opens the log in the Files tab, read-only) and **Stop** (one worker).                                   |
| Needs you (exists)        | Unchanged. The change-set gate shows one evidence line per item.                                                                                                                                                                                           |

Not in v1: live log streaming, per-worker terminals, charts, a token graph.

## 5. Slices

Eleven slices, one PR each (slice 9 is split into 9a and 9b), in dependency order. Each: Codex `gpt-6-astra` implements; Claude and Codex
`gpt-6-sol` review read-only until GO on the final commit, CI gates green
(`npm run typecheck && npm run lint && npm run format && npm test && npm run build`), then
John's OK to merge. Docs change in the same PR as the behaviour (README, `SPEC.md`, website
guide where it applies). Target at most about 6 changed source files per slice, excluding tests.

| #     | Slice                                                               | Depends on |
| ----- | ------------------------------------------------------------------- | ---------- |
| 1/10  | Autonomy state, graph-wide events, tamper check                     | –          |
| 2/10  | Harness adapters with escape tests (incl. `fake`)                   | –          |
| 2b    | Antigravity adapter (`agy`); added by John 2026-12-16               | 2          |
| 3/10  | Work registry, launcher, worker shim, time limits, lifecycle guards | 1, 2       |
| 4/10  | Supervisor and restart reconcile                                    | 3          |
| 5/10  | Swarm fan-out: start, rounds, redo, wait, collect                   | 3, 4       |
| 6/10  | Independent review per item                                         | 5          |
| 7/10  | Join record, conflicts, approved-commit gate and `mg merge`         | 6          |
| 8/10  | File inbox, classify row and the triage template                    | 5          |
| 9a/10 | Minimal UI: switch, chip with Stop, rail line, stop endpoints       | 1, 4, 5    |
| 9b/10 | Rest of the UI: swarm card, worker rows, graph-wide events          | 9a         |
| 10/10 | Skill, example, acceptance and docs                                 | 7, 8, 9b   |

| #   | Files                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Acceptance                                                                                                                                                                        | Rollback                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1   | `src/core/types.ts` (`Autonomy`, optional `node`, new event types and `by` values), `src/core/autonomy.ts` (new: read, `turnOn` (API only), `turnOff`, budget math, tamper check), `src/core/graphs.ts` (`readGraph` keeps `autonomy`; `writeGraph` refused while on), `src/cli/index.ts` (`mg autonomy show\|off`), `src/server/api.ts` (`POST …/graphs/:graph/autonomy`)                                                                                          | on only via API; CLI `off` works and there is no `on`; `autonomy` survives `readGraph` → write round trips; `graph write` refused while on; graph-wide events written without node and existing node history unchanged; editing `on: true` into the file by hand is detected and turned off                                                                                                                                                                                                                                                                                                                                               | `mg autonomy show --json` on an old product prints `{ on: false }`; API on + CLI off leaves two graph-wide events                                                                 | Revert. The field is optional; old code ignores it.                                                                          |
| 2   | `src/core/harnesses/index.ts`, `claude.ts`, `codex.ts`, `opencode.ts`, `generic.ts`, `fake.ts`; `test/fixtures/fake-harness.mjs`; `test/fixtures/harness-outputs/` (saved real outputs)                                                                                                                                                                                                                                                                             | argv per adapter and per read-only flag; `parse` of saved outputs (token use present and absent); generic template refuses unknown placeholders                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Manual, recorded in the PR: escape tests and one real run per installed CLI; `sandboxed` set from the result; tokens parsed                                                       | Revert. Nothing calls it yet.                                                                                                |
| 3   | `src/core/work.ts` (new: reserve, start, finish, stop, list; lock per graph), `src/server/launcher.ts` (new: queue loop, spawn, time limit, group stop), `bin/mg-worker` (new shim: pid file, separate harness group, own deadline, commit if changed, exit file), `src/server/app.ts` (start the loop), `src/server/terminal.ts` (archive/delete/remove-worktree guards), `src/cli/index.ts` (`mg work list\|stop`; `MG_WORK` refusals)                            | reserve before spawn; failed spawn leaves `failed`; shim writes the pid file before exec; parallel limit never exceeded (fake, 5 items, limit 2); over-time harness group stopped by the shim (TERM, then KILL) with the server stopped; no-change run gives `commit: null`; crash between exit and apply is re-applied once without doubled evidence; shim commits the worktree and the launcher applies `.mg/result.json`; a sandboxed fake cannot write the product folder; delete and remove-worktree refused while running; `mg` refuses `MG_WORK` calls                                                                             | With the fake harness, 5 queued rows run 2 at a time, each in its own worktree, all `delivered`; a sleeping one is stopped at its limit                                           | First `mg work stop --all` per product (documented in the PR), then revert 3 and later. `work/` folders stay as inert files. |
| 4   | `src/core/supervise.ts` (pure function), `src/server/launcher.ts` (timer, actions, restart reconcile), `src/cli/index.ts` (`mg work check`)                                                                                                                                                                                                                                                                                                                         | one test per table row; restart with a live and a dead process; pid reuse (same pid, other start time) treated as gone; never deletes worktrees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Kill the server mid-run, restart: rows reconcile; a worker that passed its deadline meanwhile was already stopped by its shim                                                     | Revert 4. Workers still have time and parallel limits from slice 3.                                                          |
| 5   | `src/core/swarm.ts` (new: start, rounds, redo, wait, collect), `src/core/graphs.ts` (`swarm` in `setNode`), `src/cli/index.ts` (`--swarm` options, `mg swarm start\|redo\|wait\|collect`), `src/server/terminalPolicy.ts` (swarm-done notice)                                                                                                                                                                                                                       | reviewer in harnesses refused; `file:` items; re-run skips items of the current round; redo creates round 2 for named items only; wait exit codes 0/5/4; notice only to known agent foregrounds                                                                                                                                                                                                                                                                                                                                                                                                                                           | Fake swarm of 4 items over 2 harnesses: `wait` exits 0, `collect --json` lists 4 branches; `redo --items` reruns one                                                              | Revert 5.                                                                                                                    |
| 6   | `src/core/swarm.ts` (review rows, `VERDICT:` line parse), `src/cli/index.ts` (`mg swarm review`), `skills/graph-run/SKILL.md` (review step)                                                                                                                                                                                                                                                                                                                         | reviewer runs read-only on the reviewer harness only; GO counts only from that harness and names the commit; NO_GO starts a new round; third NO_GO stops autonomy                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Fake swarm with one NO_GO item: it loops once, then GO                                                                                                                            | Revert 6; swarms then end at collect.                                                                                        |
| 7   | `src/core/merge.ts` (new: join helper, path overlap, `merge`), `src/core/worktrees.ts` (`createWorktree` takes an explicit base ref), `src/core/autonomy.ts` (base-head tamper check), `src/core/graphs.ts` (`openGate --join <n>`: integration and base commit read from the join record; the decision keeps its id), `src/server/api.ts` (decision keeps the join id), `src/cli/index.ts` (`mg swarm join`, `mg merge`), `skills/graph-run/SKILL.md` (merge rule) | overlapping paths serialize; conflict → one retry whose worktree starts at the integration head (asserted) → stop; join merges reviewed SHAs, not branch names; an item whose branch moved after its GO is refused until re-reviewed; the join record holds integration, base and reviewed commits; gate open refuses when the base moved between join and open; `mg merge` refuses a changed integration head, a base that moved after join (tested both before and after the gate opened), an unapproved or reopened gate, a dirty base; a direct `git merge` on base is flagged by the tamper check; gates without sha behave as today | Two fake items editing the same file: second runs after the first; joined branch passes; approve in the UI; `mg merge` merges exactly that commit; bike-shop acceptance unchanged | Revert 7; swarms then end at review.                                                                                         |
| 8   | `src/core/inbox.ts` (new), `src/cli/index.ts` (`mg inbox …`), `src/core/swarm.ts` (`inbox:` items, `classify` row), `templates/triage.mmd`, `templates/triage.template.json`                                                                                                                                                                                                                                                                                        | import skips existing ids; decided item never changed by import; classify writes class and plan only; `question` result stored as a hashed, never-overwritten answer file; review and gate name the same hash; never merged; template instantiates with two human gates                                                                                                                                                                                                                                                                                                                                                                   | `mg inbox import` of 5 items; classify run with fake; `mg template list` shows `triage`                                                                                           | Revert 8.                                                                                                                    |
| 9a  | `src/web/rail/WorkspaceRail.tsx` (summary line), `src/web/inspector/Autonomy.tsx` (new: switch with four budget fields, title chip with Stop), `src/server/api.ts` (`GET …/work`, `POST …/work/:id/stop`, `POST …/autonomy/stop`)                                                                                                                                                                                                                                   | jsdom render tests for switch, chip, Stop, stuck line; stop endpoints token-protected; tokens only, light and dark                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Screenshot walkthrough (before/after, light/dark) for John before merge                                                                                                           | Revert 9a (and 9b); the CLI still works.                                                                                     |
| 9b  | `src/web/inspector/SwarmRows.tsx` (new: worker rows with Open log and Stop, unsandboxed mark), `src/web/graph/NodeCard.tsx` (stacked card), `src/web/inspector/Autonomy.tsx` (graph-wide events under the switch)                                                                                                                                                                                                                                                   | jsdom render tests for rows, stacked card, unsandboxed mark, events list; tokens only, light and dark                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Screenshot walkthrough (before/after, light/dark) for John before merge                                                                                                           | Revert 9b; 9a and the CLI still work.                                                                                        |
| 10  | `skills/graph-autonomous/SKILL.md` (new, < 80 lines), `src/core/examples.ts` (`mg example triage [--fake]`), `examples/triage/` (5 invented items on the bike-shop site), `test/acceptance.mjs` (swarm path with fake), `SPEC.md` (new section), `README.md` (incl. trust boundary), `website/src/content/docs/guides/autonomous-and-swarm.md`                                                                                                                      | example installs and never overwrites; acceptance runs offline with `fake` and approves both gates over the API as the human would                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `mg example triage --fake`; approve the plan; switch autonomy on; the run reaches the change-set gate in under 3 minutes with no API key; approve; `mg merge`                     | Revert 10.                                                                                                                   |

### Phasing

Two phases, same dependency order. Each phase ends with every slice merged and the gates green.

| Phase | When               | Slices                 | Result                                                                                                                                                |
| ----- | ------------------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | before 22 Dec 2026 | 1, 2, 3, 4, 5, then 9a | A swarm runs with budgets, a supervisor and restart recovery; the human switches autonomy on, sees it, and stops it. Work ends at `mg swarm collect`. |
| B     | after 22 Dec 2026  | 6, 7, 8, 9b, then 10   | Review per item, join and `mg merge`, the triage template, the full UI, the skill, the example and the workshop path.                                 |

**9a (Phase A):** the **Autonomous mode** switch with the four budget fields, the title chip
with **Stop**, and the rail line ("2 agents running · 1 stuck"), plus the two stop endpoints
(`POST …/autonomy/stop`, `POST …/work/:id/stop`) and `GET …/work`.
**9b (Phase B):** the stacked swarm card, the worker rows with **Open log** and per-worker
**Stop**, and the graph-wide events under the switch. Slice 10 depends on 9b.

Phase A is useful alone. Without slices 6 and 7 there is no review per item, join record or
`mg merge`, so in Phase A a swarm's branches go through the graph's **existing human gate**
(evidence, Approve or Reject in the UI) before an ordinary merge, as in the bike-shop demo
today. The `mg merge` invariant and the base-head tamper check start with slice 7.

### Invariants (hold across all slices)

- No `mg` command, skill step, or API route given to a worker decides a gate or turns autonomy
  on. Workers never receive the app token.
- From slice 7 on, the only documented merge into a base branch is `mg merge`, after a human
  gate approved that exact join record: integration commit, base commit and every item's
  reviewed commit. Other base-head moves are detected and stop autonomy. Before slice 7
  (Phase A), every merge still waits for the graph's existing human gate.
- Every worker has a row before it starts and a pid file before its harness runs. Nothing is
  launched outside the launcher.
- Reviewer harness ≠ implementer harness for every reviewed item; reviewers run read-only;
  autonomous mode uses only sandboxed adapters unless the product rules allow others.
- The supervisor never deletes a worktree, a branch or a row.
- A product created before this plan opens and runs unchanged.
- No new runtime dependency and no database.

## 6. Demo and website post

### CfP workshop: "Build Your First Agent Graph With Human Gates"

Runs fully offline with the `fake` harness; with real keys, the same steps use Claude and Codex.

| Part                      | Minutes | What people do                                                                                                                                                                                              |
| ------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. A graph with one gate  | 20      | `mg example`, open the bike-shop graph, read evidence, approve and reject a gate.                                                                                                                           |
| 2. Your first graph       | 25      | New session from the `feature` template; ask the agent to plan a small change; approve the plan.                                                                                                            |
| 3. Autonomy with a budget | 25      | `mg example triage --fake`; approve the triage plan; switch autonomy on (3 agents, 10 minutes per agent). Watch three workers on the stacked card; one is flagged stuck (a fake item that sleeps); stop it. |
| 4. One decision           | 15      | Read the per-item evidence at the change-set gate; reject one item with a comment; watch only that item loop; approve; run `mg merge`. Open `events.jsonl` to read the audit trail.                         |
| Buffer                    | 5       |                                                                                                                                                                                                             |

Materials: a one-page handout with the commands, a recorded fallback run, and a checklist
for the room (Node 20, `npm ci` done before, no network needed).

### Website post (after the workshop)

- A docs guide in `website/` (slice 10) explains the commands.
- A post on the website: "Many agents, one decision". The story: the inbox, the budget, the
  stuck worker, the one human gate, the audit trail. A short screen video of the fake run, and
  real numbers from one run with Claude and Codex (items, minutes, tokens, review rounds).
- Facts only from the real run; invented inbox items.

## 7. Open decisions for John

| #   | Decision                                                                                      | Recommendation                                                                                                                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Who launches workers: the server's launcher, or `mg` spawning detached processes itself?      | **The server.** One launch path, one place for the parallel and time limits, and the UI can stop a worker. Cost: no new workers while the app is closed (`mg work check` still reports).                                                |
| 2   | Work registry storage: JSON files per row, or SQLite?                                         | **JSON files**, as `SPEC.md` says "no database". Revisit if one graph has more than about 500 rows.                                                                                                                                     |
| 3   | How to mark a fan-out node: a `swarm` field in the node JSON, or a new Mermaid shape `[[ ]]`? | **JSON field.** No parser change; the canvas draws the stacked card from the field. A shape can come later if templates need to be self-describing.                                                                                     |
| 4   | Who may turn autonomy on?                                                                     | **Only the UI.** The CLI may read it and turn it off. Same rule as gates.                                                                                                                                                               |
| 5   | May the supervisor stop workers by itself?                                                    | **Yes for overdue** (past the time budget: that is what a budget is for; done by the launcher). **Report only for stuck** (silent 10 min). It never deletes anything.                                                                   |
| 6   | Triage gate: one gate for the whole batch, or one gate per item?                              | **One gate per batch**, with one evidence line per item; a rejection comment names the items to redo. Per-item gates would flood "Needs you".                                                                                           |
| 7   | Push and pull requests in v1?                                                                 | **No; local branches only**, merged with `mg merge` from slice 7 on (in Phase A, an ordinary local merge after the graph's existing human gate), like the bike-shop demo. Push/PR as a later product rule with its own gate.            |
| 8   | Default budgets?                                                                              | **3 agents at once, 30 min per agent, 120 min per run, 2M tokens (soft).** Shown and editable in the switch.                                                                                                                            |
| 9   | Unsandboxed adapters in autonomous mode?                                                      | **Off by default.** Allowed only with `allowUnsandboxed: true` in the product rules; the UI marks those workers. Harnesses: claude, codex, opencode, generic, fake; others (for example Pi) through `generic`.                          |
| 10  | Ship the `fake` harness in the package, not only in tests?                                    | **Yes**, marked "for demos and tests". It makes the workshop work without keys and acceptance tests offline.                                                                                                                            |
| 11  | Minimum observation time on gates ("approve only after N hours")?                             | **Not in v1.** Useful for shadow runs, not for triage. Keep it for a later plan.                                                                                                                                                        |
| 12  | Version and SPEC wording?                                                                     | **Next minor release**; `SPEC.md` gets a new section that replaces "The app does not launch or supervise agents" with "The app launches and supervises agents only in autonomous mode, within budgets; humans still decide every gate." |

## Risks

- **Headless agents with write access.** A worker can do what its harness allows. Mitigation:
  own worktree, sandboxed adapters only by default, escape tests per CLI version, tamper
  checks, local-only in v1, and the trust boundary written down in the README.
- **Token numbers are incomplete and late.** Tokens are a soft budget by design; time and
  parallel limits are the hard ones.
- **Sandbox behaviour changes with CLI versions.** The adapter records the version its escape
  test passed on and warns on another version.
- **Detached processes after a crash** may outlive the server. The pid file, launch token and
  start time let the restart reconcile find them; stop always targets the process group.
- **Scope creep in the UI.** Section 4 is the whole UI. Anything more needs a new plan.
- **The workshop depends on the fake harness** behaving like the real ones. Slice 2 records
  real outputs and the fake prints the same shape.

## Out of scope

SaaS inbox adapters (issue trackers, email, chat), remote or cloud workers, containers, push or
PR creation, a database, live transcript views, cost in money, gate observation clocks, an OS
sandbox of our own.
