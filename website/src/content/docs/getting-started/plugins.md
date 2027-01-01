---
title: Agent plugins
description: Install the MetaEngineer Graph skills as a Claude Code, Codex or OpenCode plugin.
---

The plugin gives your agent the MetaEngineer Graph skills (`product-init`,
`graph-create`, `graph-run` and `graph-architecture`) so it can set up a
product and plan, run and link graphs from any folder. The skills drive the
`mg` CLI; the plugin does not include it.

## 1. Install the `mg` CLI

It needs **Node 22.13+ (22.x)** and npm. Install it from the GitHub release
that matches your plugin version (releases after 1.2.0 attach the package;
set `V` to your plugin's version):

```sh
V=1.3.0
npx -y --package "https://github.com/john2408/metaengineer-graph/releases/download/v$V/metaengineer-graph-$V.tgz" mg install
export PATH="$HOME/metaengineer/bin:$PATH"   # $METAENGINEER_HOME/bin
mg --version
```

See [Install and run](../install/) for what `mg install` writes. Or install
from a checkout (needs git as well):

```sh
git clone https://github.com/john2408/metaengineer-graph.git
cd metaengineer-graph && npm ci && npm run build && npm link
mg --help
```

`npm link` puts `mg` on your `PATH`. Keep the checkout: `mg` runs from it.
The skills check for `mg` and ask before installing anything.

## 2. Install the plugin

### Claude Code

In a Claude Code session:

```text
/plugin marketplace add john2408/metaengineer-graph
/plugin install metaengineer-graph@metaengineer-graph
```

Or from a shell: `claude plugin marketplace add john2408/metaengineer-graph`,
then `claude plugin install metaengineer-graph@metaengineer-graph`. Skills
appear as `/metaengineer-graph:product-init` and so on.

### Codex

```sh
codex plugin marketplace add john2408/metaengineer-graph
codex plugin add metaengineer-graph@metaengineer-graph
```

You can also install it from the plugin directory of the Codex app once
the marketplace is added. Ask for `$product-init` to start.

### OpenCode

The plugin needs OpenCode 1.18.29 or newer (the first release that loads
its object entrypoint) or OpenCode 2.x. OpenCode loads plugin files from
`~/.config/opencode/plugins/`. Link the
plugin from your checkout; it registers the checkout's `skills/` folder in
place, so `git pull` updates the skills:

```sh
mkdir -p ~/.config/opencode/plugins
ln -s "$PWD/.opencode/plugins/metaengineer-graph.js" ~/.config/opencode/plugins/
```

Run this in the checkout from step 1, then restart OpenCode.
`opencode debug skill` lists the four skills. Without a plugin, add the
folder to `skills` in `opencode.json` instead. Details are in
[`.opencode/INSTALL.md`](https://github.com/john2408/metaengineer-graph/blob/main/.opencode/INSTALL.md).

## 3. Start

Ask your agent to set up a product. The `product-init` skill runs
`mg product init`. Then run `mg open` in your own shell (not through the
agent: it prints the private startup token), select the product and write
the first graph together.

## For contributors

`plugin.source.json` holds the plugin metadata; the version comes from
`package.json`. `node scripts/sync-plugins.mjs` writes
`.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/marketplace.json` and
`.opencode/plugins/metaengineer-graph.js`; never edit those by hand. CI runs
the script with `--check` and fails when they drift.
