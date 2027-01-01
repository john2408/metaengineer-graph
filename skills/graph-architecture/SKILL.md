---
name: graph-architecture
description: Build an architecture graph linking existing MetaEngineer Graph work graphs.
---

# Architecture overview

These steps need the `mg` CLI. If `command -v mg` finds nothing, tell the
user and ask before installing it. Until a release package exists, it comes
from a checkout: `git clone https://github.com/john2408/metaengineer-graph.git`,
then `npm ci && npm run build && npm link` in that folder (Node 22.13+).

1. Read AGENTS.md and run `mg graph list --json`.
2. Read each relevant graph with `mg graph show <id> --json`.
3. Ask the user which relationships matter: dependencies, product areas,
   or a sequence of work. Derive the overview from real graphs.
4. Create an architecture graph, using kebab-case ids:

```sh
mg graph new architecture --title "Architecture" --kind architecture \
  --description "How the work fits together"
mg graph write architecture <<'GRAPH'
flowchart LR
  website[Website] --> service[Service]
GRAPH
mg node set website --graph architecture --links website \
  --description "Website graph: implementation, review and release decisions."
mg node set service --graph architecture --links service \
  --description "Service graph: backend implementation and verification."
```

Node commands prefer `MG_GRAPH` from the terminal; use `--graph architecture`
as above when creating this overview from another graph’s terminal.
Replace the linked ids with existing graph ids. `--links` accepts a
comma-separated list; all referenced graphs must exist. Set an agent and
role only if the overview node represents actionable work.
The graph switcher lists architecture graphs first. Select an overview
node, then open its graph link in the inspector. Ask the user to review
these relationships and revise the overview on request.

Use Mermaid subgraphs to group overview nodes into phases when appropriate;
phases follow their order in the file. If running actionable overview nodes,
follow graph-run: attach `mg evidence <node> "Summary" --ok --link <report>`
before marking a review done and before opening any human gate. Failed checks
use `--fail` instead of `--ok`. Only humans decide gates.
