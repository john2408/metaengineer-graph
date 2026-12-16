---
title: Sessions and templates
description: Start an agent with a graph and an optional isolated git worktree.
---

**New session** is the single entry point for new work. Say what you are working
on (and optional details for the agent), then choose where to start:

- a **template** such as Quick task, Bug fix or Feature;
- **Plan with the agent**: an empty graph the agent drafts with you using
  `graph-create`;
- **Continue a graph** that already exists.

Choose a repository for multirepo products. **Create worktree** previews the
branch and folder it will create; off, the terminal starts in the product. Pick
Claude, Codex, OpenCode or **Shell only** (remembered for next time), then
**Start session**. The agent receives a starting prompt with the graph, the
workspace and your details.

Built-ins cover quick tasks, bug fixes and features. Agents follow and evolve the
graph using `mg`; human gates stay explicit. Each template instance starts pending.

## Add or save templates

A template is `<id>.mmd` plus `<id>.template.json`:

```json
{
  "title": "Small task",
  "description": "Implement, review and approve.",
  "worktree": true,
  "branchPrefix": "work/"
}
```

Use kebab-case IDs and diamonds for human gates. Templates merge from built-ins,
product `templates/`, then each linked repo’s `graph-templates/`; later sources
override matching IDs. The picker labels each source. Symlink escapes are refused.

A linked repo's templates are read from its default branch (`origin/main` after a
quick fetch, or the cached ref offline), so a stale or dirty local checkout never
hides what is merged. Templates that exist only in the working tree are still
offered. Repo templates are listed first, and when a product has no graphs yet
the start page offers them directly.

Use **Save as template** in Overview, or:

```sh
mg template list
mg template save my-graph --id small-task
mg template save my-graph --id small-task --to repo:app
```

An optional `prompt` expands `{{graph}}`, `{{product}}`, `{{worktree}}`,
`{{branch}}`, `{{title}}` and `{{goal}}` (the session details; appended when the
prompt does not place it). It is typed only after the selected agent starts;
**Shell only** sends no prompt. Templates without a prompt get a short default. `worktree` defaults to true, `branchPrefix` to `work/`.

## Worktree lifecycle

Workspaces live in `<repo>/.worktrees/<title-slug>` and use the repo’s default
branch, with a short best-effort fetch. Cached refs support offline starts.
An initial commit is required; a taken folder or branch name is numbered (`-2`, `-3`…). Only git’s local
exclude file changes. `MG_PRODUCT` makes `mg` find the product from the workspace.

**Reopen** keeps the worktree. An exited session offers **Remove worktree**, which
checks uncommitted changes and commits absent from base and cached remote refs.
The dialog allows explicit force; the branch is always kept. Removal is recorded
in graph history.

## Graph Sessions in the left pane

**Graph Sessions** lists each work graph once, with its latest session folded
into the same row: progress, the agent that implements and the agent that
reviews (from the steps' assignments, or the session's agent), the session's
status and its worktree branch. Click a row to open the graph. Older sessions
on the same graph sit indented under it; sessions on the architecture graph are
listed after the graphs.

## Archive or delete a graph session

Right-click a row in **Graph Sessions** for **Open graph**, **Open terminal**,
**Archive** and **Delete…**. They act on the whole row: the graph and its
sessions together.

- **Archive** ends the graph's terminals and moves the graph with its sessions
  to **Archived** at the bottom of Graph Sessions. Terminal history and
  worktrees are kept. **Restore** brings both back; use **Reopen** to continue
  in the same worktree.
- **Delete…** (once no terminal on the graph is running) asks you to confirm,
  then removes the graph, its history, its sessions with their terminal history,
  and their worktrees. Branches are kept. Uncommitted changes or unpushed
  commits block the delete unless you tick the box to discard them. A worktree
  another session still uses is kept.

The terminal bar's **Archive** and **Delete** act on one session only; the
graph stays.

## The graph is the basis of every session

Every agent in a session terminal works through that session's graph:

- **A standing rule.** Session terminals put small `claude` and `codex` wrappers
  first on `PATH`, and keep them first after your own shell startup files run
  (zsh via a `ZDOTDIR` that loads yours first, bash via `--rcfile`). The
  wrappers start the real CLI with the graph rule (Claude:
  `--append-system-prompt`, Codex: `developer_instructions`), so every request,
  not only the first, is related to the graph, tracked with `mg`, and human
  decisions go to the UI. One-off runs (`claude -p`, `codex exec`) are left alone.
- **A first message, never typed for you.** The session's starting prompt (from
  the template, or a default) waits until an agent is started plainly (`claude`
  or `codex` with no arguments), whether picked in New session, from a
  terminal-bar button or typed by hand. The wrapper passes it as the CLI's first
  message, exactly once.
- **Send graph instructions** in the terminal bar types it into the running
  agent on request, for example after `claude --continue` or with OpenCode.
