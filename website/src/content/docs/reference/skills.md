---
title: Skills
description: The three Markdown skills shipped with each product.
---

The product wizard copies these skills into `skills/<name>/SKILL.md` and
`.claude/skills/<name>/SKILL.md`. `AGENTS.md` points agents to them; `CLAUDE.md`
imports the same product rules. They guide the terminal agent rather than
running an application scheduler.

| Skill                | Protocol                                                                                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graph-create`       | Read rules and existing graphs; clarify goal, steps, agents, human decisions and loops; write Mermaid and assign descriptions, owners, agents and roles. Use a different implementer and reviewer for each change, and a human gate before irreversible work. Review the graph with the human; creation does not authorise execution. |
| `graph-run`          | Read graph and state; mark agent steps running, do the work in the right repository, attach evidence, mark results and follow edges. Delegate to the assigned CLI, preserve failures, open and wait on human gates, and follow rejection edges.                                                                                       |
| `graph-architecture` | Read the existing graphs, clarify their relationships, create an architecture graph and link its nodes to real graphs. Review the overview with the human.                                                                                                                                                                            |

Execution keeps `MG_GRAPH` and `MG_SESSION` intact so activity stays linked to
its graph and terminal. Use `--graph` when explicitly targeting another graph.
Attach review/check evidence before marking a review done, and summarise the
supporting evidence before opening a gate. Failed checks use `--fail`.

At a gate, agents use `mg gate wait <node> --json --timeout 540`. On timeout
(exit 4), stop and report that the gate remains open. After a UI notification,
read the stored decision and comment, then continue on the correct edge.
Never complete, skip or decide a human gate through files or API calls.

See the [source skills](https://github.com/john2408/metaengineer-graph/tree/main/skills/),
[mg CLI](../mg-cli/) and [terminal guide](../../guides/terminals-and-agents/).
