---
title: Autonomous mode and swarm
description: Fan one node out into parallel agent runs, each in its own worktree, within budgets you set.
---

A **swarm node** is an agent node that splits its work into independent items.
Each item runs as its own short agent run (a **worker**) on its own branch and
worktree. **Autonomous mode** lets the app start those workers for one graph,
within budgets. Humans still decide every gate; nothing is merged for you.

Today autonomous mode only starts workers that `mg swarm start` queued. On a
graph without a swarm node, switching it on starts nothing.

## Try it offline

```sh
npm ci
npm run demo:swarm
```

The demo uses a temporary home and the [fake harness](../connect-harnesses/#the-fake-harness),
so it needs no API key or agent CLI. Three workers run in parallel, then the
graph stops at its human gate. The demo prints a `METAENGINEER_HOME=… npm start`
line to open the result in the app and approve it.

## Set up a swarm node

1. Write an items file inside the product folder: a JSON array of at most 100
   items `{ "id", "title", "brief", "paths"? }`.

   ```json
   [
     {
       "id": "opening-hours",
       "title": "Add winter opening hours",
       "brief": "Add the winter opening hours to hours.html."
     },
     {
       "id": "contact-form",
       "title": "Shorten the contact form",
       "brief": "Remove the fax field from contact.html."
     }
   ]
   ```

2. Make a node a swarm node and queue its items:

   ```sh
   mg node set work-items --swarm --items file:swarm-items.json --harnesses codex,claude --max 3
   mg swarm start work-items
   ```

   `--harnesses` are used in turn, one per item. `--max` (1 to 20, default 3)
   limits how many of this node's workers run at once. `--reviewer <id>`
   records the harness meant for the independent review; it must not be one of
   `--harnesses`. Review runs are not available yet: review the branches
   yourself or with your terminal agent.

3. Switch on **Autonomous mode** (below). Workers start within the budgets.

4. Wait and collect:

   ```sh
   mg swarm wait work-items --timeout 600
   mg swarm collect work-items
   ```

   `wait` exits 0 when all items are delivered, 5 when some failed or were
   stopped, 4 on timeout. `collect` lists each item's branch, harness and
   result, with total tokens (per item with `--json`); it changes nothing.

5. Review the branches and decide at the graph's existing human gate. Swarm
   commands never merge and never decide a gate.

To run an item again with feedback:

```sh
mg swarm redo work-items --items contact-form --note "Keep the phone field"
```

Running `mg swarm start` again only queues items that never ran, for example
items you added to the file later.

## Switch it on in the app

Select a work graph and open **Overview**. Set the four budgets, then switch on
**Autonomous mode**:

| Field             | Default   | What happens at the limit                                                |
| ----------------- | --------- | ------------------------------------------------------------------------ |
| Agents at once    | 3         | No more workers run at the same time; the rest wait                      |
| Minutes per agent | 30        | That worker is stopped, also while the app is closed                     |
| Minutes per run   | 120       | Nothing new starts and autonomous mode turns off; running workers finish |
| Tokens            | 2,000,000 | Nothing new starts and autonomous mode turns off; running workers finish |

Minutes per run count active time since you switched on; time waiting at a
human gate does not count. Tokens come from each CLI's own report. A CLI that
reports none counts as unknown, never as 0: the chip reads "≥ … tokens" when
some runs were measured, or "tokens unknown" when none were.

While it runs:

- A chip next to the graph title shows the minutes, agents running and tokens.
  **Stop** turns autonomous mode off and stops queued and running workers.
  Switching off with the switch only stops new starts; running workers finish
  within their own time limit.
- The workspace rail shows how many agents run and how many are **stuck** (no
  output for 10 minutes). Click **stuck** to select that node.

## From the CLI

```sh
mg autonomy show                 # state, budgets and use
mg autonomy off --reason "Done"  # stop new starts
mg work list                     # one line per worker run
mg work stop <work-id>           # stop one worker
mg work stop --all               # stop all workers of the graph
```

There is no command to switch autonomous mode on: a human does that in the app.

## Which harnesses can run

Workers use the harness adapters described in
[Connect your harnesses](../connect-harnesses/#as-autonomous-workers). Claude
Code, Codex and fake run sandboxed. OpenCode, Antigravity implement runs and
your own `harnesses.json` commands start only when the product's
`product.json` sets `allowUnsandboxed: true`.

## What workers can and cannot do

- Each worker runs in its own git worktree, on a branch named after the node
  and item (default prefix `swarm/<node>/`).
- The app commits the worker's changes when the run ends. Workers do not merge.
- Workers get `MG_WORK` but not the app token or the product folder. `mg`
  commands that change the graph refuse inside a worker.
- Archiving or deleting the graph, and removing its worktrees, are refused
  while workers are queued or running.
