import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
} from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  atomicWrite,
  isMissing,
  safePath,
  symlinkedComponent,
  writeJson,
} from '../core/files.js';
import {
  DEFAULT_REVIEW_ROUNDS,
  reviewState,
  reviewTick,
  verifiedWork,
} from '../core/review.js';
import type { SwarmRejection } from './terminalPolicy.js';
import { lessonTick } from '../core/lessons.js';
import { swarmItems } from '../core/swarm.js';
import { appendEvent, readGraph } from '../core/graphs.js';
import { getHarness, loadGenericHarnesses } from '../core/harnesses/index.js';
import { assertRole, roleOfWork } from '../core/harnesses/roles.js';
import type { HarnessAdapter } from '../core/harnesses/types.js';
import { withGraphLock } from '../core/lock.js';
import {
  checkWork,
  duplicateOf,
  observeWork,
  supervisedGraphs,
  accountBudgetsLocked,
} from '../core/supervise.js';
import { productDir, readProduct } from '../core/products.js';
import { createLedgerMirror, type LedgerMirror } from '../core/mirror.js';
import type { WorkRow } from '../core/types.js';
import {
  applyExitLocked,
  groupState,
  signalProcess,
  listWork,
  processStartTime,
  processRunning,
  processSnapshot,
  readWork,
  workPath,
  type WorkExit,
} from '../core/work.js';
import {
  addPlannedWorktree,
  planWorktree,
  refreshRemote,
  linkedRepo,
  worktreeCwd,
} from '../core/worktrees.js';

