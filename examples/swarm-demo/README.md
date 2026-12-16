# Offline swarm demo

Three invented changes to a tiny neighbourhood-workshop site run on the `fake`
harness, each on its own branch and worktree. No API key, agent CLI or network
service is required. Git and a normal local process listing (`ps`) are required.

From the repository root:

```sh
npm run demo:swarm
```

Run `npm ci` first to install dependencies. `npm run build` is optional: the demo
uses the built server and CLI when both are available, otherwise it runs from
sources with `tsx`. No UI build is needed.

The script prints its mode and temporary `METAENGINEER_HOME`, installs the example,
starts the server on a free port, and enables autonomy through the same
authenticated API as the human UI switch. It uses a budget of three parallel
workers, five minutes per worker, 30 minutes per run and 100,000 tokens.
It prints each real `mg` command before its output. Expected output includes:

```text
$ mg swarm start work-items --product <temp-home>/swarm-demo
3 queued
$ mg swarm wait work-items --timeout 120 --product <temp-home>/swarm-demo
Swarm finished: all delivered
$ mg swarm collect work-items --product <temp-home>/swarm-demo
welcome  r1  fake  delivered  swarm/work-items/...
hours    r1  fake  delivered  swarm/work-items/...
contact  r1  fake  delivered  swarm/work-items/...
3 delivered · 0 failed · tokens 3,000
...
approve  waiting_human  human
Stopped at the human gate. Nothing was merged.
```

The launcher attaches one evidence line per item. The demo adds none. It marks
the agent node done and opens the existing human gate, without deciding it.
The server shuts down cleanly; the temporary home stays available. Run the
printed `METAENGINEER_HOME=<dir> npm start` command, open the tokenised URL,
and inspect the evidence before Approve or Reject. An ordinary merge belongs
after that human decision; the demo never merges.

To install without running: `bin/mg example swarm-demo`. Installation refuses
existing products or repository folders. `mg swarm start` is repeatable and
skips existing items; `mg swarm redo work-items --items hours --note "…"`
queues a new round for that finished item only. Collect is read-only. Wait exits
0 for all delivered, 5 for failures/stops, 4 for timeout, 1 for an error.
