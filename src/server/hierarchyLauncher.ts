/**
 * Launches queued hierarchy agents (plan §2, §4) and runs orchestrators in
 * turns: each turn is one headless process that reads the graph and ledger
 * through the agent API, advances what it can and exits. The supervisor tick
 * relaunches it when its signature changes (a child finished, a gate was
 * decided) or after idleMs, at most one pending turn and never sooner than
 * debounceMs after the last start, up to maxTurns. Never a PTY.
 *
 * Each turn gets a fresh capability, passed only in the process environment
 * (MG_CAPABILITY) and revoked when the turn ends: no token is ever written
 * under the product, where sibling agents could read it. Hierarchy agents
 * are always sandboxed; an unsandboxed process of the same user could still
 * read another process's environment, which is detected, not prevented
 * (plan §2, enforced vs detected).
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  issueCapability,
  listCapabilities,
  revokeCapability,
  type Role,
} from '../core/capabilities.js';
import { safePath } from '../core/files.js';
import { readGraph, save } from '../core/graphs.js';
import { withGraphLock } from '../core/lock.js';
import { accountBudgetsLocked } from '../core/supervise.js';
import { getHarness, loadGenericHarnesses } from '../core/harnesses/index.js';
import {
  orchestrationOf,
  orchestratorCommand,
  type HarnessAdapter,
} from '../core/harnesses/types.js';
import { roleEligibility } from '../core/harnesses/roles.js';
import {
  claimLaunch,
  getAgent,
  harnessRoleOf,
  promoteLaunch,
  recordLaunch,
  endTurn,
  markCharged,
  nextTurn,
  releaseClaim,
  unchargedTurns,
  remainingBudget,
  startTurn,
  stopAgent,
  TURN_DEFAULTS,
  turnSettings,
  turnSignature,
  type AgentRow,
} from '../core/hierarchy.js';
import { ledgerPath, openLedger, type Ledger } from '../core/ledger.js';
import { productDir, readProduct } from '../core/products.js';
import type { SessionWorktree } from '../core/types.js';
import { processStartTime } from '../core/work.js';
import {
  addPlannedWorktree,
  linkedRepo,
  planWorktree,
  refExists,
  worktreeCwd,
} from '../core/worktrees.js';
import { workerEnv } from './launcher.js';

const binDir = fileURLToPath(new URL('../../bin/', import.meta.url));
/**
 * Launch wrapper: the shell writes its own pid to the launch's pid file, then
 * execs the harness under that same pid (and process group). A restart finds
 * the process of a launch whose pid never reached the ledger by this file.
 */
const WRAPPER = 'printf "%s\\n" "$$" > "$0" && exec "$@"';

export interface HierarchyOptions {
  /** Origin of this server; every agent reaches the API there. */
  origin: string;
  startupToken?: string;
  intervalMs?: number;
  debounceMs?: number;
  idleMs?: number;
  maxTurns?: number;
  /** Turn deadline when the graph has no autonomy workerMinutes. */
  turnMinutes?: number;
  minuteMs?: number;
  graceMs?: number;
  /** How often an adopted turn (from before a restart) is checked. */
  pollMs?: number;
  /** Tests only: resolve a harness instead of the product's adapters. */
  resolveHarness?: (id: string, dir: string) => HarnessAdapter;
  /** Tests only: a process's start time (ps lstart); undefined = can't tell. */
  processStart?: (pid: number) => string | undefined;
  /** A dead launcher's launch without a pid file after this never spawned. */
  launchGraceMs?: number;
  /** Tests only: runs before a turn's graph charge; may throw. */
  beforeCharge?: (agent: string, turn: number) => void;
}

/**
 * The agent's environment: workerEnv first (it strips every inherited MG_*
 * and any alias of the startup token), then only this agent's own values.
 * With a capability MG_WORK is dropped (the agent is API-only). Without one
 * (a worker whose harness cannot reach the server, e.g. Codex without
 * network) MG_WORK stays, so mg refuses every mutation as for swarm workers.
 */
export function hierarchyEnv(
  id: string,
  values: { capability?: string; server: string; product: string },
  startupToken?: string,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = workerEnv(id, startupToken, source);
  if (values.capability === undefined) return env;
  delete env.MG_WORK;
  return {
    ...env,
    MG_CAPABILITY: values.capability,
    MG_SERVER: values.server,
    MG_PRODUCT: values.product,
    MG_AGENT: id,
    PATH: `${binDir}${delimiter}${env.PATH ?? ''}`,
  };
}

