---
name: graph-create
description: Create or revise a MetaEngineer Graph work graph with the user.
---

# Create a graph

These steps need the `mg` CLI. If `command -v mg` finds nothing, tell the
user and ask before installing it. Until a release package exists, it comes
from a checkout: `git clone https://github.com/john2408/metaengineer-graph.git`,
then `npm ci && npm run build && npm link` in that folder (Node 22.13+).

1. Read AGENTS.md and the product rules. Run `mg graph list`.
2. Interview briefly: goal, concrete steps, human decisions, assigned CLIs
   and models, and loops when a review or human decision rejects a change.
3. Agree on a small flowchart. Use lowercase kebab-case ids for graphs and
   nodes. Group steps into ordered `subgraph <id> [Title] … end` phases.
   Add a one- or two-sentence description to every step and gate.
   Human gates use diamonds: `review{Approve change?}`.
4. Every change has one implementer and a **different** reviewer. Record
   agent names such as `claude`, `codex`, or `opencode:deepseek` and roles.
5. Put a human gate before anything irreversible (publishing, deploying,
   deleting data, merging). Label its outgoing edges `approved` and
   `rejected`; rejection leads to the step that needs revision.
6. Create and write the graph, then assign owners and agents:

```sh
mg graph new website --title "New website"
mg graph write website <<'GRAPH'
flowchart LR
  subgraph build [Build and review]
    implement[Implement] --> review[Review]
  end
  subgraph ship [Release]
    approve{Approve release?} -->|approved| release[Release]
  end
  review --> approve
  approve -->|rejected| implement
GRAPH
mg node set implement --graph website --agent claude --role implement \
  --description "Build the website to the agreed acceptance criteria."
mg node set review --graph website --agent opencode:deepseek --role review \
  --description "Independently review changes and run the required checks."
mg node set approve --graph website --owner human \
  --description "Review the evidence and decide whether to release."
mg node set release --graph website --agent claude --role release \
  --description "Publish the approved website and verify it is available."
```

`mg graph new` changes the shared fallback; node commands still prefer the
terminal’s `MG_GRAPH`. Reuse that graph when planning in a new terminal, or
pass `--graph <id>` when creating another graph as above. `mg graph use`
does not override `MG_GRAPH`. `mg graph write` also accepts `--file` and
validates the renderer’s subset: TB/TD/LR, standard shapes, arrows/lines,
labelled edges and subgraphs. Styling/click directives are ignored.
The canvas updates from files automatically. Ask the user to review it and
iterate. Creating a graph does not authorize executing its steps.
