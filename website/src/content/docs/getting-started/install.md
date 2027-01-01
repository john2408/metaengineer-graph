---
title: Install and run
description: Install MetaEngineer Graph from a release or a checkout and create your first product.
---

## Requirements

- **Node 22.13+ (22.x)**, npm and git.
- At least one of `claude`, `codex` or `opencode`, installed and logged in
  separately. The demo uses both Claude and Codex.
- Optional: on Linux, Python 3, make and a C++ compiler for node-pty’s
  source build. On macOS the install script prepares the shipped prebuilt
  helper. Without node-pty everything but terminal sessions works; starting a
  session then says why it cannot.

## Install from a release

Each GitHub release after 1.2.0 attaches
`metaengineer-graph-<version>.tgz`: the CLI with the built server and web app,
so it needs no build tools and no devDependency. Nothing is published to npm.
Set `V` to the release you want, usually your plugin's version:

```sh
V=1.3.0
npx -y --package "https://github.com/john2408/metaengineer-graph/releases/download/v$V/metaengineer-graph-$V.tgz" mg install
export PATH="$HOME/metaengineer/bin:$PATH"
mg --version
mg serve
```

`mg install` runs once. It copies the package and its runtime dependencies
to a fresh `$METAENGINEER_HOME/lib/<version>-<id>` and writes a small `mg` script to
`$METAENGINEER_HOME/bin` that starts it with the Node that ran the install
(or `node` on `PATH` if that one is gone). The npx cache can be cleaned
afterwards; nothing is installed globally. Run the same command with a newer
version to update: the script switches only once the new copy is complete,
so an interrupted install keeps the previous `mg`. One install runs at a
time (`lib/.install.lock`). It never deletes an older copy, because a
server may still run from it. With no server running, `mg install --prune`
removes old copies: it keeps the two newest and the one `mg` runs, and
refuses while a server for this home runs or starts. The server puts
`$METAENGINEER_HOME/bin` first on every worker's `PATH`.

A running server keeps the copy it started from: `mg install` never stops
it and says when it still runs the previous copy. To switch, stop that
server (Ctrl-C, or end its process) and run `mg serve` again.
Add the `export PATH=…` line to your shell profile; use your own
`$METAENGINEER_HOME/bin` if you set one.

A plain `npm install -g <tarball URL>` works too if you prefer a global
install.

## Build from a checkout

```sh
git clone https://github.com/john2408/metaengineer-graph.git
cd metaengineer-graph
npm ci && npm run build
bin/mg serve
```

`bin/mg install` from a checkout writes the same stable `mg`, pointing at the
checkout.

Open the **tokenised URL printed by `mg serve`**, or run `bin/mg open` to
start the server if needed and open the app in your browser. It binds to
`127.0.0.1` on port 4410 by default. Use `--port 4411` for another port or
`--port 0` for a free port. `npm start` (or `PORT=… npm start`) runs the same
server in the foreground. Keep the token private.

`METAENGINEER_HOME` defaults to `~/metaengineer`; set an absolute path before
starting to choose another storage home. For development, `npm run dev`
runs the server with Vite HMR.

## Create a product

Try the finished demo first: run `mg example` (or `bin/mg example` from the
checkout), then select **Bike shop demo** in the app. Or click
**Open the bike-shop example** on the home screen. No agent login is needed
to inspect its completed graph and evidence.

1. Choose **New product**, enter a name, and choose **monorepo** (exactly
   one repository) or **multirepo** (one or more).
2. Add existing git roots by absolute path, or initialise new repos at absent
   or empty paths. Give each a unique kebab-case short name. **Browse…**
   opens the folder browser; you can also type the path.
3. Write product rules: conventions, constraints and review policy. Finish
   the wizard to open the empty canvas.
4. Choose **New session**, say what you are working on, pick **Plan with the
   agent** (or a template) and your agent, then **Start session**.
5. The agent drafts the graph. Review its steps, assignments, review loops
   and human gates before authorising execution.

The app types the quick-button command into a real shell. It does not install
or authenticate agent CLIs. Agents follow the graph and delegate to other
CLIs themselves; the app displays their reported state.

Continue with the [bike-shop walkthrough](../../guides/bike-shop-demo/).