function briefFor(row: AgentRow, graph: string, turn: number) {
  const own = row.brief ?? '';
  if (row.role === 'worker') return own;
  return [
    `You are the ${row.role} ${row.id} of run ${row.run} on graph ${graph}, turn ${turn}.`,
    'Work in turns: read the state with `mg status --json`, advance everything you can (mark nodes, add evidence, start agents with `mg agent spawn`), then exit when only waits remain. You are relaunched on the next event; keep any state in the graph or in files of this directory.',
    'Report your end with `mg agent report done` (or failed). Never decide a gate. Do not use native subagent tools.',
    own,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Whether an agent of this adapter can use its capability: the adapter's
 * canHoldCapability (slice 9b) when it declares one, else whether its sandbox
 * verifiably reaches 127.0.0.1.
 */
export function canHoldCapability(adapter: HarnessAdapter): boolean {
  if ('canHoldCapability' in adapter)
    return (
      (adapter as { canHoldCapability?: unknown }).canHoldCapability === true
    );
  return orchestrationOf(adapter).localhost === true;
}

export function createHierarchyLauncher(
  home: string,
  options: HierarchyOptions,
) {
  // Explicit options override the product's orchestration config (tests).
  const overrides: Partial<typeof TURN_DEFAULTS> = {
    ...(options.debounceMs !== undefined
      ? { debounceMs: options.debounceMs }
      : {}),
    ...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
  };
  const minuteMs = options.minuteMs ?? 60_000;
  const graceMs = options.graceMs ?? 5000;
  const intervalMs = options.intervalMs ?? 2000;
  const pollMs = options.pollMs ?? 1000;
  const launchGraceMs = options.launchGraceMs ?? 30_000;
  const startOf = options.processStart ?? processStartTime;
  // A launcher id names this server process (pid and a hash of its start
  // time, so a reused pid is not mistaken for it) and this instance.
  const claimer = `hl_${process.pid}_${startHash(processStartTime(process.pid))}_${randomBytes(4).toString('hex')}`;
  const ledgers = new Map<string, Ledger>();
  /** Turns this launcher watches: its own children and adopted pids. */
  const procs = new Map<string, { pid: number; done: Promise<void> }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking: Promise<void> | undefined;

  const harnessFor = (id: string, dir: string) =>
    options.resolveHarness?.(id, dir) ??
    getHarness(id, { genericHarnesses: loadGenericHarnesses(dir) });
  const agentDir = (dir: string, id: string) =>
    safePath(dir, '.mg', 'agents', id);
  /** kill(pid, 0): only ESRCH proves the pid is gone. */
  const exists = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  /**
   * Is `pid` still the process that started at `start`? 'gone' only when
   * that is certain (ESRCH, or another start time: a reused pid); 'unknown'
   * when ps cannot tell, so callers retry instead of finalizing.
   */
  function processState(
    pid: number | null,
    start: string | null,
  ): 'same' | 'gone' | 'unknown' {
    if (pid === null || pid <= 0 || !exists(pid)) return 'gone';
    const actual = startOf(pid);
    if (actual === undefined) return exists(pid) ? 'unknown' : 'gone';
    return actual === start ? 'same' : 'gone';
  }
  const pidFile = (dir: string, id: string, nonce: string) =>
    safePath(agentDir(dir, id), `launch-${nonce}.pid`);
  const killGroup = (pid: number, signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      /* Already gone. */
    }
  };
  /** SIGTERM to the turn's group, SIGKILL after the grace. */
  function terminate(pid: number) {
    killGroup(pid, 'SIGTERM');
    setTimeout(() => killGroup(pid, 'SIGKILL'), graceMs).unref();
  }
  function deadline(pid: number, at: number) {
    const timer = setTimeout(
      () => terminate(pid),
      Math.max(0, at - Date.now()),
    );
    timer.unref();
    return timer;
  }
  /** Is the launcher that claimed a row still running (pid + start time)? */
  function claimerAlive(claimedBy: string | null) {
    if (claimedBy === claimer) return true;
    const match = /^hl_(\d+)_([0-9a-f]+)_/.exec(claimedBy ?? '');
    if (!match) return false;
    const pid = Number(match[1]);
    // Another launcher in this process (tests) is alive with it.
    if (pid === process.pid) return true;
    if (!exists(pid)) return false;
    const start = startOf(pid);
    // Can't tell: treat it as alive, never take over a live claim.
    return start === undefined || startHash(start) === match[2];
  }

  /** Revokes every live capability of the agent (one per turn). */
  function revokeAgent(ledger: Ledger, row: Pick<AgentRow, 'id' | 'run'>) {
    for (const cap of listCapabilities(ledger, row.run))
      if (cap.agent === row.id && cap.revokedAt === null)
        revokeCapability(ledger, cap.id);
  }

  /**
   * Charges an ended turn to the graph's autonomy budget, the one the
   * supervisor enforces (same fields as a swarm worker's exit), and turns
   * autonomy off when a limit is crossed. The ledger records charged_turn
   * only after the graph save succeeded, and the next turn is not claimed
   * before, so a failed charge is retried by every tick (a crash between the
   * two writes can over-charge once, never under-charge).
   */
  function charge(ledger: Ledger, dir: string, row: AgentRow, graphId: string) {
    options.beforeCharge?.(row.id, row.turns);
    withGraphLock(dir, graphId, () => {
      const graph = readGraph(dir, graphId);
      if (graph.autonomy) {
        if (row.role === 'worker') graph.autonomy.used.workers++;
        if (row.turn_tokens === null) graph.autonomy.used.tokensUnknownRuns++;
        else graph.autonomy.used.tokens += row.turn_tokens;
        save(dir, graph);
        if (graph.autonomy.on) accountBudgetsLocked(dir, graph, Date.now());
      }
    });
    markCharged(ledger, row.id, row.turns);
  }
  function chargePending(ledger: Ledger, dir: string) {
    for (const row of unchargedTurns(ledger.db)) {
      const graph = (
        ledger.db
          .prepare('SELECT graph FROM runs WHERE id = ?')
          .get(row.run) as { graph: string } | undefined
      )?.graph;
      if (!graph) continue;
      try {
        charge(ledger, dir, row, graph);
      } catch {
        /* Retried next tick; the row's next turn waits for it. */
      }
    }
  }

  /** Ends a turn once: ledger row, its capabilities, then the graph budget. */
  function finishTurn(
    ledger: Ledger,
    dir: string,
    row: AgentRow,
    pid: number,
    result: { ok: boolean; tokens?: number },
    maxTurns: number,
  ) {
    const nonce = getAgent(ledger.db, row.id)?.launch_nonce;
    try {
      endTurn(ledger, row.id, pid, result, maxTurns);
    } finally {
      revokeAgent(ledger, row);
    }
    if (nonce) rmSync(pidFile(dir, row.id, nonce), { force: true });
    chargePending(ledger, dir);
  }

  /**
   * A spawned worker's own git worktree, planned and added with the same
   * helpers the swarm launcher uses. The planned identity is stored first,
   * so a retry reuses the folder and branch instead of planning a new one.
   */
  async function workerWorktree(ledger: Ledger, dir: string, row: AgentRow) {
    // The ledger keeps path and branch, as the mirror does for swarm rows.
    const repo = linkedRepo(dir, row.repo ?? undefined);
    let worktree: SessionWorktree | undefined =
      row.worktree && row.branch
        ? { repo: repo.name, path: row.worktree, branch: row.branch, base: '' }
        : undefined;
    // base is only needed to create a new branch: plan afresh when neither
    // the folder nor the branch exists any more.
    if (
      worktree &&
      !existsSync(worktree.path) &&
      !refExists(repo.path, `refs/heads/${worktree.branch}`)
    )
      worktree = undefined;
    if (!worktree) {
      const planned = planWorktree(
        dir,
        `${row.id}-${row.item ?? 'work'}`,
        row.repo ?? undefined,
        'mg/',
        Infinity,
      );
      ledger.write((db) =>
        db
          .prepare(
            "UPDATE agents SET worktree = ?, branch = ?, repo = ? WHERE id = ? AND status = 'starting' AND claimed_by = ?",
          )
          .run(planned.path, planned.branch, planned.repo, row.id, claimer),
      );
      worktree = planned;
    }
    await addPlannedWorktree(dir, worktree);
    return worktreeCwd(dir, worktree);
  }

  /** Gives up a claim that could not start: failed row, no capability. */
  function failClaim(ledger: Ledger, row: AgentRow, reason: string) {
    stopAgent(ledger, row.id, 'failed', reason.slice(0, 500));
    revokeAgent(ledger, row);
  }

  /** Watches a turn's process until it is gone, then ends the turn once. */
  function watch(
    ledger: Ledger,
    dir: string,
    row: AgentRow,
    pid: number,
    until: number,
    maxTurns: number,
    exited?: Promise<{ code: number | null; tokens?: number; ok?: boolean }>,
  ) {
    const timer = deadline(pid, until);
    const done = (async () => {
      let result: { ok: boolean; tokens?: number } = { ok: false };
      if (exited) {
        const exit = await exited;
        result = {
          ok: exit.code === 0 && exit.ok !== false,
          ...(exit.tokens !== undefined ? { tokens: exit.tokens } : {}),
        };
      } else {
        // Poll until certainly gone; "can't tell" keeps watching.
        const start = row.pid_start;
        while (processState(pid, start) !== 'gone')
          await new Promise((wait) => setTimeout(wait, pollMs).unref());
      }
      clearTimeout(timer);
      try {
        finishTurn(ledger, dir, row, pid, result, maxTurns);
      } catch {
        /* The next tick reconciles a row whose process is gone. */
      }
      procs.delete(row.id);
    })();
    procs.set(row.id, { pid, done });
  }

  /**
   * Starts one claimed turn. The claim is given back when autonomy went off,
   * its budget ran out or the run ended while the worktree was added.
   */
  async function launch(
    ledger: Ledger,
    dir: string,
    row: AgentRow,
    graphId: string,
    signature: string,
    maxTurns: number,
  ) {
    const adapter = harnessFor(row.harness ?? '', dir);
    // Fail closed again at launch: the harness record may have changed.
    const eligibility = roleEligibility(adapter, harnessRoleOf(row.role));
    if (!eligibility.eligible) throw new Error(eligibility.reason);
    const root = agentDir(dir, row.id);
    mkdirSync(root, { recursive: true });
    // Workers change code in their own worktree; orchestrators and children
    // only call the API, from a scratch folder.
    let cwd: string;
    if (row.role === 'worker') cwd = await workerWorktree(ledger, dir, row);
    else mkdirSync((cwd = safePath(root, 'work')), { recursive: true });
    const number = row.turns + 1;
    const input = {
      brief: briefFor(row, graphId, number),
      cwd,
      ...(row.model ? { model: row.model } : {}),
    };
    const argv =
      row.role === 'worker'
        ? adapter.command({ ...input, readOnly: false })
        : orchestratorCommand(adapter, input);
    const logPath = safePath(root, `turn-${number}.log`);
    // Recheck the run, autonomy and its budget right before the spawn, under
    // the graph lock: the worktree await may have outlasted a stop.
    const started = withGraphLock(dir, graphId, () => {
      const run = ledger.db
        .prepare('SELECT status, ended_at FROM runs WHERE id = ?')
        .get(row.run) as
        { status: string; ended_at: string | null } | undefined;
      const graph = readGraph(dir, graphId);
      if (
        run?.status !== 'running' ||
        run.ended_at !== null ||
        !graph.autonomy?.on ||
        graph.archivedAt ||
        accountBudgetsLocked(dir, graph, Date.now())
      )
        return undefined;
      // Only harnesses that can use the agent API from their sandbox hold a
      // capability; others get none and stay on the file path (MG_WORK).
      // Orchestrators and children always can (canOrchestrate).
      const token = canHoldCapability(adapter)
        ? issueCapability(ledger, {
            role: row.role as Role,
            run: row.run,
            agent: row.id,
          }).token
        : undefined;
      const log = openSync(logPath, 'w', 0o600);
      try {
        // Durable before the spawn: the nonce names the pid file.
        const nonce = randomBytes(8).toString('hex');
        if (!recordLaunch(ledger, row.id, claimer, nonce)) return undefined;
        const child = spawn(
          '/bin/sh',
          ['-c', WRAPPER, pidFile(dir, row.id, nonce), ...argv],
          {
            cwd,
            env: hierarchyEnv(
              row.id,
              {
                ...(token !== undefined ? { capability: token } : {}),
                server: options.origin,
                product: dir,
              },
              options.startupToken,
            ),
            stdio: ['ignore', log, log],
            detached: true,
          },
        );
        // Before anything else: a spawn error (no such executable) is an
        // event; without a listener it would crash the server.
        const exited = new Promise<{ code: number | null; error?: Error }>(
          (done) => {
            child.once('error', (error) => done({ code: null, error }));
            child.once('exit', (code) => done({ code }));
          },
        );
        return {
          child,
          exited,
          workerMinutes: graph.autonomy.budget.workerMinutes,
        };
      } finally {
        closeSync(log);
      }
    });
    if (!started) {
      releaseClaim(ledger, row.id, claimer);
      return;
    }
    const { child, exited, workerMinutes } = started;
    const pidStart = child.pid ? startOf(child.pid) : undefined;
    if (
      !child.pid ||
      !pidStart ||
      !startTurn(ledger, row.id, claimer, child.pid, pidStart, signature)
    ) {
      if (child.pid) killGroup(child.pid, 'SIGKILL');
      const { error } = child.pid ? { error: undefined } : await exited;
      failClaim(
        ledger,
        row,
        error ? `spawn failed: ${error.message}` : 'turn could not start',
      );
      return;
    }
    watch(
      ledger,
      dir,
      row,
      child.pid,
      Date.now() + workerMinutes * minuteMs,
      maxTurns,
      exited.then(({ code }) => {
        try {
          return { code, ...adapter.parse(readFileSync(logPath, 'utf8')) };
        } catch {
          return { code }; // An unreadable log charges nothing known.
        }
      }),
    );
  }

  /**
   * A 'starting' row of a dead launcher. No launch recorded: nothing was
   * spawned, give the claim back. A recorded launch with a pid file whose
   * process started then: record it as the running turn (the next tick
   * adopts or ends it). No pid file within launchGraceMs: never spawned.
   */
  function recoverLaunch(ledger: Ledger, dir: string, row: AgentRow) {
    const release = () => {
      if (releaseClaim(ledger, row.id, row.claimed_by))
        revokeAgent(ledger, row);
    };
    if (!row.launch_nonce) return release();
    const file = pidFile(dir, row.id, row.launch_nonce);
    const claimedAt = Date.parse(row.claimed_at ?? '') || 0;
    if (!existsSync(file)) {
      if (Date.now() - claimedAt > launchGraceMs) release();
      return;
    }
    const pid = Number(readFileSync(file, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) return release();
    let start: string | undefined;
    if (exists(pid)) {
      start = startOf(pid);
      if (start === undefined) return; // Can't tell yet: retry next tick.
      // A process that started long after the claim reuses the pid.
      const startedAt = Date.parse(start);
      if (
        Number.isNaN(startedAt) ||
        startedAt < claimedAt - 5000 ||
        startedAt > claimedAt + 120_000
      )
        start = undefined;
    }
    // Dead (or a stranger): the turn is recorded, then ended as lost.
    promoteLaunch(ledger, row.id, row.claimed_by, pid, start ?? 'gone');
  }

  async function superviseProduct(dir: string, ledger: Ledger) {
    const turn = turnSettings(readProduct(dir), overrides);
    chargePending(ledger, dir);
    const rows = ledger.db
      .prepare(
        `SELECT a.*, r.graph AS run_graph, r.status AS run_status, r.ended_at AS run_ended
         FROM agents a JOIN runs r ON r.id = a.run
         WHERE a.role IN ('orchestrator', 'child', 'worker')
           -- Only spawn-queue rows; file-based worker rows mirrored into
           -- the ledger (origin 'mirror') are never launched here.
           AND a.origin = 'spawn'
           -- A row that reported done or failed stays here while its turn's
           -- process still runs (pid recorded).
           AND (a.status IN ('queued', 'starting', 'running', 'waiting')
             OR a.pid IS NOT NULL)
         -- Reconcile running rows first, then start queued work before
         -- further orchestrator turns take the free parallel slots.
         ORDER BY CASE WHEN a.pid IS NOT NULL OR a.status = 'starting' THEN 0
           WHEN a.status = 'queued' THEN 1 ELSE 2 END, a.started_at, a.id`,
      )
      .all() as unknown as (AgentRow & {
      run_graph: string;
      run_status: string;
      run_ended: string | null;
    })[];
    const now = Date.now();
    for (const row of rows) {
      try {
        const runEnded = row.run_ended !== null || row.run_status !== 'running';
        if (row.status === 'starting') {
          // A claim in flight belongs to its launcher (which rechecks the
          // run before spawning); only a dead launcher's claim is resolved.
          if (!claimerAlive(row.claimed_by)) recoverLaunch(ledger, dir, row);
          continue;
        }
        if (row.pid !== null) {
          const own = procs.get(row.id);
          const state = own ? 'same' : processState(row.pid, row.pid_start);
          // ps could not tell: never finalize or signal on a guess.
          if (state === 'unknown') continue;
          const live = state === 'same';
          if (runEnded) {
            // The run ended: terminate the turn now; its watcher (ours, or
            // one adopted below) ends the row as stopped.
            revokeAgent(ledger, row);
            if (live && row.pid !== null) terminate(row.pid);
          }
          if (own) continue;
          // Another live launcher watches its own turns.
          if (live && claimerAlive(row.claimed_by)) continue;
          const graph = readGraph(dir, row.run_graph);
          const workerMinutes =
            graph.autonomy?.budget.workerMinutes ?? options.turnMinutes ?? 30;
          if (live && row.pid !== null) {
            // A turn from before a restart: same pid and start time.
            const startedAt =
              Date.parse(row.turn_started_at ?? '') || Date.now();
            watch(
              ledger,
              dir,
              row,
              row.pid,
              runEnded ? Date.now() : startedAt + workerMinutes * minuteMs,
              turn.maxTurns,
            );
          } else if (row.pid !== null)
            // Dead, or the pid now belongs to another process: never signal it.
            finishTurn(ledger, dir, row, row.pid, { ok: false }, turn.maxTurns);
          continue;
        }
        if (runEnded) {
          if (stopAgent(ledger, row.id, 'stopped', 'run ended'))
            revokeAgent(ledger, row);
          continue;
        }
        const graph = readGraph(dir, row.run_graph);
        // Launch only while the human has autonomy on for the run graph.
        if (!graph.autonomy?.on || graph.archivedAt) continue;
        const signature = turnSignature(ledger.db, row, graph.events);
        if (row.status === 'waiting') {
          const decision = nextTurn(
            row,
            signature,
            remainingBudget(ledger.db, row),
            now,
            turn,
          );
          if (decision.action === 'stop') {
            if (stopAgent(ledger, row.id, 'stopped', decision.reason))
              revokeAgent(ledger, row);
            continue;
          }
          if (decision.action === 'wait') continue;
        }
        if (
          !claimLaunch(ledger, dir, row.id, claimer, {
            from: row.status as 'queued' | 'waiting',
            graph: row.run_graph,
            parallel: graph.autonomy.budget.parallel,
          })
        )
          continue;
        try {
          await launch(
            ledger,
            dir,
            row,
            row.run_graph,
            signature,
            turn.maxTurns,
          );
        } catch (error) {
          failClaim(ledger, row, (error as Error).message);
        }
      } catch {
        /* One bad row cannot block the others; retried next tick. */
      }
    }
  }

  async function runTick() {
    let root: string;
    try {
      root = realpathSync(home);
    } catch {
      return;
    }
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const dir = productDir(root, entry.name);
        readProduct(dir);
        // Never create a ledger: no ledger, no hierarchy.
        if (!existsSync(ledgerPath(dir))) continue;
        let ledger = ledgers.get(dir);
        if (!ledger) ledgers.set(dir, (ledger = openLedger(dir)));
        await superviseProduct(dir, ledger);
      } catch {
        /* Continue the other products. */
      }
    }
  }
  function tick(): Promise<void> {
    ticking ??= runTick().finally(() => {
      ticking = undefined;
    });
    return ticking;
  }
  return {
    tick,
    /** Resolves when every turn this launcher watches has ended. */
    async idle() {
      while (procs.size)
        await Promise.all([...procs.values()].map((p) => p.done));
    },
    start() {
      if (timer) return;
      void tick().catch(() => {});
      timer = setInterval(() => void tick().catch(() => {}), intervalMs);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await ticking;
    },
    close() {
      for (const ledger of ledgers.values()) ledger.close();
      ledgers.clear();
    },
  };
}

/** Short hash of a process start time (ps lstart), for launcher ids. */
function startHash(start: string | undefined) {
  return createHash('sha256')
    .update(start ?? 'unknown')
    .digest('hex')
    .slice(0, 12);
}
