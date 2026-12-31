---
name: graph-run
description: Execute a MetaEngineer Graph work graph from an agent terminal.
---

# Run a graph

These steps need the `mg` CLI. If `command -v mg` finds nothing, tell the
user and ask before installing it. Until a release package exists, it comes
from a checkout: `git clone https://github.com/john2408/metaengineer-graph.git`,
then `npm ci && npm run build && npm link` in that folder (Node 22.13+).

Read AGENTS.md, `mg graph show <id>` and `mg status --json` first.
Node commands default to the terminal’s `MG_GRAPH`, before `.current-graph`.
Use `--graph <id>` to override it; `mg graph use` only changes the fallback.
Leave `MG_SESSION` intact so marks, gate opens and evidence appear in node history.
Follow graph edges; the app does not schedule or supervise work.

For each agent step:

1. Inspect its owner, assigned agent and role. Keep implementer and reviewer
   different. Do not silently substitute your own CLI for another agent.
2. Before working: `mg mark <node> running --note "What is starting"`.
3. Perform the step in the appropriate repo under `repos/<name>`.
4. Attach check results with `mg evidence <node> "What was verified" --ok`;
   use `--link <url-or-path>` for a report, artifact or change. Failed checks
   must use `mg evidence <node> "What failed" --fail --link <report>`.
   Before marking any review done, attach its review and check evidence.
5. On success: `mg mark <node> done --note "Completed checks"`.
   On failure: `mg mark <node> failed --note "One line explaining failure"`.
6. Follow the next edge, including review-failure loops.

At every human gate, attach evidence before opening it. Summarize the
review and checks on the gate; keep detailed results on its feeding nodes.
Failed checks stay visible with `--fail`; never present them as passing:

```sh
mg evidence approve "Independent review and required checks passed" --ok --link reports/review.md
mg gate open approve --note "Ready for your decision in the Graph pane"
mg gate wait approve --json --timeout 540
```

Wait exits 0 for approved, 3 for rejected, 4 for timeout. The JSON includes
`decision`, optional `comment`, and `decidedAt`. Use `--timeout 540` to stay
under agent tool limits. On timeout (exit 4), stop, tell the user the gate
is still open, and end the turn. The app will message this session when
the human decides; then read `mg gate wait <node> --json --timeout 540`
and continue from its decision and comment. A rejected gate follows its
`rejected` edge.
Never skip, mark complete, decide through files, or call the decision API
for a human gate. Only the human decides through the UI.
Reopening a gate clears its old decision.

Delegate to another CLI non-interactively from this terminal, for example:

```sh
claude -p "Review the changes in repos/web; report findings only."
codex exec "Review the changes in repos/web; report findings only."
opencode run --model <provider/model> "Review the changes in repos/web."
```

Resolve the actual provider/model with the user when an assignment names
one. Check the installed CLI's help for its flags; do not install CLIs.
Capture the result in the terminal, evaluate it, and attach concise results with
`mg evidence` before marking the review done. Use `--fail` for failed checks
and `--link` for detailed reports. The app is an overview, not a transcript.
Before irreversible work, require the graph's human approval.
