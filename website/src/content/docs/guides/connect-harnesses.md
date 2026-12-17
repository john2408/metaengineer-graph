---
title: Connect your harnesses
description: Which agent CLIs MetaEngineer Graph uses, how to set them up, and which ones run unattended.
---

A **harness** is an agent CLI such as Claude Code or Codex. MetaEngineer Graph
uses harnesses in two different ways:

|               | Terminal agent                                           | Autonomous worker                                                     |
| ------------- | -------------------------------------------------------- | --------------------------------------------------------------------- |
| Who starts it | You, in a session terminal (quick button or typed)       | The app, for a swarm node, while autonomous mode is on                |
| Who watches   | You, in the terminal                                     | The app: time limit, log, stop; you decide at gates                   |
| Which CLIs    | Any CLI you can run in a shell                           | The built-in adapters below, or a command from `harnesses.json`       |
| Safety rule   | Runs with your local permissions, like any shell command | Must be sandboxed, unless the product opts in with `allowUnsandboxed` |

So OpenCode works fine in a terminal, but the app refuses to start it as an
autonomous worker unless you opt in. See
[Autonomous mode and swarm](../autonomous-and-swarm/) for how workers run.

None of this is needed for the [bike-shop demo](../bike-shop-demo/) or the
offline swarm demo (`npm run demo:swarm`): both run without any agent CLI.

## Install and log in

Install each CLI with its own installer and log in once in a normal shell. The
app never logs in for you and never stores keys: terminals and workers use the
CLI's own login and your environment.

| Harness     | Command    | Check it works       |
| ----------- | ---------- | -------------------- |
| Claude Code | `claude`   | `claude --version`   |
| Codex       | `codex`    | `codex --version`    |
| OpenCode    | `opencode` | `opencode --version` |
| Antigravity | `agy`      | `agy --version`      |

The CLI must be on the `PATH` of the shell that runs `npm start`.

## In a terminal

The quick buttons type `claude`, `codex` or `opencode` into the session shell.
For `claude` and `codex`, a small wrapper adds the session's graph rule and,
on a plain start, its first message. Other CLIs (OpenCode, Antigravity, your
own) start as typed; tell them to follow the graph with `mg`. See
[Terminals and agents](../terminals-and-agents/).

## As autonomous workers

Each built-in adapter records whether its CLI is sandboxed. That comes from
escape tests on a real machine: an implement run must not write outside its own
worktree, and a review run must not write at all.

Swarm workers today are implement runs. Review runs by a separate reviewer
harness are not available yet; the Review column says which harnesses will
qualify as read-only reviewers.

| Harness       | Implement (writes code)  | Review (read-only)       | Notes                                                                              |
| ------------- | ------------------------ | ------------------------ | ---------------------------------------------------------------------------------- |
| `claude`      | sandboxed                | read-only enforced       | Writes only in the worktree and Claude Code's own temp folder `/tmp/claude-<uid>/` |
| `codex`       | sandboxed                | read-only enforced       | `workspace-write` without temp folders; `read-only` for reviews                    |
| `antigravity` | needs `allowUnsandboxed` | read-only enforced       | A reviewer by default; implementing is opt-in                                      |
| `opencode`    | needs `allowUnsandboxed` | needs `allowUnsandboxed` | No OS sandbox                                                                      |
| `fake`        | sandboxed                | read-only enforced       | A fixed script for demos and tests; needs no API key                               |
| your own      | needs `allowUnsandboxed` | needs `allowUnsandboxed` | Configured in `harnesses.json`                                                     |

The escape tests ran with a specific CLI version. When your installed version
differs, `mg work list` shows a warning such as
`2.1.400 (Claude Code) differs from the escape-tested 2.1.346 (Claude Code)`.
The run still starts; re-check the sandbox if the CLI changed a lot.

### The fake harness

`fake` ships with the app for demos and tests. Its brief is a list of lines:

```text
FAKE_WRITE index.html <h1>Spring opening hours</h1>
FAKE_SLEEP 5
```

`FAKE_WRITE <path> <text>` writes a file inside the worktree, `FAKE_SLEEP <s>`
waits, and `FAKE_FAIL <reason>` fails the run. Other lines are ignored.

## Allow unsandboxed harnesses

`allowUnsandboxed` is a field in the product's `product.json`, in
`$METAENGINEER_HOME/<product>/product.json`. It is not part of the product
rules text (AGENTS.md) and has no switch in the app. Add it by hand to the
existing file, next to the fields that are already there:

```json
{
  "name": "Bike shop",
  "pattern": "monorepo",
  "repos": [
    {
      "name": "site",
      "path": "/Users/alex/code/bike-shop-site"
    }
  ],
  "createdAt": "2026-12-01T09:00:00.000Z",
  "allowUnsandboxed": true
}
```

With it, the app also starts OpenCode, Antigravity implement runs and
`harnesses.json` commands as workers (and, once review runs exist, OpenCode
and your own commands as reviewers). They then run with your local
permissions. Without it, such a run fails before any worktree or process is
created, with a reason like
`Harness opencode is not sandboxed; product requires allowUnsandboxed: true`.

## Your own CLI: harnesses.json

Put `harnesses.json` next to `product.json`. Each key is a harness id
(lowercase, not a built-in id); each value has an `argv` template and an
optional `reviewArgv` for review runs (default: `argv`).

```json
{
  "my-agent": {
    "argv": ["my-agent", "run", "--dir", "{{cwd}}", "--", "{{brief}}"],
    "reviewArgv": ["my-agent", "run", "--no-write", "--", "{{brief}}"]
  }
}
```

Placeholders:

| Placeholder    | Value                                                     |
| -------------- | --------------------------------------------------------- |
| `{{brief}}`    | The item's task text, as one whole argument               |
| `{{cwd}}`      | The worker's worktree folder (also its working directory) |
| `{{readOnly}}` | `true` for review runs, otherwise `false`                 |
| `{{model}}`    | The run's model. Swarm runs set none yet, so leave it out |

Rules: the first element is a fixed program, never a placeholder. `{{brief}}`
must be a whole argument, may not follow `-c`, `-e` or similar, and may not be
passed to a shell or interpreter (`sh`, `bash`, `node`, `python`, …). Put `--`
before it if your CLI would read a brief that starts with `-` as a flag. The
command runs directly, never through a shell. The last non-empty output line
becomes the run's summary; token use is "unknown".

`my-agent` and its flags are invented here. Use the id like a built-in one,
for example `--harnesses my-agent`. It needs
`allowUnsandboxed: true`.
