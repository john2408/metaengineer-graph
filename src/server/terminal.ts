import { parseProcesses, descendantGroups } from '../core/processes.js';
export { parseProcesses, descendantGroups } from '../core/processes.js';
import * as pty from 'node-pty';
import { withGraphLock } from '../core/lock.js';
import { assertNoLiveWork, assertNoLiveWorktree } from '../core/work.js';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  getTemplate,
  instantiateTemplate,
  defaultPrompt,
  graphRule,
  templatePrompt,
  terminalSafe,
} from '../core/templates.js';
import {
  createWorktree,
  removeWorktree,
  removeWorktreePreflight,
  worktreeCwd,
} from '../core/worktrees.js';
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { listProducts, productDir, readProduct } from '../core/products.js';
import {
  appendEvent,
  createGraph,
  readEvents,
  readGraph,
  deleteGraph as removeGraph,
  setGraphArchived,
} from '../core/graphs.js';
import {
  gateNotification,
  reviewRejectedNotification,
  swarmNotification,
  resumeCommand,
  shouldNotifyGate,
  terminalEnv,
  type SwarmRejection,
} from './terminalPolicy.js';
import {
  atomicWrite,
  isMissing,
  readJson,
  safePath,
  text,
  validateId,
  writeJson,
} from '../core/files.js';
import type {
  Decision,
  GraphEvent,
  SessionInput,
  SessionWithActivity,
  TerminalSession,
} from '../core/types.js';

export const SCROLLBACK_LIMIT = 1024 * 1024;
export function appendScrollback(path: string, data: Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, data, { mode: 0o600 });
  if (statSync(path).size > SCROLLBACK_LIMIT) {
    let tail = readFileSync(path).subarray(-SCROLLBACK_LIMIT);
    // Avoid beginning a replay in the middle of a UTF-8 character.
    let start = 0;
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
    tail = tail.subarray(start);
    atomicWrite(path, tail.toString('utf8'));
  }
}
type Active = {
  meta: TerminalSession;
  product: string;
  process?: pty.IPty;
  clients: Set<WebSocket>;
  dirty?: boolean;
  /** A manual send is in flight; further clicks are ignored meanwhile. */
  sending?: boolean;
  /** Deleted: late PTY output or exit must not write its files back. */
  deleted?: boolean;
  /** Signalled to stop; its process has not confirmed exit yet. */
  exitPending?: boolean;
  /** The PTY's process group (node-pty starts a new session per terminal). */
  pgid?: number;
  /** Every process group seen in this terminal: shells put jobs in their own. */
  groups?: Set<number>;
};
const binDir = fileURLToPath(new URL('../../bin/', import.meta.url));
// claude/codex wrappers that start the real CLI with the session's graph rule.
const agentsDir = fileURLToPath(new URL('../../bin/agents', import.meta.url));
const masterHook = fileURLToPath(
  new URL('../../bin/hooks/mg-master-pretooluse', import.meta.url),
);
/** Every tool the master hook decides on (README shows the same matcher). */
export const MASTER_HOOK_MATCHER =
  'Bash|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|Glob|Task|Agent|Workflow';
/**
 * Claude Code settings that register the master's PreToolUse hook. Every
 * session terminal gets them as MG_CLAUDE_SETTINGS; bin/agents/claude passes
 * them (one --settings, merged with the user's) only in a master session,
 * MG_MASTER=1, which the master launch sets (slices 9b, 10).
 */
export function masterHookSettings(hook = masterHook) {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: MASTER_HOOK_MATCHER,
          hooks: [{ type: 'command', command: hook }],
        },
      ],
    },
  };
}
const shellDir = fileURLToPath(new URL('../../bin/shell/', import.meta.url));
/**
 * Shell startup that keeps the agent wrappers first on PATH even after the
 * user's own startup files run (they often prepend folders). zsh uses a
 * ZDOTDIR that loads the user's files first; bash an --rcfile that does.
 */
