# MetaEngineer Graph — v0 Specification

MetaEngineer Graph is a local, single-process TypeScript app for **graph
engineering**: planning multi-step agent work as a graph with explicit human
decisions, then running it from the agent CLIs you already use (Claude Code,
Codex, OpenCode). The graph is the overview; the action happens in the
terminal. The app never re-renders what the terminal already shows.

This is a fresh start on the `metaengineer-graph` branch. It shares nothing
with the previous MetaEngineer code base.

## Principles

1. **Graph first.** The canvas is the centre of the app. Everything else is a
   side pane.
2. **Terminal for action.** Agents run in a real terminal inside the app. The
   app shows *state* (node status, owner, agent, notes), never transcripts.
3. **Files are the truth.** Products and graphs are plain files (Mermaid +
   JSON). Agents change them through a tiny CLI, `mg`. The app watches the
   files and redraws live.
4. **Humans decide at gates.** A human gate can only be decided in the UI.
   The CLI can open a gate and read its decision, never decide it.
5. **Lightweight.** One Node process, no containers, no database, no
   auth service. Small dependency list. No speculative abstractions.

## User Flow

### 1. Create a product (entry screen)

- Start screen: list existing products (open one) and **New product**.
- New product wizard, three short steps:
  1. **Name** and **pattern**: `monorepo` (exactly one repo) or `multirepo`
     (one or more repos).
  2. **Repos**: for each repo, either *add existing* (absolute local path; must
     be a git repo) or *create new* (path + `git init`). Each repo has a short
     name. Monorepo allows exactly one.
     **Browse…** opens a folder browser with clickable breadcrumbs, Home/Up,
     filtering, folder icons, git badges, and resolved symlink markers. Select a
     folder and choose it; Enter opens the highlighted folder, Backspace goes up
     with an empty filter, and Escape closes. Paths also remain editable.
     Existing folders without a direct `.git` file/directory show a warning and
     disable Continue; an empty short name defaults to the folder's kebab-case
     name. For new repos, browsing chooses the parent and derives
     `<parent>/<short name>` until the path is edited by hand; existing target
     folders show a warning. The browser supports light and dark themes.
     Its read-only `GET /api/fs/dirs?path=<absolute path>` defaults to the user's
     home and shares the API's token/Origin/Host protection. It returns the
     resolved path, parent (null at root), home, current-folder git status, and
     directory entries with name, resolved path, git status and symlink marker.
     Dot folders require `hidden=1`; entries sort case-insensitively and cap at
     500 with `truncated: true`. Relative, unreadable and missing paths return
     clear 400, 403 and 404 errors respectively.
  3. **Rules**: one free-text area (Markdown) for product rules (conventions,
     constraints, review policy). Prefilled with a short template.
- Finishing the wizard creates the product folder and opens the canvas, empty.

### 2. Canvas

Layout: top bar (product name, graph switcher, **New graph**), graph in the
middle, right pane.

- Graph rendered with Mermaid (flowchart), auto-laid out, pan and zoom.
- Node state shown by colour and a small badge: `pending`, `running`,
  `waiting_human`, `done`, `failed`, `skipped`. Owner shown by shape/badge:
  human gate (diamond) vs agent step, plus the agent name (e.g. `claude`,
  `opencode:deepseek`).
- Clicking a node selects it and shows it in the right pane.
- Empty product: centred empty state that says to open the terminal and ask
  an agent, e.g. "create a graph to design a new website".
- Graph switcher: jump between graphs in the product. Architecture graphs
  are listed first and marked.

### 3. Right pane: Graph | Terminal

A toggle at the top of the right pane switches between two views. Both stay
alive while hidden (the terminal session keeps running).

- **Graph pane** (node inspector): for the selected node, its label, kind
  (agent step / human gate), owner, assigned agent and role (implement,
  review, …), status, last note and timestamps, and links (for architecture
  nodes, a link that opens the referenced graph). For a human gate waiting on
  a decision: **Approve** and **Reject** buttons with an optional comment.
  With nothing selected: graph title, description, and a status summary
  (counts per status).
- **Terminal pane**: a real PTY shell (xterm.js in the browser, node-pty on
  the server) opened in the product folder, with `mg` on `PATH`. Quick buttons
  start `claude`, `codex` or `opencode` in the terminal (just types the
  command). If a CLI is not installed, the shell says so; the app does not
  check or install anything. One terminal per product for v0; it survives
  pane switches and page reloads while the server runs.

### 4. Creating graphs with skills

