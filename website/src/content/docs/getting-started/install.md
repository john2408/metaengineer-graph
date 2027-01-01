---
title: Install and run
description: Build MetaEngineer Graph locally and create your first product.
---

## Requirements

- **Node 22.13+ (22.x)**, npm and git.
- At least one of `claude`, `codex` or `opencode`, installed and logged in
  separately. The demo uses both Claude and Codex.
- On Linux, Python 3, make and a C++ compiler for node-pty’s source build.
  On macOS the install script prepares the shipped prebuilt helper.

## Build and start

```sh
git clone https://github.com/john2408/metaengineer-graph.git
cd metaengineer-graph
npm ci && npm run build
bin/mg serve
```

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