// src/ and dist/ have the same depth below the package root.
const workerScript = fileURLToPath(
  new URL('../../bin/mg-worker', import.meta.url),
);
const holderScript = fileURLToPath(
  new URL('../../bin/mg-worker-holder', import.meta.url),
);
interface LauncherOptions {
  minuteMs?: number;
  graceMs?: number;
  intervalMs?: number;
  shimPath?: string;
  startupToken?: string;
  /** Snapshot foreground processes outside the lock; recipients() is memory-only. */
  prepareSwarmNotification?: (
    product: string,
    graph: string,
  ) => {
    recipients: () => string[];
    send: (
      node: string,
      counts: { delivered: number; failed: number },
      recipients: string[],
      /** Set for a rejected item's own notice: never a completion. */
      rejected?: SwarmRejection[],
    ) => void;
  };
  /** Limit for one `git worktree add` (default 120 s, as before). */
  checkoutTimeoutMs?: number;
  /** The server's single ledger writer (default: one owned by this launcher). */
  mirror?: LedgerMirror;
}
// Invariant 9: no product/session metadata or alias of the app token reaches a worker.
export function workerEnv(
  id: string,
  startupToken?: string,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(source).filter(
        ([key, value]) =>
          !key.startsWith('MG_') &&
          (startupToken === undefined || value !== startupToken),
      ),
    ),
    MG_WORK: id,
  };
}
export function versionWarning(actual: string, tested: string | null) {
  if (actual === tested) return undefined;
  return `${actual.replace(/[\r\n]+/g, ' ')} differs from the escape-tested ${tested ?? 'unknown version'}`;
}
function oneLine(error: unknown) {
  return (error instanceof Error ? error.message : String(error))
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 1000);
}
function excludeResults(dir: string, row: WorkRow) {
  const repo = linkedRepo(dir, row.worktree!.repo);
  const common = resolve(
    repo.path,
    execFileSync('git', ['-C', repo.path, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim(),
  );
  const path = safePath(common, 'info', 'exclude');
  let content = '';
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  // Invariant 8: the sole write outside work storage/worktree is git metadata.
  if (!content.split(/\r?\n/).some((s) => ['/.mg/', '.mg/'].includes(s)))
    atomicWrite(
      path,
      `${content}${content && !content.endsWith('\n') ? '\n' : ''}/.mg/\n`,
    );
}
export function createLauncher(home: string, options: LauncherOptions = {}) {
  const minuteMs = options.minuteMs ?? 60_000,
    graceMs = options.graceMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 2000,
    shimPath = options.shimPath ?? workerScript;
  const checkoutTimeoutMs = options.checkoutTimeoutMs ?? 120_000;
  const mirror = options.mirror ?? createLedgerMirror();
  const versions = new Map<string, string | undefined>();
  const escalations = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking: Promise<void> | undefined;
  async function checkVersion(adapter: HarnessAdapter, env: NodeJS.ProcessEnv) {
    if (!versions.has(adapter.id)) {
      let warning: string | undefined;
      if (adapter.versionCommand) {
        const actual = await new Promise<string>((resolveVersion, reject) => {
          const child = execFile(
            adapter.versionCommand![0],
            adapter.versionCommand!.slice(1),
            { encoding: 'utf8', timeout: 5000, env },
            (error, stdout) =>
              error ? reject(error) : resolveVersion(stdout.trim()),
          );
          // execFile uses pipes; closing stdin immediately supplies EOF.
          child.stdin?.end();
        });
        warning = versionWarning(actual, adapter.sandbox.testedVersion);
      }
      versions.set(adapter.id, warning);
    }
    return versions.get(adapter.id);
  }
  function fail(dir: string, row: WorkRow, error: unknown) {
    // Callers hold the graph lock. Use the durable state: a failed running-row
    // write may have left this local object ahead of the registry.
    row = readWork(dir, row.graph, row.id);
    if (row.result === 'running') {
      // No shim started, or spawnFailed freshly proved it gone with no pid file.
      // Persist the failure intent so the supervisor can replay the SAME exit
      // finalizer: evidence + counters first, event once, terminal row last.
      const exit: WorkExit = {
        launchToken: row.launchToken,
        code: null,
        signal: null,
        reason: 'done',
        commit: null,
        commitError: oneLine(error),
        finishedAt: new Date().toISOString(),
      };
      const exitPath = workPath(dir, row.graph, row.id, 'exit.json');
      // An error and a later exit callback can both retry a partial finalization.
      // Keep the first durable outcome; reconciliation handles invalid/foreign exits.
      if (!existsSync(exitPath)) writeJson(exitPath, exit);
      applyExitLocked(
        dir,
        row.graph,
        row.id,
        getHarness(row.harness, { genericHarnesses: loadGenericHarnesses(dir) })
          .parse,
      );
      return;
    }
    if (row.result !== 'queued') return;
    // Queued -> failed/stopped means nothing ran: event + row only, no evidence
    // or counters. The supervisor's exactly-once recover-terminal action repairs
    // a crash between these writes (also for ready()'s stopped-before-start path).
    row.result = 'failed';
    row.reason = oneLine(error);
    row.finishedAt = new Date().toISOString();
    if (
      !readGraph(dir, row.graph).events.some(
        (e) =>
          e.type === 'work' &&
          e.work === row.id &&
          ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
      )
    )
      appendEvent(dir, row.graph, {
        ts: row.finishedAt,
        type: 'work',
        by: 'launcher',
        node: row.node,
        work: row.id,
        item: row.item,
        round: row.round,
        harness: row.harness,
        result: 'failed',
        reason: row.reason,
      });
    writeJson(workPath(dir, row.graph, row.id), row);
  }
  function spawnFailed(dir: string, graph: string, id: string, error: unknown) {
    try {
      withGraphLock(dir, graph, () => {
        const row = readWork(dir, graph, id);
        if (
          row.result === 'running' &&
          !existsSync(workPath(dir, graph, id, 'pid')) &&
          (!row.shim || processRunning(row.shim) === false)
        )
          fail(dir, row, error);
      });
    } catch {
      /* Corrupt storage is retried by a later tick; never throw from a callback. */
    }
  }
  /** Under the graph lock: may this queued row start now? Throws to fail it. */
  function ready(dir: string, graphId: string, row: WorkRow) {
    if (row.checkout) return undefined;
    if (row.result === 'queued' && row.stopRequested) {
      // A stop that arrived during checkout: the worktree stays recorded.
      row.result = 'stopped';
      row.reason = 'stopped before start';
      row.finishedAt = new Date().toISOString();
      if (
        !readGraph(dir, graphId).events.some(
          (e) =>
            e.type === 'work' && e.work === row.id && e.result === 'stopped',
        )
      )
        appendEvent(dir, graphId, {
          ts: row.finishedAt,
          type: 'work',
          by: 'launcher',
          work: row.id,
          node: row.node,
          result: 'stopped',
          reason: row.reason,
        });
      writeJson(workPath(dir, graphId, row.id), row);
      return undefined;
    }
    const graph = readGraph(dir, graphId);
    // Fetch/checkout/version checks can outlast the remaining active-time budget.
    // Every readiness check, especially the final spawn lock, accrues and enforces it.
    accountBudgetsLocked(dir, graph, Date.now());
    const rows = listWork(dir, graphId);
    const running = rows.filter((r) => r.result === 'running');
    const swarm = graph.nodes[row.node]?.swarm;
    // Swarm invariant 3: both budgets are checked in the final spawn lock.
    if (swarm && running.filter((r) => r.node === row.node).length >= swarm.max)
      return undefined;
    // Invariant 10: recheck on disk under the graph lock, including queued state.
    if (
      row.result !== 'queued' ||
      !!duplicateOf(row, rows) ||
      !graph.autonomy?.on ||
      graph.archivedAt ||
      running.length >= graph.autonomy.budget.parallel
    )
      return undefined;
    const adapter = getHarness(row.harness, {
      genericHarnesses: loadGenericHarnesses(dir),
    });
    const readOnly = row.kind === 'review';
    // Invariant 11: fail closed before creating any worktree or process.
    assertRole(adapter, roleOfWork(row.kind), {
      allowUnsandboxed: readProduct(dir).allowUnsandboxed === true,
    });
    return { graph, adapter, readOnly, autonomy: graph.autonomy };
  }
  /**
   * Run `git <args>` for a row's worktree under a group holder, so the
   * checkout (git and any hook it starts) has a recorded, verifiable process
   * identity: requestStop decides liveness by that holder, never by age.
   */
  async function checkout(
    dir: string,
    graphId: string,
    id: string,
    repoPath: string,
    args: string[],
  ) {
    let holder: ChildProcess | undefined;
    let identity: NonNullable<WorkRow['checkout']>;
    withGraphLock(dir, graphId, () => {
      const row = readWork(dir, graphId, id);
      if (row.result !== 'queued' || row.stopRequested)
        throw new Error('stopped before checkout');
      holder = spawn(
        process.execPath,
        [
          holderScript,
          JSON.stringify(['git', '-C', repoPath, ...args]),
          '--wait-go',
        ],
        {
          detached: true,
          cwd: repoPath,
          stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        },
      );
      if (!holder.pid) throw new Error('Could not start the checkout');
      // Recorded under the same lock as stops, before git starts: the
      // holder waits for "go", sent below only after this write.
      row.checkout = {
        pid: holder.pid,
        pgid: holder.pid,
        startTime: processStartTime(holder.pid) ?? '',
        owner: {
          pid: process.pid,
          startTime: processStartTime(process.pid) ?? '',
        },
      };
      identity = row.checkout;
      writeJson(workPath(dir, graphId, id), row);
    });
    const child = holder!;
    let stderr = '';
    child.stderr!.on('data', (data: Buffer) => {
      if (stderr.length < 8192) stderr += data.toString();
    });
    const exited = new Promise<void>((done) =>
      child.once('exit', () => done()),
    );
    if (!identity!.startTime) {
      // Before go, this is our own unreaped child and has started no command:
      // its pid pins the group even though ps could not verify its identity.
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      await exited;
      withGraphLock(dir, graphId, () => {
        const row = readWork(dir, graphId, id);
        if (JSON.stringify(row.checkout) === JSON.stringify(identity!)) {
          delete row.checkout;
          writeJson(workPath(dir, graphId, id), row);
        }
      });
      throw new Error(
        'Checkout holder start time unavailable; command not started',
      );
    }
    (child.stdio[3] as NodeJS.WritableStream).write('go\n');
    const report = await new Promise<{ code?: number | null; error?: string }>(
      (done) => {
        const timer = setTimeout(
          () => done({ error: 'git worktree add timed out' }),
          checkoutTimeoutMs,
        );
        let buffer = '';
        (child.stdio[3] as NodeJS.ReadableStream).on('data', (data) => {
          buffer += data.toString();
          for (const line of buffer.split('\n').slice(0, -1)) {
            const value = JSON.parse(line) as {
              code?: number | null;
              error?: string;
              harnessPid?: number;
            };
            if (value.harnessPid === undefined) {
              clearTimeout(timer);
              done(value);
            }
          }
          buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
        });
        child.once('exit', () => {
          clearTimeout(timer);
          done({ error: 'checkout was stopped' });
        });
      },
    );
    // Invariants 2–3: even our own child needs a fresh verified leader before
    // a group signal. Leader exit alone does not release the checkout mark.
    if (child.exitCode === null && child.signalCode === null) {
      if (!signalProcess(identity!, 'SIGKILL', { pgid: identity!.pgid }))
        throw new Error('checkout group ownership unverifiable; waiting');
    }
    await exited;
    const end = Date.now() + 2000;
    for (;;) {
      if (groupState(identity!, await processSnapshot()) === 'gone') break;
      if (Date.now() >= end)
        throw new Error('checkout group not gone; waiting');
      await sleep(25);
    }
    withGraphLock(dir, graphId, () => {
      const row = readWork(dir, graphId, id);
      if (JSON.stringify(row.checkout) === JSON.stringify(identity!)) {
        delete row.checkout;
        writeJson(workPath(dir, graphId, id), row);
      }
    });
    if (report.error !== undefined || report.code !== 0)
      throw new Error(
        `git ${args.join(' ')} failed: ${report.error ?? `exit code ${report.code}`} ${stderr}`.trim(),
      );
  }
  async function launch(dir: string, graphId: string, id: string) {
    // Fetch before any lock; checkout and version checks also yield to the server.
    const queued = withGraphLock(dir, graphId, () => {
      const row = readWork(dir, graphId, id);
      try {
        return ready(dir, graphId, row) ? row : undefined;
      } catch (error) {
        if (row.result === 'queued') fail(dir, row, error);
      }
    });
    if (!queued) return;
    try {
      await refreshRemote(linkedRepo(dir, queued.repo).path, 120_000);
    } catch (error) {
      withGraphLock(dir, graphId, () => {
        const row = readWork(dir, graphId, id);
        if (row.result === 'queued' && !row.checkout) {
          if (row.stopRequested) ready(dir, graphId, row);
          else fail(dir, row, error);
        }
      });
      return;
    }
    // Phase 1: the identity is durable while queued, before any checkout.
    const first = withGraphLock(dir, graphId, () => {
      const row = readWork(dir, graphId, id);
      try {
        if (!ready(dir, graphId, row)) return undefined;
        if (!row.worktree) {
          row.worktree = planWorktree(
            dir,
            `${row.id}-${row.item}-r${row.round}`,
            row.repo,
            row.branchPrefix,
            Infinity,
          );
        }
        writeJson(workPath(dir, graphId, id), row);
        return row;
      } catch (error) {
        if (row.result === 'queued' && !row.checkout) {
          if (row.stopRequested) ready(dir, graphId, row);
          else fail(dir, row, error);
        }
        return undefined;
      }
    });
    if (!first) return;
    // Phase 2: long-running operations must never hold the graph lock.
    let warning: string | undefined;
    try {
      // Name the reason before any checkout: the shim refuses a symlinked
      // spec or cwd component with only exit code 1 (Invariant 8).
      for (const path of [
        workPath(dir, graphId, id, 'launch.json'),
        first.worktree!.path,
      ]) {
        const link = symlinkedComponent(path);
        if (link)
          throw new Error(`Worker path goes through a symlink: ${link}`);
      }
      // The version check runs a CLI (up to 5 s): also outside the lock.
      await addPlannedWorktree(dir, first.worktree!, (repoPath, args) =>
        checkout(dir, graphId, id, repoPath, args),
      );
      warning = await checkVersion(
        getHarness(first.harness, {
          genericHarnesses: loadGenericHarnesses(dir),
        }),
        workerEnv(id, options.startupToken),
      );
    } catch (error) {
      withGraphLock(dir, graphId, () => {
        const row = readWork(dir, graphId, id);
        if (row.result === 'queued' && !row.checkout) {
          if (row.stopRequested) ready(dir, graphId, row);
          else fail(dir, row, error);
        }
      });
      return;
    }
    // Phase 3 (locked): recheck everything, then register and spawn.
    withGraphLock(dir, graphId, () => {
      const row = readWork(dir, graphId, id);
      try {
        const checked = ready(dir, graphId, row);
        if (!checked || !row.worktree) return;
        const { adapter, readOnly, autonomy } = checked;
        const cwd = worktreeCwd(dir, row.worktree);
        excludeResults(dir, row);
        const env = workerEnv(id, options.startupToken);
        row.versionWarning = warning;
        if (row.versionWarning)
          appendEvent(dir, graphId, {
            ts: new Date().toISOString(),
            type: 'work',
            by: 'launcher',
            node: row.node,
            work: id,
            item: row.item,
            round: row.round,
            harness: row.harness,
            note: row.versionWarning,
          });
        const lastMessagePath =
          row.harness === 'codex'
            ? workPath(dir, graphId, id, 'last.md')
            : undefined;
        const specPath = workPath(dir, graphId, id, 'launch.json');
        writeJson(specPath, {
          id,
          launchToken: row.launchToken,
          argv: adapter.command({
            brief: row.brief,
            cwd,
            model: row.model,
            readOnly,
            lastMessageFile: lastMessagePath,
          }),
          cwd,
          kind: row.kind,
          readOnly,
          deadlineMs: autonomy.budget.workerMinutes * minuteMs,
          graceMs,
          logPath: workPath(dir, graphId, id, 'log'),
          pidPath: workPath(dir, graphId, id, 'pid'),
          exitPath: workPath(dir, graphId, id, 'exit.json'),
          resultPath: workPath(dir, graphId, id, 'result.json'),
          ...(lastMessagePath ? { lastMessagePath } : {}),
        });
        row.result = 'running';
        row.startedAt = new Date().toISOString();
        // Invariants 1, 2: this is the only worker launch path. Both row and event
        // are durable before spawn; failures cannot leave an uncounted process.
        writeJson(workPath(dir, graphId, id), row);
        appendEvent(dir, graphId, {
          ts: row.startedAt,
          type: 'work',
          by: 'launcher',
          node: row.node,
          work: id,
          item: row.item,
          round: row.round,
          harness: row.harness,
          result: 'running',
        });
        if (!existsSync(shimPath))
          throw new Error(`Worker shim unavailable: ${shimPath}`);
        const child = spawn(process.execPath, [shimPath, specPath], {
          detached: true,
          stdio: 'ignore',
          cwd,
          env,
        });
        if (child.pid) {
          // Invariant 3/D: publish the shim identity in the spawn lock, closing
          // the normal gap before the detached shim writes its pid file.
          row.shim = {
            pid: child.pid,
            startTime: processStartTime(child.pid) ?? '',
          };
          writeJson(workPath(dir, graphId, id), row);
        }
        child.once('error', (error) => spawnFailed(dir, graphId, id, error));
        child.once('exit', (code) =>
          spawnFailed(
            dir,
            graphId,
            id,
            new Error(`Worker shim exited before writing pid (code ${code})`),
          ),
        );
        child.unref(); // Never await the shim; it owns the process and deadline.
      } catch (error) {
        if (!row.shim) fail(dir, row, error);
      }
    });
  }
  function notifyFinished(dir: string, graphId: string) {
    const notifier = options.prepareSwarmNotification?.(basename(dir), graphId);
    if (!notifier) return;
    const notices = withGraphLock(dir, graphId, () => {
      const pending: {
        node: string;
        counts: { delivered: number; failed: number };
        recipients: string[];
        rejected?: SwarmRejection[];
      }[] = [];
      const graph = readGraph(dir, graphId),
        rows = listWork(dir, graphId);
      // Claim before any PTY write: a crash may lose a notice, never repeat it.
      const claim = (
        node: string,
        key: string,
        notice: Omit<(typeof pending)[number], 'node' | 'recipients'>,
      ) => {
        if (
          graph.events.some(
            (e) =>
              e.type === 'swarm-notified' && e.node === node && e.note === key,
          )
        )
          return;
        const recipients = notifier.recipients();
        if (!recipients.length) return;
        const event = {
          ts: new Date().toISOString(),
          type: 'swarm-notified' as const,
          by: 'launcher' as const,
          node,
          note: key,
        };
        appendEvent(dir, graphId, event);
        graph.events.push(event);
        pending.push({ node, recipients, ...notice });
      };
      for (const [node, state] of Object.entries(graph.nodes)) {
        if (!state.swarm) continue;
        const items = swarmItems(rows, node);
        if (!items.length) continue;
        const reviewer = state.swarm.reviewer;
        if (!reviewer) {
          if (!items.every((i) => i.finished)) continue;
          const delivered = items.filter(
            (i) => i.current.result === 'delivered',
          ).length;
          claim(
            node,
            `${node}:${items
              .map((i) => i.current.id)
              .sort()
              .join(',')}`,
            { counts: { delivered, failed: items.length - delivered } },
          );
          continue;
        }
        // With a reviewer an item is terminal only in the review sense: GO,
        // a failed implementation, or a rejected review (autonomy is then
        // off). A pending review blocks the completion notice (as swarm wait).
        const verified = verifiedWork(dir);
        const states = items
          .map((i) => ({
            item: i.item,
            id: i.current.id,
            round: i.current.round,
            state: !i.finished
              ? ('pending' as const)
              : i.current.result !== 'delivered'
                ? ('failed' as const)
                : (() => {
                    const review = reviewState(
                      graph,
                      rows,
                      reviewer,
                      i.current,
                      verified,
                    );
                    return review === 'failed' ? 'rejected' : review;
                  })(),
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        // A rejection gets its own notice at once, never "continue".
        for (const r of states.filter((r) => r.state === 'rejected'))
          claim(node, `${node}:rejected:${r.id}`, {
            counts: { delivered: 0, failed: 1 },
            rejected: [
              {
                item: r.item,
                round: r.round,
                rounds: state.swarm.rounds ?? DEFAULT_REVIEW_ROUNDS,
              },
            ],
          });
        if (states.some((r) => r.state === 'pending' || r.state === 'rejected'))
          continue;
        claim(
          node,
          `${node}:${states.map((r) => `${r.id}=${r.state}`).join(',')}`,
          {
            counts: {
              delivered: states.filter((r) => r.state === 'verified').length,
              failed: states.filter((r) => r.state === 'failed').length,
            },
          },
        );
      }
      return pending;
    });
    for (const { node, counts, recipients, rejected } of notices)
      if (rejected) notifier.send(node, counts, recipients, rejected);
      else notifier.send(node, counts, recipients);
  }
  // Public for deterministic offline tests. A timer tick never escapes an error,
  // and overlapping calls on this launcher cannot launch the same queue twice.
  async function runTick() {
    const checks: {
      dir: string;
      graphId: string;
      observed: ReturnType<typeof observeWork>;
    }[] = [];
    const products: string[] = [];
    try {
      // The worker shim refuses every symlinked path component (Invariant 8),
      // so canonicalize the home itself (e.g. /tmp -> /private/tmp on macOS).
      // Symlinks inside the home stay refused by productDir and the shim.
      const root = realpathSync(home);
      for (const product of readdirSync(root, { withFileTypes: true })) {
        if (!product.isDirectory()) continue;
        try {
          const dir = productDir(root, product.name);
          readProduct(dir);
          products.push(dir);
          for (const graphId of supervisedGraphs(dir)) {
            try {
              checks.push({
                dir,
                graphId,
                observed: observeWork(dir, graphId),
              });
            } catch {
              /* One corrupt graph cannot hide its neighbours. */
            }
          }
        } catch {
          /* Continue the other products. */
        }
      }
    } catch {
      /* Home may not exist yet. */
    }
    // Observe registry identities before the single ps scan. A concurrent shim
    // or launcher publication invalidates that baseline under the graph lock.
    const snapshot = await processSnapshot();
    const reconciled: typeof checks = [];
    for (const { dir, graphId, observed } of checks) {
      try {
        await checkWork(dir, graphId, {
          snapshot,
          observed,
          escalations,
          minuteMs,
          graceMs,
        });
        reconciled.push({ dir, graphId, observed });
      } catch {
        /* Retry this graph next tick; continue the other graphs. */
      }
    }
    // No network fetch, checkout or version process may age the shared snapshot
    // before another graph's signals/reconciliation have been applied.
    for (const { dir, graphId } of reconciled) {
      try {
        // Queue due reviews and ingest verdicts before this tick's launches.
        reviewTick(dir, graphId, mirror);
      } catch {
        /* Retry next tick; launches continue. */
      }
      try {
        // Ingest the lessons of finished rows (result.json, LESSON lines).
        lessonTick(dir, graphId, mirror);
      } catch {
        /* Retry next tick; launches continue. */
      }
      try {
        for (const row of listWork(dir, graphId).filter(
          (r) => r.result === 'queued',
        ))
          await launch(dir, graphId, row.id);
        notifyFinished(dir, graphId);
      } catch {
        /* Retry next tick. */
      }
    }
    // Mirror after every row change this tick observed or made: reconciliation,
    // launches and stops requested since the last tick (CLI or API).
    for (const dir of products) {
      try {
        mirror.sync(dir);
      } catch {
        /* The files stay authoritative; the next tick retries the mirror. */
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
    mirror,
    start() {
      if (!timer) {
        void tick().catch(() => {}); // Reconcile immediately on restart.
        timer = setInterval(() => {
          void tick().catch(() => {
            /* Retry next tick. */
          });
        }, intervalMs);
        timer.unref();
      }
    },
    /** Stops the timer and waits for an in-flight tick, so no tick runs after. */
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await ticking?.catch(() => {});
      if (!options.mirror) mirror.close();
    },
  };
}