The product folder ships skills that teach any agent CLI how to work with
graphs. The user asks in the terminal ("create a graph to design a new
website") and the agent follows the skill:

1. Interview the user briefly: goal, steps, which steps need a **human
   decision**, which agent does what (e.g. "claude implements, opencode with
   deepseek reviews"), and loops (review fails → back to implement).
2. Write the graph with `mg graph new` / `mg graph write`, then assign owners
   and agents with `mg node set`.
3. Show the result in the canvas and iterate on request.

### 5. Running a graph

The terminal agent works through the graph and reports state with `mg`:
`mg mark <node> running`, `done`, `failed`, with a one-line `--note`. At a
human gate it runs `mg gate open <node>` (status becomes `waiting_human`),
then `mg gate wait <node>`, which blocks until the human decides in the UI
and prints the decision and comment. A rejected gate follows the graph's
reject edge.

Delegating a step to another CLI (e.g. the reviewer) is the terminal agent's
job (it runs `opencode run …` or `codex exec …` itself, as the skill
describes). The app does not launch or supervise agents in v0.

### 6. Multiple graphs and the architecture graph

- **New graph** in the top bar creates an empty graph (title + id) and makes
  it current; the agent can also do it with `mg graph new`.
- When a product has several graphs, the user can ask the agent to create an
  **architecture graph** above them: a graph of kind `architecture` whose
  nodes reference other graphs (`mg node set <node> --links <graph-id>`).
  Clicking such a node in the inspector opens the referenced graph. The
  architecture skill explains how to derive it from the existing graphs
  (`mg graph list`, `mg graph show`).

## Storage

Root: `$METAENGINEER_HOME`, default `~/metaengineer`. One folder per product:

```text
~/metaengineer/<product>/
  product.json           # { name, pattern, repos: [{ name, path }], createdAt }
  AGENTS.md              # rules from the wizard + how to use mg and the skills
  CLAUDE.md              # "@AGENTS.md" so Claude Code reads the same rules
  .claude/skills/<name>/SKILL.md   # same skills, where Claude Code finds them
  skills/<name>/SKILL.md           # skills for Codex/OpenCode (AGENTS.md points here)
  repos/<name> -> <path> # symlinks, so agents can cd into each repo
  graphs/<graph-id>.mmd  # Mermaid flowchart (structure only)
  graphs/<graph-id>.json # { id, title, description, kind: "work"|"architecture",
                         #   nodes: { <nodeId>: { owner: "agent"|"human",
                         #     agent?, role?, status, note?, links?, decision?,
                         #     updatedAt } }, updatedAt }
```

- Mermaid holds structure (nodes, edges, labels). JSON holds state and
  metadata, keyed by Mermaid node id. Nodes present in Mermaid but missing in
  JSON default to `owner: agent`, `status: pending`.
- Gate decisions are stored in the node JSON: `{ decision: "approved" |
  "rejected", comment?, decidedAt }`.
- Writes are atomic (write temp file + rename). IDs are kebab-case and
  validated; no path traversal.

## The `mg` CLI

Runs inside the product folder (or `--product <dir>`; it walks up to find
`product.json`). Plain output by default, `--json` for agents. Exit non-zero
with a clear message on bad input.

```text
mg graph list
mg graph new <id> --title "<title>" [--kind work|architecture] [--description "…"]
mg graph write <id> [--file <path> | stdin]   # replace the Mermaid structure
mg graph show <id>                            # Mermaid + node states
mg graph use <id>                             # set current graph (default for node commands)
mg node set <node> [--graph <id>] [--owner agent|human] [--agent <name>] [--role <role>] [--links <graph-id,...>]
mg mark <node> pending|running|done|failed|skipped [--graph <id>] [--note "…"]
mg gate open <node> [--graph <id>] [--note "…"]
mg gate wait <node> [--graph <id>] [--timeout <seconds>]   # prints decision; exit 0 approved, 3 rejected, 4 timeout
mg status [--graph <id>]
```

- `mg graph write` validates that the input is a Mermaid `flowchart`/`graph`
  with parseable node ids (a light, dependency-free check; full rendering
  errors are shown in the UI).
- There is no CLI command that decides a gate.

## Skills shipped in every product

Short, practical Markdown (each under ~80 lines):

- `graph-create`: interview → write graph → assign owners and agents →
  review with the user. Conventions: human gates as diamonds `{…}`, reject
  edges labelled `rejected`, one implementer and one *different* reviewer per
  change step, human gate before anything irreversible.
- `graph-run`: execution protocol (mark before and after each step, notes are
  one line of evidence, open and wait on gates, never skip a gate, follow
  reject edges, how to delegate a step to another CLI non-interactively).
- `graph-architecture`: build an architecture graph over existing graphs.

## Server and UI

- One Node server (TypeScript, run with `tsx` in dev, compiled for `start`):
  serves the built Vite/React front end, a small JSON API, and one WebSocket
  for live updates (file-watch events) and the terminal stream.
- Binds to `127.0.0.1` only. Because the terminal is remote code execution by
  design: generate a random token at startup, print the URL with it, require
  it on every API and WebSocket request, and reject WebSocket connections
  whose `Origin` is not the app's own.
- Agent API: `/api/agent/<product>/<action>` accepts only a server-issued
  capability (`Authorization: Bearer mgc_…`), never the startup token, a
  cookie or a browser `Origin`; a capability authorises no other route. Each
  action is one op checked against the capability (`status` read, `mark` and
  `evidence` node.update, `heartbeat`, `report` self.report on the caller's
  own ledger row); the graph is always the capability's run graph. Errors are
  `{ error, code }` and never echo a token. With `MG_CAPABILITY` or
  `MG_CAPABILITY_FILE` set, `mg` runs API-only: those commands go to the
  server (`MG_SERVER`, which must be `http://127.0.0.1:<port>`, else the
  running server) and every other command is refused.
- Hierarchy (slice 10): `spawn` (op `agent.spawn.<role>`, `mg agent spawn`)
  only queues an `agents` row (`origin` 'spawn') below the caller: master →
  the run's one orchestrator → children → workers; budgets are carved from
  the parent's remainder. The server launches queued rows **only while the
  run graph's autonomy is on** (the UI turns it on), rechecked right before
  each spawn. A launcher claims a row atomically (`starting`, `claimed_by`)
  and counts the graph's autonomy `parallel` slots (shared with swarm
  workers) in the same ledger transaction. Every turn's tokens count against
  the graph's autonomy budget, the one the supervisor enforces. Each turn gets
  a fresh capability passed only in the process environment (`MG_CAPABILITY`,
  with `MG_SERVER`, set after the `MG_*` strip) and revoked when the turn
  ends; no token is written under the product. Harnesses that cannot reach
  127.0.0.1 get none. Hierarchy agents are always sandboxed; an unsandboxed
  process of the same user could read another process's environment, which
  is detected, not prevented. Workers run in their own git worktree;
  orchestrators and children (only `canOrchestrate` harnesses, orchestrator
  launch class) run headless turns from a scratch folder, relaunched on new
  events with a debounce, up to `maxTurns`. After a restart, running turns
  with a live pid are adopted with their deadline; dead ones are ended.
  product.json `orchestration` (`maxTurns` 40, `debounceSeconds` 30,
  `idleMinutes` 10) overrides the defaults.
- Child orchestrators (slice 11, D8): a child is spawned only from a fixed
  child template (`templates/child/<id>.json`, built-in ids cannot be
  shadowed by `<product>/templates/child/`) over items of an agent-owned,
  unfinished swarm node of the run graph (`mg agent spawn --role child
  --template implement-review-verify --node <n> --items a,b`). Its sub-graph
  `<graph>-child-<agent hex>` (one `implement → review → verify` chain per
  item) is an ordinary `.mmd` + `.json` graph with a `parent` link (graph,
  node, run, agent, template, items, budget); the parent node lists it in
  `links`, and its structure cannot be rewritten. Core spawn refuses a
  child without a template, the launcher fails a child row without its
  sub-graph, and autonomy cannot be turned on or off on a sub-graph (it
  inherits the run graph's). An item belongs to one
  live or finished child at a time. The child is a row of the same run, so
  it launches only while the run graph's autonomy is on, and its budget is
  carved from the orchestrator's remainder. A child's `status`, `mark` and
  `evidence` default to its own sub-graph (the only other graph it may name
  is the run graph). Each supervisor tick rolls children up to the parent
  node: each terminal state (done, failed, or blocked: the child ended with
  an unfinished sub-graph) is recorded once as evidence linking
  `graphs/<sub-graph>.mmd`; the node is marked failed when a child failed and
  done when all linked children are done and cover all of its items. Trigger
  rule: on a ready swarm node (all predecessors done), more than
  `childAfter` (3) items not picked up, or items released by an approved gate
  not picked up within `childAfterMinutes` (5) (product.json
  `orchestration`); the orchestrator's `status` lists the triggers and a
  firing trigger wakes its next turn. `mg graph children <graph>` lists the
  linked children read-only.
- Default port 4410 (`PORT` to override). `npm run dev` (server + Vite with
  HMR) and `npm start` (built).
- Front end: React + Vite + Mermaid + xterm.js. Plain CSS. Calm, minimal UI:
  one primary action per screen, short copy, no dashboards or metric tiles.

### Look and feel (required from v0)

- **Polished, not a prototype.** A small design system in CSS custom
  properties (`:root` tokens): neutral surface scale, one accent colour,
  status colours, 4-px spacing scale, radius, shadow and type scale. One
  typeface for UI (system UI stack or Inter) and one monospace for terminal
  and ids.
- **Light and dark mode** from the first screen: follows
  `prefers-color-scheme` by default, with a toggle (system / light / dark) in
  the top bar, remembered in `localStorage`. Every surface uses tokens; no
  hard-coded colours.
- **Theme reaches everything:** Mermaid uses a theme generated from the same
  tokens (re-rendered on theme change), node status colours stay readable in
  both modes, and xterm.js gets a matching light and dark palette.
- Details: generous whitespace, subtle borders instead of heavy boxes, clear
  hover and focus states (visible keyboard focus), smooth but short
  transitions (≤150 ms, disabled under `prefers-reduced-motion`), consistent
  icon set (inline SVG, no icon font), empty states with one sentence and one
  action.

## Out of scope for v0

Launching agents outside autonomous work, transcripts, multiple
terminals, editing graphs by hand on the canvas, auth/users, remote access,
cloud sync, containers, a database, telemetry.

## Acceptance

1. `npm install && npm run dev`, open the printed URL, create a multirepo
   product with one existing repo and one new repo, write rules, land on an
   empty canvas.
2. In the terminal pane run `mg graph new website --title "New website"` and
   `mg graph write website` with a 5-node flowchart including one human gate;
   the canvas shows it without a reload.
3. `mg mark` changes colours live; `mg gate open` shows Approve/Reject in the
   inspector; approving makes a waiting `mg gate wait` exit 0.
4. Create a second graph, then an architecture graph linking both; jump
   between graphs via the switcher and via architecture-node links.
5. Switching right pane to Graph and back keeps the terminal session.
6. Checks pass: `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`,
   `npm audit --omit=dev --audit-level=high`.

## v0.2 — Sessions, graph renderer, visual refresh

### Terminal sessions ↔ graphs

- The Terminal pane has **tabs**, one per session, and a **+ New terminal**
  button. A new terminal asks for one thing: start a **new graph** (title) or
  attach to an **existing graph**. Every session belongs to exactly one graph;
  a graph can have several sessions.
- The PTY starts in the product folder with `MG_GRAPH=<graph-id>` and
  `MG_SESSION=<session-id>` in its environment. `mg` uses `MG_GRAPH` as the
  default graph (before `.current-graph`), so agents in different terminals
  never fight over a shared "current graph".
- Selecting a terminal tab switches the canvas to its graph; switching graphs
  in the top bar selects that graph's most recent session (if any). The tab
  label is the graph title plus the harness running in it (shell, claude,
  codex, opencode), detected from the PTY's foreground process name when
  available, else the last quick button pressed.
- `mg mark`/`mg gate open` record `MG_SESSION`, so the canvas shows **which
  session is at which node** (agent marker, see below) and the inspector
  lists a node's history.
- Sessions survive page reloads while the server runs. After a server
  restart, sessions are listed as `exited` with their saved scrollback (read
  only) and a **Reopen** action that starts a new shell for the same graph.
  Closing a tab ends the PTY after confirmation.

### Storage additions (files stay the source of truth; no database)

```text
sessions/<session-id>.json   # { id, graphId, title, harness, createdAt, lastActiveAt, state: "live"|"exited" }
sessions/<session-id>.log    # PTY scrollback, capped at 1 MB (oldest bytes dropped)
graphs/<graph-id>.events.jsonl  # append-only: { ts, session?, node, type: "mark"|"gate_open"|"decision"|"node_set", status?, note?, by }
```

- Every read-modify-write of `graphs/<id>.json` takes a per-graph lock file
  (`graphs/.<id>.lock`, created with O_EXCL, stale after 10 s) so concurrent
  `mg` calls from several terminals never lose an update.
- SQLite is deliberately deferred until we need cross-run history or
  analytics.

### Graph renderer (replaces Mermaid rendering)

Mermaid stays the *file format*. The app parses it (flowchart/graph,
`TB/TD/LR`, node shapes `[ ]`, `( )`, `([ ])`, `{ }`, `(( ))`, edges `-->`,
`---`, `-.->`, `==>`, labels `-->|x|` and `-- x -->`, `subgraph … end`,
ignoring `classDef/class/style/click`) and draws its own SVG. Layout with
`@dagrejs/dagre`, **top-to-bottom by default** regardless of the file's
direction (a toggle allows left-to-right). Remove the `mermaid` dependency.

Visual language (tokens; dark values in parentheses):

- Canvas: dotted grid background (dots `#e9ecf1` / `#1d222b`, 18 px).
- Agent step: rounded rect (radius 8), fill `#ffffff` (`#1f242e`), stroke
  `#9aa5b6` (`#5c6779`) 1.4 px. Inside: node id top-left (small, muted,
  monospace), owner/harness top-right coloured by harness, label centred
  (wrapped, max ~3 lines).
- Human gate: hexagon (flat top/bottom, pointed left/right), fill `#f3f0ff`
  (`#241f3a`), stroke `#7c6bd6` (`#9a8cf0`), owner text "👤 human".
- Status colours (fill / stroke): running = visited `#e7f0ff` / `#4a7fd6`
  (`#1c2a44` / `#6c9cf0`); waiting_human = pending `#fff4d6` / `#d99a00`,
  stroke 2.4 px (`#3a2f12` / `#f0b429`); done = approved `#e3f6ea` /
  `#2e9d5b` (`#15301f` / `#4cc27b`); failed or rejected = `#fde7e7` /
  `#d64545` (`#3a1a1a` / `#f06b6b`); skipped = dashed stroke, 50 % opacity.
- Harness colours: claude `#d9773c`, codex `#2e9d5b`, opencode `#4a7fd6`,
  other `#8a5cd6`. `opencode:deepseek` → harness opencode, model deepseek
  (shown as "opencode · deepseek").
- Edges: smooth cubic curves, stroke `#9aa5b6` at 70 % opacity, arrowheads;
  labels in small rounded pills (panel fill, line stroke, muted 600-weight
  text). Back edges (loops such as `rejected`) route around the side so they
  never cross nodes. Edges a session has traversed are **hot**: accent
  `#4a7fd6`, 2.6 px, full opacity.
- Highlight: the node a session is on gets a soft pulsing ring (accent, or
  amber when waiting on a human); hovering or selecting a node highlights it
  and its incident edges and dims the rest to 35 %.
- Agent markers: a small filled circle at the node's top-left edge per live
  session on that node, coloured by harness, with the harness initial (C, X
  for codex, O, ?), animating along the edge when the session moves.
- Subgraphs: dashed rounded rectangle with a small muted title.
- **Legend**, top-left of the canvas, compact and collapsible: shapes (agent
  step, human gate), status swatches, and the harnesses **used in this
  graph** with their colour and initial plus, per harness, which nodes it
  owns as implementer or reviewer (e.g. "claude · implements 4", "codex ·
  reviews 2", "👤 human · 2 gates").
- Pan (drag), zoom (wheel/pinch and +/− buttons), "fit" on load and on
  graph switch; zoom level persists per graph in localStorage.

### Visual refresh of the app chrome

Professional, calm, light-first: a mixture of light blues and cool grays
rather than flat white (e.g. app background `#f3f6fa`, panels `#ffffff` with
a hairline `#dfe6ee`, top bar a very light blue-gray gradient, accent blue
`#3b6fd8`, secondary surfaces `#eaf0f7`). Rounded corners throughout
(8–12 px for panels and cards, full pills for chips), soft layered shadows,
consistent 8-px rhythm, clear typographic hierarchy. Dark mode keeps the same
structure with deep blue-grays. The graph tokens above stay as specified.

## v0.3 — Product layout and evidence-based gates

> **Graph-driven product development: humans own the decisions and approve
> on evidence; agents generate and review the code.**

### Layout (approved design)

Base: **Studio** (`design/mockups/studio-b.html`), with the **left rail from
Workbench** (`design/mockups/workbench-a.html`). Screenshots of both, light
and dark, are next to them. Match the Studio look closely: full-bleed dotted
canvas, floating translucent rounded panels, soft node cards with
avatar-style harness badges, large graph title with a segmented progress
bar, phase labels beside the graph, "who is working here" annotations, a
compact one-line legend at the bottom-left, zoom/fit bottom-right, the right
pane as a floating sheet (Overview | Terminal), and a **"Needs you"** card
for every gate waiting on a human.

Left rail (from Workbench), top to bottom:
1. **Architecture**: the product's architecture graph (or "Create
   architecture graph" hint when none exists).
2. **Graphs**: every work graph with a mini progress bar and "n of m
   complete"; the current one highlighted. "+ New session" at the end: the
   single entry point that creates the graph (template, plan with the agent
   or an existing graph), the optional worktree and the agent.
3. **Terminal sessions**: each session with harness avatar, title, what it
   is doing ("Working · build-home", "Idle", "Exited"), live dot; click
   focuses that session's terminal and its graph. Compact rows, smaller type.
4. A one-line summary: "1 running · 1 decision needs you".

The rail is resizable by dragging its right edge (keyboard: arrow keys; double-click
resets); the width is remembered per browser.

The rail is collapsible to icons. The top bar becomes slim (product, theme,
connection); the graph switcher moves into the rail.

### Data the design needs

- **Step description**: `mg node set <node> --description "…"` (one or two
  sentences), shown in the inspector under the title.
- **Phases**: Mermaid `subgraph <id> [Title] … end` blocks become phase
  labels beside the graph ("01 / DEFINE"), numbered in order.
- **Evidence**: `mg evidence <node> "<summary>" [--link <url-or-path>]
  [--ok | --fail] [--graph <id>]` appends an evidence item `{ ts, session?,
  summary, link?, ok? }` to the node (JSON) and an `evidence` event to the
  events log. The inspector lists a node's evidence; a gate's "Needs you"
  card shows the evidence of the gate and of the nodes feeding into it
  (✓/✗, summary, link, who, when) above Approve / Reject. Skills require
  agents to attach evidence before opening a gate.
- **Working-here annotations** and the rail's session activity come from
  session events (last mark per session).

## v0.4 — Files tab and resizable sheet

- **Files** becomes the third tab of the right sheet (Overview | Terminal |
  Files): a lazy file tree of the product folder (including `repos/<name>`
  links into the registered repos) with a filter box, and a viewer. Markdown
  renders (GitHub-flavoured: headings, lists, tables, code blocks, task
  lists) with a Rendered / Source toggle; other text files show as
  monospaced source with line numbers; binary files and files over 1 MB show
  a short notice instead. The viewer header shows the path, size and
  modified time, and live-reloads when the file changes.
- Evidence links and any `path` in notes that resolve to a file inside the
  product open in the Files tab. External URLs open in a new browser tab.
- Read-only and restricted: `GET /api/products/<id>/files?path=` (directory
  listing) and `/files/content?path=` (file), token-protected like the rest of
  the API. Paths must resolve (after symlinks) inside the product folder or
  one of its registered repos; anything else is 403. `.git/` and
  `node_modules/` are hidden from the tree. Rendered Markdown is sanitised
  (no scripts, no event handlers, no remote images by default); links in
  rendered Markdown follow the same rules as evidence links.
- **Resizable sheet:** hovering the sheet's left edge shows a drag handle;
  drag to resize between 360 px and 70 % of the window; double-click toggles
  narrow (default) and wide (55 %). Opening a file widens the sheet to at
  least 55 % once. The width persists in localStorage.
- The graph is laid out in the canvas area **not covered by the sheet**:
  width-fit and centring use that visible area, so a wider sheet moves the
  graph left, toward the rail. The legend and zoom controls stay within the
  visible area too.

## v0.5 — Terminal continuity

- Exited terminals have one **Saved scrollback · Exited · read only** bar
  with **Reopen**. The terminal fits the remaining space, including on
  resize; replay starts at the bottom and its final line stays reachable.
- Reopen creates a live session for the same graph, copies its title and
  resumes its harness: `claude --continue`, `codex resume --last`, or
  `opencode --continue`. Shell sessions start a plain shell. The old session
  records its replacement and leaves the session list; its saved log remains.
- A UI gate decision sends each live agent foreground process on that graph
  one line followed by Enter: `Gate <node> was <approved|rejected> in
  MetaEngineer Graph. Run: mg gate wait <node> --json, then continue the graph.`
  Match foreground names conservatively (`node` or the native CLI's bare
  version title only for a known Claude session); never send to shells or
  unknown processes. Human comments
  stay in the decision JSON, never in injected text. Record a `gate-notified`
  history event per notified session.
- Agents wait with `mg gate wait <node> --json --timeout 540`. On exit 4,
  stop, tell the user the gate is still open, and end the turn. The app
  messages the live agent session when the human decides. After server
  restart, persisted live sessions become exited and offer Reopen.

## v0.6 — Needs you in the Terminal tab

- Above the active terminal, show a compact **Needs you** bar for its
  session's graph (`session.graphId`), independently of the canvas. Show the
  first waiting human gate in graph order, with **1 of N** and Previous / Next
  controls when several gates are waiting.
- Start collapsed: gate title and id, **Approve**, **Reject**, and **Details**.
  Details shows the latest gate note, the same gate and incoming-step evidence
  as Overview, and an optional comment. File links open Files. Remember the
  expanded state in localStorage; unavailable storage is harmless.
- Rejecting without a comment expands Details, focuses the comment box and
  hints **Tell the agent what to change**. A second explicit Reject accepts
  an empty comment. Decisions use the existing UI API for the session's graph;
  terminal input never decides gates. Refresh removes the decided gate and
  shows **Approved — the agent has been notified** (or **Rejected — …**)
  inline for about four seconds. The decision response lists the notified
  sessions; when it is empty (a shell or another tool in the foreground) the
  text is **Approved — no agent was running to notify**.
- Use the Studio surfaces and amber accent in both themes, named keyboard
  controls, and shared NeedsYou / EvidenceList rendering. The terminal refits
  its remaining height as the bar changes, keeping its last line visible when
  following output. No server changes or new dependencies.

## Sessions, templates and worktrees

- **New session** in the left pane asks for a required title, a blank / template /
  existing graph, a repository (default first), **Create worktree**, and an optional
  harness. Templates group by source and show descriptions.
- A template is `<id>.mmd` plus `<id>.template.json`: `{ title, description,
  worktree: true, branchPrefix?: string, prompt?: string }`. Sources merge by id:
  shipped `templates/`, product `templates/`, then linked repos’ `graph-templates/`
  in product order. A linked repo's templates are read from its default branch
  (`origin/<default>` after a fetch at most every 2 minutes; the cached ref
  offline), with working-tree-only templates added; committed ids always win.
  The picker and the empty start page list repo templates first. IDs and paths
  are validated; symlinks inside template sources (including committed ones)
  are rejected. Built-ins: quick-task, bug-fix, feature, with independent reviews,
  human gates and rejection loops. Instantiation creates `<template>-<slug>` (numeric
  suffix on collision), session title, template description and fresh pending state;
  Mermaid diamonds become human owners.
- Overview **Save as template** and `mg template save <graph> [--id <id>]
  [--to product|repo:<name>]` save structure and metadata with `worktree: true`.
  `mg template list` lists merged templates with source labels.
- Worktrees use `<repo>/.worktrees/<slug>`, lowercase ASCII slugs up to 48 characters,
  numeric suffixes for existing paths, and `<branchPrefix><slug>` (`work/` by default).
  A taken folder or branch name is numbered (-2, -3…). Base comes from origin/HEAD, else current branch;
  a short best-effort fetch precedes choosing the cached origin ref or local branch.
  Empty repos need an initial commit. Ignore through git’s local `info/exclude` only.
- Sessions persist `worktree?: { repo, path, branch, base }`. Their PTY cwd is that
  worktree, otherwise the product. Reopen preserves it. `MG_PRODUCT` carries the
  product directory so `mg` works from any worktree; explicit `--product` and a
  containing product take priority. The rail, session item and terminal show a
  worktree icon and branch.
- Prompts expand `{{graph}}`, `{{product}}`, `{{worktree}}` (cwd), `{{branch}}`
  (empty without a worktree), `{{title}}`. Only an explicitly selected harness
  receives a prompt, after its foreground process is detected; Enter is sent
  separately. No prompt means no input beyond the harness command.
- Exited sessions offer **Remove worktree**. Dirty files or HEAD commits absent
  from base and all cached remote refs block removal unless force is explicitly
  checked in the dialog. Live sessions sharing the worktree block removal even
  with force. Removal keeps branches, clears the saved worktree and records a
  `worktree-removed` graph event.
- Token/Origin/Host protection covers `GET /api/products/:product/templates`,
  `POST /api/products/:product/graphs/:graph/template` and
  `POST /api/products/:product/sessions/:session/remove-worktree` (`{ force?: boolean }`).

### Graph as the basis of every agent session (v1.2)

- Each session stores `startPrompt` (template prompt or default) and
  `promptSent`, and writes the prompt to `sessions/<id>.prompt`
  (`MG_PROMPT_FILE`) while unsent. The app never types into a terminal on its
  own.
- Session terminals get `MG_SESSION_RULE` (one line), `MG_CODEX_INSTRUCTIONS`
  (TOML string) and `bin/agents` first on `PATH`; zsh starts with
  `ZDOTDIR=bin/shell/zsh` (loads the user's `.zshenv`/`.zshrc`, then re-prepends
  the wrappers), bash with `--rcfile bin/shell/bash/rc`.
- Wrappers exec the real CLI (found on `PATH` past any copy or symlink of the
  wrapper; empty entries mean `.`; no globbing) with
  `claude --append-system-prompt` / `codex -c developer_instructions=…`, skipping
  `claude -p/--print` and management subcommands, and `codex exec|review|…`
  (option values and `--` are parsed). A plain start (no arguments) atomically
  claims the prompt file and passes it as the first message; the app then
  records `promptSent`. Reopen keeps both and removes the old prompt file.
- `POST /api/products/:p/sessions/:id/prompt` types the instructions into an
  agent in the foreground (exact CLI name or Claude's version title), one send
  at a time, reporting failures; the terminal bar shows **Send graph
  instructions** / **Resend graph**.

### Autonomous mode

The work graph Overview has an Autonomous mode switch and four budget fields;
the title chip shows usage and Stop, and the rail shows running agents and stuck
workers (click to select the first stuck worker's node). Under
`/api/products/:p/graphs/:g`, `GET /work` returns `{ autonomy, work }`, filling in
default autonomy for older graphs. Work rows expose only `id`, `node`, `item`,
`round`, `kind`, `harness`, `sandboxed`, `result`, `reason`, `createdAt`, `startedAt`,
`finishedAt`, `stuckAt`, `minutes`, `tokens`, and `stopRequested`; launch tokens,
briefs, paths and process internals are excluded. `POST /work/:id/stop` calls the
locked `requestStop` path and returns that safe row. `POST /autonomy/stop` turns
autonomy off with reason "Stopped in the app" and `by: 'ui'`, then calls `stopAll`
and returns `{ autonomy, work }` with all safe rows. It stops live work even if
already off; running rows may retain `running` with `stopRequested` until exit
is reconciled. Both stop POSTs require an empty JSON object. These routes retain
the startup-token and Origin checks. Ordinary switch-off uses the existing
`POST /autonomy` with `{ on: false }` and lets running workers finish. Switching
on uses `{ on: true, budget }`; the server validates known budget keys and positive
integer limits, returning 400 errors inline beside the switch. Unknown token
usage is never displayed as zero; partially known totals are lower bounds.

- A graph may carry an optional `autonomy` state (switch, budgets, usage); absent means off.
- Only the authenticated UI API enables it; `mg autonomy show` reads it and `mg autonomy off --reason "…"` stops it.
- Budgets and usage are stored in JSON; pure helpers calculate usage and threshold crossings.
- Graph-wide autonomy and stop events omit `node`; node history and session activity stay separate.
- Structure changes through `mg graph write` and owner changes through `mg node set` are refused while autonomy is on.
- Every 30 seconds, and on CLI show, a hand edit (autonomy on without its UI event; a node status, gate decision or gate owner without its event) stops autonomy with an unexpected-change reason.
The server launches workers only from registered `work/<graph>/` rows while
that graph's autonomy is on and it has parallel budget available. Each worker
runs in its own worktree under a detached shim that enforces the time limit,
stops the whole harness process group before committing code changes, and writes
a tokened exit file; the launcher applies evidence and usage once. Humans still
decide every gate. `mg work list|stop|check` inspects, stops or reconciles work; it never launches it.

The supervisor runs on each launcher tick and immediately at server startup.
`mg work check [--graph <id>] [--json]` runs the same pass for the current product
(or one graph) while the app is closed, including tamper checks. It is refused
under `MG_WORK`. Stuck means no log output for ten minutes: it is reported once,
shown by `work list`, and cleared when output resumes; silence never causes a stop.
Verified orphan holder groups are stopped with TERM then KILL after grace, including
holders recorded on already terminal rows. Checkout holders whose recorded launcher
owner is gone are killed; their marks clear only when both the holder and every
snapshot group member are gone. A dead holder with surviving members is reported
once and left alone because group ownership is unproven. Recorded worktrees are reused.
Every worker signal rechecks pid, OS start time, non-zombie state and (for holder
or checkout groups) leadership with synchronous per-pid `ps` immediately before
signalling (one-second timeout). Failed checks never authorize signals. An empty
recorded start time cannot authorize a signal; a successful snapshot showing
neither the holder pid nor any group member can still prove that holder gone.

Worker and checkout holders wait for “go” on fd 3 until their identity is durable.
An unavailable holder start time aborts that unreaped child before any command runs;
parent death before “go” makes the holder exit by itself. Workers also sample the
holder's descendant tree asynchronously every 500 ms, skipping a tick while a sample
is in flight, and take an extra fresh sample on the holder's harness-exit report
before starting shutdown. The shim alone writes escaped groups and member identities
to the pid file while it is alive or its liveness is unknown. The supervisor uses
its fresh walk only in memory until a fresh per-pid check proves the shim gone;
then it rereads and merges the latest pid file under the graph lock before writing.
Stops union a fresh walk with that history
and kill escaped groups before the holder group. An escaped group may be signalled
through a freshly verified member, which pins its group id even after reparenting.
No verified member means no signal; surviving members still prevent completion.
The shim polls for escaped-group disappearance before committing. Tracking is capped
at 64 groups; overflow records an error and refuses commit/terminal reconciliation
rather than silently dropping ownership history. Residual risk: a process that
leaves the harness's group AND whose parent exits within one sampling interval
is not tracked; OS-level containment is the harness sandbox's job. Sampling narrows
this window but cannot provide containment without OS support.

Lost runs become stopped (failed if already a retry), with one queued retry in the
same round only while autonomy is on and the graph is not archived. The retry row
is saved before the terminal row. A durable accounting evidence marker counts each
lost run as one worker and one run with unknown tokens, without claiming a worker
report. Exit evidence, counters, terminal events and retry events are applied once
under the graph lock, including recovery between writes. Invalid or mismatched exit
files are reported in the lost-run reason once all recorded processes are gone.
A launch failure before the row became running writes only a terminal event and row:
nothing ran, so no evidence or usage is recorded. The supervisor repairs an event
whose row write was interrupted. Failures after the durable running write persist
a tokened failure exit and use the same exit finalizer as the supervisor: evidence
and counters together first, one terminal event, then the terminal row. A restart
replays that exit without duplicating evidence, events or usage.
A pid file with a different launch token is reported once and leaves the row
running, without signals or terminal transitions. Only a running row with no pid
file at all and no recorded identity uses a two-minute startup window; the shim
rereads the row before starting its holder.
The supervisor never deletes worktrees, branches, rows, pid files, logs or exits.

Run minutes accrue wall time since autonomy was switched on, including planning,
periods with no work rows, and server downtime. Accrual pauses while any human-owned
node is `waiting_human` (an open gate awaiting a decision). Every pass advances the
autonomy accounting cursor, including while paused, and saves it together with
used minutes so repeated passes and restarts cannot double charge.
At the run-minute or token limit, autonomy switches off without killing running
workers. Budget events report 50/80/100 percent once per autonomy period. Duplicate
live rows are reported once; the launcher only starts the oldest by createdAt, then
id. Products without a work directory need no migration.

#### Swarm

An agent-owned node may have `swarm: { items, harnesses, reviewer?, max,
branchPrefix, repo? }`. Configure it with `mg node set <node> --swarm
--items file:<relative-path> --harnesses fake [--reviewer r] [--max 3]
[--branch-prefix swarm/<node>/] [--repo name]`; remove it with `--no-swarm`.
Queued or running work prevents changing or removing the configuration. Files
stay inside the product, without symlink traversal. Inbox sources arrive later.
The JSON items array contains at most 100 unique `{ id, title, brief, paths? }`
objects. Harnesses are assigned by the item's file index, round-robin.

- `mg swarm start <node>` queues round 1 only for items without any implement
  row. Repeating start skips existing items, including those in later rounds.
  The items file may change after start: newly added items get round-1 rows on
  the next start; existing items are never re-queued. Removing an item preserves
  its rows and it still appears in collect.
- `mg swarm redo <node> --items a,b [--note "…"]` queues the next round only for
  the named finished items. A duplicate, unknown, unstarted or unfinished item
  refuses the entire batch. Notes are limited to 16,384 characters.
- `mg swarm wait <node> [--timeout <seconds>]` polls once per second: exit **0**
  when every current row delivered, **5** when all finished but any failed or
  stopped, **4** on timeout, **1** for an error (including no started items).
- `mg swarm collect <node>` reads current rows, branches, worktrees, commits,
  summaries and usage. It writes nothing and never reapplies evidence or usage.
  Unknown token runs remain explicit. All commands support `--graph` and `--json`.

A row belongs to node N and item I only when its node is N, item is I, and kind
is `implement`. Its current round is the highest round among those rows; no rows
means no round yet. The current row is the latest by `createdAt`, then id, in
that round; a supervisor's same-round `retryOf` supersedes the lost row. An item
is finished when its current row is delivered, failed or stopped and **none** of
its rows in any round is queued or running. Wait and completion notices consider
all items with rows, including items subsequently removed from the file.

The existing launcher is the only spawn path. It checks both the graph's
parallel budget and the node's `swarm.max` under the spawn lock. Start and redo
queue even with autonomy off; the launcher starts them when autonomous mode is on.
Workers cannot run start, redo or node set. A finished swarm can wake a live lead
agent using the gate notification foreground rules; a `swarm-notified` event
claims the node plus sorted current-row ids under the graph lock before sending
outside the lock, so a restart does not repeat it. No eligible recipient means
no claim and a later tick retries; a crash after the claim may lose the notice.

**Phase A:** swarm commands never merge, open, decide or wait on a gate. The lead
collects the branches and uses the graph's existing human gate (evidence and
Approve/Reject in the UI) before an ordinary merge. Per-item review, join records,
`mg merge` and inbox items are later slices. `npm run demo:swarm` demonstrates
three offline fake workers and stops at this human gate. After `npm ci`, it can
run from sources with `tsx`; `npm run build` is optional. The demo uses the built
server and CLI when both are available and needs no UI build.