export function shellLaunch(shell: string, env: NodeJS.ProcessEnv) {
  const name = shell.split('/').at(-1) ?? '';
  if (name === 'zsh')
    return {
      args: [] as string[],
      env: {
        ZDOTDIR: `${shellDir}zsh`,
        MG_USER_ZDOTDIR: env.ZDOTDIR || env.HOME || '',
      },
    };
  if (name === 'bash')
    return { args: ['--rcfile', `${shellDir}bash/rc`], env: {} };
  return { args: [] as string[], env: {} };
}
/** A TOML basic string, for `codex -c developer_instructions=...`. */
function tomlString(value: string) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
function send(ws: WebSocket, value: unknown) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
}
export function detectHarness(processName = '', fallback: string) {
  const name = processName.split('/').at(-1)?.toLowerCase() ?? '';
  return (
    ['claude', 'codex', 'opencode'].find((h) => name.includes(h)) ??
    (/(^|\s)(ba|z|fi|da|k|c)?sh$/.test(name) ? 'shell' : fallback)
  );
}
const PS_ARGS = ['-A', '-o', 'pid=,ppid=,pgid='];
type Groups = { pgid?: number; groups?: Set<number>; exitPending?: boolean };
/** Remember the groups of everything the terminal's shell runs now. */
function recordGroups(active: Groups, rows: number[][]) {
  if (!active.pgid) return;
  active.groups ??= new Set([active.pgid]);
  for (const group of descendantGroups(rows, active.pgid))
    active.groups.add(group);
}
function snapshot(active: Groups) {
  try {
    recordGroups(
      active,
      parseProcesses(execFileSync('ps', PS_ARGS, { encoding: 'utf8' })),
    );
  } catch {
    // ps unavailable: the groups seen by the monitor still apply.
  }
}
function signalGroups(active: Groups, signal: NodeJS.Signals) {
  for (const group of active.groups ?? (active.pgid ? [active.pgid] : []))
    try {
      process.kill(-group, signal);
    } catch {
      // The group is gone.
    }
}
/** SIGHUP the terminal's process groups, then SIGKILL whatever is left. */
function terminateGroup(active: Groups, proc?: pty.IPty) {
  signalGroups(active, 'SIGHUP');
  setTimeout(() => {
    if (proc && active.exitPending)
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    signalGroups(active, 'SIGKILL');
  }, 3000).unref();
}
/** Whether any process group of the session's terminal is still running. */
function groupAlive(active: Groups) {
  for (const group of [
    ...(active.groups ?? (active.pgid ? [active.pgid] : [])),
  ])
    try {
      process.kill(-group, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
      active.groups?.delete(group);
    }
  return false;
}
export function terminals(home: string) {
  const sessions = new Map<string, Active>();
  let stopped = false;
  function path(product: string, id: string, ext: string) {
    validateId(id);
    const dir = productDir(home, product);
    readProduct(dir);
    return safePath(dir, 'sessions', `${id}.${ext}`);
  }
  function save(active: Active) {
    if (active.deleted) return;
    writeJson(path(active.product, active.meta.id, 'json'), active.meta);
    active.dirty = false;
  }
  function load(product: string) {
    const dir = productDir(home, product);
    readProduct(dir);
    mkdirSync(safePath(dir, 'sessions'), { recursive: true });
    for (const name of readdirSync(safePath(dir, 'sessions')).filter((n) =>
      n.endsWith('.json'),
    )) {
      const id = name.slice(0, -5),
        key = `${product}/${id}`;
      if (sessions.has(key)) continue;
      const meta = readJson<TerminalSession>(path(product, id, 'json'));
      if (meta.id !== id) throw new Error('Session id does not match its file');
      validateId(meta.graphId);
      meta.state = 'exited';
      const active: Active = { meta, product, clients: new Set() };
      sessions.set(key, active);
      save(active);
    }
  }
  for (const product of listProducts(home)) load(product.id);
  function get(product: string, id: string) {
    validateId(id);
    load(product);
    const active = sessions.get(`${product}/${id}`);
    if (!active) throw new Error(`Unknown session: ${id}`);
    return active;
  }
  function activity(product: string, graphId: string) {
    const latest = new Map<string, GraphEvent>();
    for (const event of readEvents(productDir(home, product), graphId)) {
      if (
        event.node &&
        event.session &&
        (event.type === 'mark' || event.type === 'gate_open')
      )
        latest.set(event.session, event);
    }
    return latest;
  }
  function withActivity(active: Active): SessionWithActivity {
    return {
      ...active.meta,
      activity:
        activity(active.product, active.meta.graphId).get(active.meta.id) ??
        null,
    };
  }
  function list(product: string) {
    load(product);
    const byGraph = new Map<string, Map<string, GraphEvent>>();
    return [...sessions.values()]
      .filter((s) => s.product === product && !s.meta.replacedBy)
      .map((s): SessionWithActivity => {
        if (!byGraph.has(s.meta.graphId))
          byGraph.set(s.meta.graphId, activity(product, s.meta.graphId));
        return {
          ...s.meta,
          activity: byGraph.get(s.meta.graphId)!.get(s.meta.id) ?? null,
        };
      })
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }
  function create(
    product: string,
    input: SessionInput,
    previous?: TerminalSession,
  ): TerminalSession {
    if (stopped) throw new Error('Session registry is closed');
    const dir = productDir(home, product);
    readProduct(dir);
    if (!input || typeof input !== 'object')
      throw new Error('Choose a graph or enter a graph title');
    if (input.graphId !== undefined && input.templateId !== undefined)
      throw new Error('Choose either a template or existing graph');
    if (input.worktree !== undefined && typeof input.worktree !== 'boolean')
      throw new Error('Worktree must be boolean');
    if (input.repo !== undefined) text(input.repo, 'Repository', true);
    if (
      input.harness !== undefined &&
      !['claude', 'codex', 'opencode'].includes(input.harness)
    )
      throw new Error('Unknown harness');
    // Resolve the template once: its prompt, worktree defaults and graph all
    // come from this one revision even if the repo moves on meanwhile.
    const entry =
      input.templateId === undefined
        ? undefined
        : getTemplate(dir, input.templateId);
    const template = entry?.template;
    if (input.title !== undefined) text(input.title, 'Session title', true);
    // A goal is typed into an agent prompt, so keep it to one plain line.
    if (
      input.kind !== undefined &&
      !['work', 'architecture'].includes(input.kind)
    )
      throw new Error('Unknown graph kind');
    if (input.kind === 'architecture' && (input.templateId || input.graphId))
      throw new Error('An architecture session starts its own graph');
    const goal =
      input.goal === undefined
        ? ''
        : terminalSafe(text(input.goal, 'Goal')).slice(0, 2000);
    const title =
      input.title ??
      (input.graphId ? readGraph(dir, input.graphId).title : undefined);
    text(title, 'Session title', true);
    const worktree =
      previous?.worktree ??
      ((input.worktree ?? template?.worktree ?? false)
        ? createWorktree(dir, title!, input.repo, template?.branchPrefix)
        : undefined);
    const cwd = worktree ? worktreeCwd(dir, worktree) : dir;
    let graphId: string;
    if (input.graphId !== undefined) {
      graphId = input.graphId;
      readGraph(dir, graphId);
    } else if (template) {
      graphId = instantiateTemplate(
        dir,
        template.id,
        text(input.title, 'Session title', true),
        entry,
      ).id;
    } else {
      const title = text(input.title, 'Session title', true);
      const base = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 65)
        .replace(/-+$/, '');
      graphId = `${/^[a-z]/.test(base) ? base : 'graph'}-${randomUUID().slice(0, 8)}`;
      createGraph(dir, graphId, { title, kind: input.kind ?? 'work' });
    }
    const graph = readGraph(dir, graphId),
      id = `session-${randomUUID()}`,
      ts = new Date().toISOString();
    const meta: TerminalSession = {
      id,
      graphId,
      title: input.title ?? graph.title,
      harness: 'shell',
      createdAt: ts,
      lastActiveAt: ts,
      state: 'live',
    };
    if (worktree) meta.worktree = worktree;
    const values = {
      graph: graphId,
      product: dir,
      worktree: cwd,
      branch: worktree?.branch ?? '',
      title: meta.title,
      goal,
    };
    const rule = graphRule(values);
    // Every session gets a first message tying the agent to the graph. It is
    // kept until an agent actually runs here (picked in New session, a
    // terminal-bar button, or typed by hand) and is sent once.
    meta.startPrompt =
      previous?.startPrompt ??
      terminalSafe(
        template?.prompt
          ? templatePrompt(template.prompt, values)
          : defaultPrompt(
              template
                ? 'template'
                : input.graphId !== undefined
                  ? 'existing'
                  : input.kind === 'architecture'
                    ? 'architecture'
                    : 'plan',
              values,
            ),
      );
    meta.promptSent = previous ? (previous.promptSent ?? true) : false;
    // The agent wrappers (bin/agents) claim this file on a plain interactive
    // start and pass its text as the CLI's first message; the app never types
    // into the terminal on its own.
    const promptFile = path(product, id, 'prompt');
    if (!meta.promptSent) atomicWrite(promptFile, meta.startPrompt);
    if (previous) rmSync(path(product, previous.id, 'prompt'), { force: true });
    // OpenCode has no system-prompt flag: its wrapper adds this file to the
    // config's instructions (MG_OPENCODE_CONFIG, merged by opencode).
    const ruleFile = path(product, id, 'rule.md');
    atomicWrite(ruleFile, `${rule}\n`);
    if (previous)
      rmSync(path(product, previous.id, 'rule.md'), { force: true });
    const shell = process.env.SHELL || '/bin/sh';
    const launch = shellLaunch(shell, process.env);
    const proc = pty.spawn(shell, launch.args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd,
      env: {
        ...terminalEnv(process.env),
        METAENGINEER_HOME: resolve(home),
        MG_GRAPH: graphId,
        MG_SESSION: id,
        MG_PRODUCT: dir,
        MG_SESSION_RULE: rule,
        MG_CODEX_INSTRUCTIONS: tomlString(rule),
        MG_OPENCODE_CONFIG: JSON.stringify({ instructions: [ruleFile] }),
        MG_CLAUDE_SETTINGS: JSON.stringify(masterHookSettings()),
        MG_PROMPT_FILE: promptFile,
        MG_AGENTS_DIR: agentsDir,
        ...launch.env,
        PATH: `${agentsDir}${delimiter}${binDir}${delimiter}${process.env.PATH ?? ''}`,
        TERM: 'xterm-256color',
      },
    });
    const active: Active = { meta, product, process: proc, clients: new Set() };
    // Remembered from the start: children can outlive a shell that exits.
    if (typeof proc.pid === 'number' && proc.pid > 0) {
      active.pgid = proc.pid;
      active.groups = new Set([proc.pid]);
    }
    sessions.set(`${product}/${id}`, active);
    save(active);
    // Ensure even a silent shell has an on-disk scrollback file.
    appendScrollback(path(product, id, 'log'), Buffer.alloc(0));
    proc.onData((data) => {
      if (stopped || active.deleted) return;
      appendScrollback(path(product, id, 'log'), Buffer.from(data));
      for (const client of active.clients)
        send(client, { type: 'output', session: id, data });
    });
    proc.onExit(({ exitCode }) => {
      active.exitPending = false;
      if (stopped || active.deleted) return;
      active.meta.state = 'exited';
      active.process = undefined;
      save(active);
      for (const client of active.clients)
        send(client, { type: 'terminal-exit', session: id, exitCode });
    });
    if (input.harness) {
      meta.harness = input.harness;
      proc.write(`${input.harness}\r`);
      save(active);
    }
    return { ...meta };
  }
  function detach(ws: WebSocket) {
    for (const session of sessions.values()) session.clients.delete(ws);
  }
  let tick = 0;
  let listing = false;
  const monitor = setInterval(() => {
    // Every 2 s, remember the process groups each live terminal has spawned.
    const live = [...sessions.values()].filter((a) => a.process && a.pgid);
    if (++tick % 2 === 0 && live.length && !listing) {
      listing = true;
      execFile('ps', PS_ARGS, { encoding: 'utf8' }, (error, out) => {
        listing = false;
        if (error) return;
        const rows = parseProcesses(out);
        for (const active of live) recordGroups(active, rows);
      });
    }
    for (const active of sessions.values()) {
      if (!active.process || active.meta.state !== 'live') {
        if (active.dirty) save(active);
        continue;
      }
      let foreground = '';
      try {
        foreground = active.process.process;
      } catch {
        /* PTY may have just exited. */
      }
      const harness = detectHarness(foreground, active.meta.harness);
      // A wrapper claimed the first message (the file is gone): sent.
      if (
        !active.meta.promptSent &&
        !existsSync(path(active.product, active.meta.id, 'prompt'))
      ) {
        active.meta.promptSent = true;
        active.dirty = true;
      }
      if (harness !== active.meta.harness) {
        active.meta.harness = harness;
        active.dirty = true;
      }
      if (active.dirty) save(active);
    }
  }, 1000);
  monitor.unref();
  /**
   * An agent CLI in the foreground, by exact name (Claude Code may also show
   * its version number). Only used for the explicit "Send graph
   * instructions" button; nothing is typed into a terminal automatically.
   */
  function agentRunning(active: Active, foreground: string) {
    const name = foreground.split('/').at(-1) ?? '';
    return (
      active.meta.state === 'live' &&
      (['claude', 'codex', 'opencode'].includes(name) ||
        /^\d+\.\d+\.\d+$/.test(name) ||
        // Node-based Claude, e.g. after Reopen ran `claude --continue`.
        (name === 'node' && active.meta.harness === 'claude'))
    );
  }
  /** Send the session's graph instructions to the agent running now. */
  async function sendPrompt(product: string, id: string) {
    const active = get(product, id);
    if (!active.meta.startPrompt)
      throw new Error('This session has no graph instructions');
    if (active.sending) return { ...active.meta };
    let foreground = '';
    try {
      foreground = active.process?.process ?? '';
    } catch {
      /* PTY may have just exited. */
    }
    if (!active.process || !agentRunning(active, foreground))
      throw new Error('Start an agent in this terminal first');
    active.sending = true;
    try {
      const proc = active.process;
      proc.write(active.meta.startPrompt);
      // Enter separately, so agent TUIs do not treat it as part of a paste.
      await new Promise((done) => setTimeout(done, 150));
      let now = '';
      try {
        now = proc.process;
      } catch {
        /* PTY exited meanwhile. */
      }
      if (active.process !== proc || !agentRunning(active, now))
        throw new Error('The agent exited before the instructions were sent');
      proc.write('\r');
    } finally {
      active.sending = false;
    }
    // Sent by hand: a later plain start must not send it again.
    rmSync(path(product, id, 'prompt'), { force: true });
    active.meta.promptSent = true;
    save(active);
    return { ...active.meta };
  }
  function closeSession(product: string, id: string) {
    const active = get(product, id);
    active.meta.state = 'exited';
    active.meta.lastActiveAt = new Date().toISOString();
    const proc = active.process;
    if (proc) {
      // kill() only signals the shell; delete waits until its whole process
      // group is gone, so no child keeps writing into the worktree.
      active.exitPending = true;
      snapshot(active);
      // SIGKILL the shell itself: it cannot run a HUP trap that starts new
      // jobs. The jobs and agents it started get SIGHUP first, then SIGKILL.
      proc.kill('SIGKILL');
      terminateGroup(active, proc);
    }
    active.process = undefined;
    save(active);
    for (const client of active.clients)
      send(client, { type: 'terminal-exit', session: id });
    return { ...active.meta };
  }
  /** The session and every earlier session it was reopened from. */
  function lineage(active: Active) {
    const chain = [active];
    for (let grew = true; grew;) {
      grew = false;
      for (const s of sessions.values())
        if (
          s.product === active.product &&
          !chain.includes(s) &&
          chain.some((c) => c.meta.id === s.meta.replacedBy)
        ) {
          chain.push(s);
          grew = true;
        }
    }
    return chain;
  }
  function stop(active: Active) {
    if (active.meta.state === 'live' || active.process)
      closeSession(active.product, active.meta.id);
  }
  function archive(product: string, id: string) {
    const active = get(product, id);
    if (active.meta.replacedBy)
      throw new Error('Archive the reopened session instead');
    stop(active);
    active.meta.archivedAt = new Date().toISOString();
    save(active);
    return { ...active.meta };
  }
  function restore(product: string, id: string) {
    const active = get(product, id);
    delete active.meta.archivedAt;
    save(active);
    // A session comes back with its graph, or Graph Sessions cannot show it.
    const dir = productDir(home, product);
    try {
      if (readGraph(dir, active.meta.graphId).archivedAt)
        setGraphArchived(dir, active.meta.graphId, false);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    return { ...active.meta };
  }
  /** The sessions on a graph that are not replaced by a reopened one. */
  function graphSessions(product: string, graphId: string) {
    load(product);
    return [...sessions.values()].filter(
      (s) =>
        s.product === product &&
        s.meta.graphId === graphId &&
        !s.meta.replacedBy,
    );
  }
  function archiveGraph(product: string, graphId: string) {
    const dir = productDir(home, product);
    const graph = setGraphArchived(dir, graphId, true);
    for (const s of graphSessions(product, graphId))
      if (!s.meta.archivedAt) archive(product, s.meta.id);
    return graph;
  }
  function restoreGraph(product: string, graphId: string) {
    const graph = setGraphArchived(productDir(home, product), graphId, false);
    for (const s of graphSessions(product, graphId))
      if (s.meta.archivedAt) {
        delete s.meta.archivedAt;
        save(s);
      }
    return graph;
  }
  /** Deletes every session on the graph (and their worktrees), then the graph. */
  function deleteGraphSessions(
    product: string,
    graphId: string,
    force = false,
  ) {
    const dir = productDir(home, product);
    readGraph(dir, graphId);
    assertNoLiveWork(dir, graphId);
    const heads = graphSessions(product, graphId);
    // Check every terminal and worktree first, so a refusal changes nothing.
    const chain = heads.flatMap(lineage);
    for (const s of chain)
      if (s.meta.worktree) assertNoLiveWorktree(dir, s.meta.worktree.path);
    if (chain.some((s) => s.meta.state === 'live' || s.process))
      throw new Error('End the terminal first: close or archive the session');
    const running = chain.filter((s) => s.exitPending || groupAlive(s));
    for (const s of running) if (!s.exitPending) terminateGroup(s);
    if (running.length)
      throw new Error(
        'The terminal is still shutting down; try again in a moment',
      );
    for (const other of listProducts(home)) load(other.id);
    for (const s of heads) {
      const worktree = s.meta.worktree;
      if (!worktree || !existsSync(worktree.path)) continue;
      const shared = [...sessions.values()].some(
        (other) =>
          !chain.includes(other) && other.meta.worktree?.path === worktree.path,
      );
      if (!shared) removeWorktreePreflight(dir, worktree, force);
    }
    // The locked check and archive close reservations before any deletion.
    setGraphArchived(dir, graphId, true);
    const deleted = heads.flatMap(
      (s) => deleteSession(product, s.meta.id, force).deleted,
    );
    removeGraph(dir, graphId);
    return { graph: graphId, sessions: deleted };
  }
  function assertSessionWorkIdle(product: string, id: string) {
    // Invariant 7: get/load can rewrite newly discovered sessions. Preflight
    // from read-only metadata before even that first lifecycle side effect.
    validateId(id);
    const meta =
      sessions.get(`${product}/${id}`)?.meta ??
      readJson<TerminalSession>(path(product, id, 'json'));
    const dir = productDir(home, product);
    assertNoLiveWork(dir, meta.graphId);
    if (meta.worktree) assertNoLiveWorktree(dir, meta.worktree.path);
  }
  function deleteSession(product: string, id: string, force = false) {
    assertSessionWorkIdle(product, id);
    const active = get(product, id);
    if (active.meta.replacedBy)
      throw new Error('Delete the reopened session instead');
    const chain = lineage(active);
    // Nothing may write into the worktree while git removes it, and delete
    // never has to end a terminal itself.
    if (chain.some((s) => s.meta.state === 'live' || s.process))
      throw new Error('End the terminal first: close or archive the session');
    const running = chain.filter((s) => s.exitPending || groupAlive(s));
    // A child can outlive its shell: stop it now, delete on the next try.
    for (const s of running) if (!s.exitPending) terminateGroup(s);
    if (running.length)
      throw new Error(
        'The terminal is still shutting down; try again in a moment',
      );
    const dir = productDir(home, product);
    // Load every product, so a shared worktree is seen wherever it is used.
    for (const other of listProducts(home)) load(other.id);
    const worktree = active.meta.worktree;
    const shared =
      worktree &&
      [...sessions.values()].some(
        (s) => !chain.includes(s) && s.meta.worktree?.path === worktree.path,
      );
    const remove = worktree && !shared && existsSync(worktree.path);
    if (remove) removeWorktreePreflight(dir, worktree, force);
    return withGraphLock(dir, active.meta.graphId, () => {
      assertNoLiveWork(dir, active.meta.graphId);
      if (worktree) assertNoLiveWorktree(dir, worktree.path);
      let worktreeNote = '';
      if (worktree && shared)
        worktreeNote = `; worktree ${worktree.path} kept: another session uses it`;
      else if (remove) {
        removeWorktree(dir, worktree, force);
        worktreeNote = `; worktree ${worktree.path} removed, branch ${worktree.branch} kept`;
      }
      for (const s of chain) {
        s.deleted = true;
        for (const ext of ['json', 'log', 'prompt', 'rule.md'])
          rmSync(path(product, s.meta.id, ext), { force: true });
        sessions.delete(`${product}/${s.meta.id}`);
      }
      appendEvent(dir, active.meta.graphId, {
        ts: new Date().toISOString(),
        type: 'session-deleted',
        node: '',
        session: id,
        by: 'ui',
        note: `${active.meta.title}${worktreeNote}`,
      });
      return { deleted: chain.map((s) => s.meta.id) };
    });
  }
  return {
    list,
    create,
    closeSession,
    archive,
    restore,
    deleteSession,
    archiveGraph,
    restoreGraph,
    deleteGraph: deleteGraphSessions,
    sendPrompt,
    removeWorktree(product: string, id: string, force = false) {
      assertSessionWorkIdle(product, id);
      const active = get(product, id);
      if (active.meta.state !== 'exited')
        throw new Error('Remove worktree only from an exited session');
      if (!active.meta.worktree) throw new Error('Session has no worktree');
      const worktree = active.meta.worktree;
      if (
        [...sessions.values()].some(
          (s) =>
            s !== active &&
            s.meta.state === 'live' &&
            s.meta.worktree?.path === worktree.path,
        )
      )
        throw new Error('Worktree is used by a live session');
      const dir = productDir(home, product);
      removeWorktreePreflight(dir, worktree, force);
      return withGraphLock(dir, active.meta.graphId, () => {
        assertNoLiveWork(dir, active.meta.graphId);
        assertNoLiveWorktree(dir, worktree.path);
        removeWorktree(dir, worktree, force);
        appendEvent(productDir(home, product), active.meta.graphId, {
          ts: new Date().toISOString(),
          type: 'worktree-removed',
          node: '',
          session: id,
          by: 'ui',
          note: `${worktree.path} (${worktree.branch}); branch kept`,
        });
        for (const s of sessions.values()) {
          if (s.meta.worktree?.path === worktree.path) {
            delete s.meta.worktree;
            save(s);
          }
        }
        return { ...active.meta };
      });
    },
    reopen(product: string, id: string) {
      const active = get(product, id);
      if (active.meta.state === 'live')
        throw new Error('Session is still live');
      if (active.meta.replacedBy)
        throw new Error('Session has already been reopened');
      if (active.meta.archivedAt)
        throw new Error('Restore the archived session before reopening it');
      const next = get(
        product,
        create(
          product,
          {
            graphId: active.meta.graphId,
            title: active.meta.title,
            worktree: false,
          },
          active.meta,
        ).id,
      );
      next.meta.title = active.meta.title;
      const command = resumeCommand(active.meta.harness);
      if (command) {
        next.meta.harness = active.meta.harness;
        next.process!.write(`${command}\r`);
      }
      save(next);
      active.meta.replacedBy = next.meta.id;
      save(active);
      return { ...next.meta };
    },
    notifyGate(
      product: string,
      graphId: string,
      node: string,
      decision: Decision,
    ) {
      const data = gateNotification(node, decision);
      const notified = this.notifyAgents(product, graphId, data);
      for (const session of notified)
        appendEvent(productDir(home, product), graphId, {
          ts: new Date().toISOString(),
          node,
          session,
          type: 'gate-notified',
          by: 'ui',
          note: data,
        });
      return notified;
    },
    prepareSwarmNotification(product: string, graphId: string) {
      // The node-pty foreground getter can consult the OS. Snapshot it before
      // the launcher takes the graph lock; recipient selection below is pure.
      const candidates = [...sessions.values()].flatMap((active) => {
        if (active.product !== product || !active.process) return [];
        try {
          return [
            {
              active,
              process: active.process,
              foreground: active.process.process,
            },
          ];
        } catch {
          return [];
        }
      });
      return {
        recipients: () =>
          candidates
            .filter(
              ({ active, process, foreground }) =>
                active.process === process &&
                shouldNotifyGate(active.meta, graphId, foreground),
            )
            .map(({ active }) => active.meta.id),
        send: (
          node: string,
          counts: { delivered: number; failed: number },
          recipients: string[],
          rejected?: SwarmRejection[],
        ) => {
          this.notifyAgents(
            product,
            graphId,
            rejected
              ? reviewRejectedNotification(node, rejected)
              : swarmNotification(node, counts),
            recipients,
          );
        },
      };
    },
    notifyAgents(
      product: string,
      graphId: string,
      data: string,
      recipients?: string[],
    ) {
      const notified: string[] = [];
      for (const active of sessions.values()) {
        if (recipients && !recipients.includes(active.meta.id)) continue;
        const eligible = () => {
          if (active.product !== product || !active.process) return false;
          try {
            return shouldNotifyGate(
              active.meta,
              graphId,
              active.process.process,
            );
          } catch {
            return false;
          }
        };
        if (!eligible()) continue;
        try {
          this.input(active, data);
        } catch {
          continue;
        }
        // Enter separately for agent TUIs; recheck so a returned shell gets no input.
        setTimeout(() => {
          if (!eligible()) return;
          try {
            this.input(active, '\r');
          } catch {
            /* PTY exited between inspection and write. */
          }
        }, 150);
        notified.push(active.meta.id);
      }
      return notified;
    },
    inspect(product: string, id: string) {
      const active = get(product, id);
      let scrollback = '';
      try {
        scrollback = readFileSync(path(product, id, 'log'), 'utf8');
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      return { session: withActivity(active), scrollback };
    },
    attach(product: string, id: string, ws: WebSocket) {
      const active = get(product, id);
      detach(ws);
      active.clients.add(ws);
      active.meta.lastActiveAt = new Date().toISOString();
      save(active);
      send(ws, {
        type: 'output',
        session: id,
        data: this.inspect(product, id).scrollback,
      });
      send(ws, {
        type: 'terminal-ready',
        session: id,
        exited: active.meta.state === 'exited',
      });
      return active;
    },
    input(active: Active, data: string) {
      if (!active.process || active.meta.state !== 'live')
        throw new Error('Session has exited');
      active.meta.lastActiveAt = new Date().toISOString();
      active.dirty = true;
      active.process.write(data);
    },
    quick(product: string, id: string, harness: string) {
      if (!['claude', 'codex', 'opencode'].includes(harness))
        throw new Error('Unknown harness');
      const active = get(product, id);
      if (active.meta.state !== 'live') throw new Error('Session has exited');
      active.meta.harness = harness;
      active.meta.lastActiveAt = new Date().toISOString();
      save(active);
    },
    detach,
    close() {
      if (stopped) return;
      stopped = true;
      clearInterval(monitor);
      for (const active of sessions.values()) {
        if (active.meta.state === 'live') {
          active.meta.state = 'exited';
          save(active);
          active.process?.kill();
          active.process = undefined;
        }
      }
      sessions.clear();
    },
  };
}
export type SessionRegistry = ReturnType<typeof terminals>;
