---
title: Products and graphs
description: Connect repositories, plan work graphs and link them with an architecture graph.
---

## Products

A product groups repository links, rules, graphs and terminal sessions under
`$METAENGINEER_HOME/<product>/`. The wizard records its name, repository pattern
and paths in `product.json`, writes the rules to `AGENTS.md`, and adds
`CLAUDE.md` and the shipped skills.

Choose **monorepo** for exactly one repository or **multirepo** for one or more.
Repositories remain at their registered absolute paths; `repos/<name>` links
to them. Existing paths must be git roots. New repositories can be initialised
at absent or empty paths. The folder browser provides breadcrumbs, Home/Up,
filtering and git badges; paths can also be entered directly.

## Work graphs

Every work graph starts from **New session**: pick a template, or **Plan with the
agent** to start empty and let the agent fill it using `graph-create`. From a
terminal, `mg graph new` also creates one.
Mermaid stores the nodes, edges and labels; JSON stores assignments, status,
descriptions, evidence and decisions. File changes redraw the canvas live.

The left rail lists work graphs with progress and terminal sessions with their
activity. Select a graph to open it. Select a node for assignments, evidence,
notes and history in **Overview**. Pan by dragging the background, zoom with
the wheel or controls, and use **Fit** to reframe. The layout defaults to
top-to-bottom, with a left-to-right toggle. Mermaid subgraphs become phases.
System, Light and Dark themes are available; the preference is remembered.

## Owners, harnesses and roles

An agent node has `owner: agent`, an optional agent assignment such as `claude`,
`codex` or `opencode`, and a role such as `implement`, `review` or `release`.
An assignment can include a model, for example `opencode:<provider/model>`.
A harness is the CLI running in a terminal; its badge helps locate activity.
Assignments describe who should do the work; the terminal agent delegates it.

Human-owned nodes are gates. Give each change a different implementer and
reviewer, and explicit paths for failed reviews and rejected gates. Node states
are `pending`, `running`, `waiting_human`, `done`, `failed` and `skipped`.
Node ids and graph ids use lowercase kebab-case, start with a letter, and have
at most 100 characters.

## Architecture graphs

An architecture graph is an overview of existing work graphs. Ask an agent to
use `graph-architecture`, or create one with `--kind architecture`. Its nodes can
link to one or more existing graphs with `mg node set <node> --links <graph-id,...>`.
Open those links in the inspector to navigate to the work. Architecture graphs
appear separately in the rail. Derive relationships from the real graphs;
creating an overview does not schedule or execute them.

See [gates and evidence](../gates-and-evidence/) and the [CLI reference](../../reference/mg-cli/).
