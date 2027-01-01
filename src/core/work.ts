import { descendantPids } from './processes.js';
import { randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import {
  atomicWrite,
  isMissing,
  readJson,
  safePath,
  text,
  validateId,
  writeJson,
} from './files.js';
import { appendEvent, appendEventsAtomic, readGraph, save } from './graphs.js';
import { withGraphLock } from './lock.js';
import { getHarness, loadGenericHarnesses } from './harnesses/index.js';
import { assertRoleAllowed, roleOfWork } from './harnesses/roles.js';
import type { HarnessAdapter } from './harnesses/types.js';
import type { GraphEvent, WorkRow } from './types.js';

export type { WorkRow } from './types.js';
export interface ProcessIdentity {
  pid: number;
  startTime: string;
}
export interface EscapedGroup {
  pgid: number;
  members: ProcessIdentity[];
}
export interface WorkPid {
  launchToken: string;
  shim: ProcessIdentity;
  holder: (ProcessIdentity & { pgid: number }) | null;
  harness: ProcessIdentity | null;
  escapedGroups?: EscapedGroup[];
  /** Tracking overflow cannot prove every escaped writer gone. */
  escapedTrackingError?: string;
}
export interface WorkExit {
  launchToken: string;
  code: number | null;
  signal: string | null;
  reason: 'done' | 'deadline' | 'stopped';
  commit: string | null;
  commitError?: string;
  resultError?: string;
  warnings?: string[];
  finishedAt: string;
}
// Invariant 8: validate identifiers before path use; never follow managed symlinks.
export function workPath(dir: string, graph: string, id: string, ext = 'json') {
  validateId(graph);
  validateId(id);
  if (!/^w-[0-9a-f]{8}$/.test(id)) throw new Error('Invalid work id');
  if (
    ![
      'json',
      'brief.md',
      'launch.json',
      'pid',
      'log',
      'result.json',
      'exit.json',
      'last.md',
    ].includes(ext)
  )
    throw new Error('Invalid work file');
  return safePath(dir, 'work', graph, `${id}.${ext}`);
}
export function workGraphs(dir: string) {
  try {
    return readdirSync(safePath(dir, 'work'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (error) {
    // Invariant 12: old products need no work folder or migration.
    if (isMissing(error)) return [];
    throw error;
  }
}
export function readWork(dir: string, graph: string, id: string): WorkRow {
  const row = readJson<WorkRow>(workPath(dir, graph, id));
  if (row.id !== id || row.graph !== graph)
    throw new Error('Work id does not match its file');
  try {
    row.lastOutputAt = statSync(
      workPath(dir, graph, id, 'log'),
    ).mtime.toISOString();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return row;
}
export function listWork(dir: string, graph: string): WorkRow[] {
  validateId(graph);
  let files: string[];
  try {
    files = readdirSync(safePath(dir, 'work', graph));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return files
    .filter((f) => /^w-[0-9a-f]{8}\.json$/.test(f))
    .map((f) => readWork(dir, graph, f.slice(0, -5)))
    .sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
}
export function liveWork(dir: string, graph: string) {
  return listWork(dir, graph).filter(
    (r) => r.result === 'queued' || r.result === 'running',
  );
}
function assertNone(rows: WorkRow[]) {
  if (rows.length)
    throw new Error(
      `Stop the ${rows.length} running agent${rows.length === 1 ? '' : 's'} first`,
    );
}
// Invariant 7: callers check before any lifecycle side effect; these reads do not lock.
export function assertNoLiveWork(dir: string, graph: string) {
  assertNone(liveWork(dir, graph));
}
export function assertNoLiveWorktree(dir: string, path: string) {
  assertNone(
    workGraphs(dir)
      .flatMap((g) => liveWork(dir, g))
      .filter((r) => r.worktree?.path === path),
  );
}
export type WorkInput = Pick<
  WorkRow,
  'node' | 'item' | 'round' | 'kind' | 'harness' | 'brief'
> &
  Partial<
    Pick<
      WorkRow,
      | 'model'
      | 'branchPrefix'
      | 'repo'
      | 'paths'
      | 'worktree'
      | 'reviewOf'
      | 'head'
      | 'fixOf'
    >
  >;

// Call only while holding the graph lock; batches preflight every input before writes.
export function validateWorkLocked(
  dir: string,
  graphId: string,
  input: WorkInput,
) {
  const graph = readGraph(dir, graphId);
  if (graph.archivedAt)
    throw new Error('Cannot reserve work on an archived graph');
  validateId(input.node);
  if (!Object.hasOwn(graph.nodes, input.node))
    throw new Error(`Unknown node: ${input.node}`);
  validateId(input.item);
  if (!Number.isInteger(input.round) || input.round < 1)
    throw new Error('Round must be a positive integer');
  if (!['classify', 'implement', 'review'].includes(input.kind))
    throw new Error('Invalid work kind');
  text(input.brief, 'Brief', true);
  if (input.model !== undefined) text(input.model, 'Model', true);
  if (input.repo !== undefined) validateId(input.repo);
  if (input.branchPrefix !== undefined)
    text(input.branchPrefix, 'Branch prefix', true);
  const adapter = getHarness(input.harness, {
    genericHarnesses: loadGenericHarnesses(dir),
  });
  // A reviewer-only harness is refused here, before any row exists.
  assertRoleAllowed(adapter, roleOfWork(input.kind));
  if (
    liveWork(dir, graphId).some(
      (r) =>
        r.node === input.node &&
        r.item === input.item &&
        r.round === input.round,
    )
  )
    throw new Error(
      'Work already queued or running for this node, item and round',
    );
  safePath(dir, 'work', graphId);
  return adapter;
}
export function reserveWork(
  dir: string,
  graphId: string,
  input: WorkInput,
): WorkRow {
  return withGraphLock(dir, graphId, () =>
    reserveWorkLocked(dir, graphId, input),
  );
}
/** Caller holds the graph lock; never nest withGraphLock. Starts no process. */
export function reserveWorkLocked(
  dir: string,
  graphId: string,
  input: WorkInput,
): WorkRow {
  const row = prepareWorkLocked(dir, graphId, input);
  // Swarm invariant 6: registration persists first and starts no process.
  writeJson(workPath(dir, graphId, row.id), row);
  atomicWrite(workPath(dir, graphId, row.id, 'brief.md'), row.brief);
  appendEvent(dir, graphId, reservationEvent(row));
  return row;
}
function prepareWorkLocked(
  dir: string,
  graphId: string,
  input: WorkInput,
): WorkRow {
  const adapter = validateWorkLocked(dir, graphId, input);
  return {
    ...input,
    id: `w-${randomBytes(4).toString('hex')}`,
    graph: graphId,
    sandboxed: adapter.sandbox.sandboxed,
    launchToken: randomBytes(32).toString('hex'),
    branchPrefix: input.branchPrefix ?? `swarm/${input.node}/`,
    result: 'queued',
    createdAt: new Date().toISOString(),
    tokens: null,
    minutes: null,
  };
}
function reservationEvent(row: WorkRow): GraphEvent {
  return {
    ts: row.createdAt,
    type: 'work',
    by: 'mg',
    node: row.node,
    work: row.id,
    item: row.item,
    round: row.round,
    harness: row.harness,
    result: 'queued',
  };
}
/** Caller holds the graph lock throughout validation, publication and rollback. */
export function reserveWorkBatchLocked(
  dir: string,
  graphId: string,
  inputs: WorkInput[],
): WorkRow[] {
  const rows = inputs.map((input) => prepareWorkLocked(dir, graphId, input));
  const created: string[] = [];
  try {
    for (const row of rows) {
      const path = workPath(dir, graphId, row.id);
      const brief = workPath(dir, graphId, row.id, 'brief.md');
      // Never overwrite or remove a pre-existing file, even on an id collision.
      if (existsSync(path) || existsSync(brief))
        throw new Error('Work id collision; retry the command');
      writeJson(path, row);
      created.push(path);
      atomicWrite(brief, row.brief);
      created.push(brief);
    }
    // Publish the event batch only after all rows and briefs exist. Atomic
    // replacement also leaves the event stream unchanged if its write fails.
    if (rows.length)
      appendEventsAtomic(dir, graphId, rows.map(reservationEvent));
  } catch (error) {
    // Swarm invariant 1: this is the only place rows are removed. These files
    // belong to this uncommitted batch, are queued and unlaunched, and the graph
    // lock is still held: no launcher could have seen them to start a worker.
    for (const path of created) rmSync(path);
    throw error;
  }
  return rows;
}
export function processStartTime(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    return (
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      })
        .trim()
        .split(/\s+/)
        .join(' ') || undefined
    );
  } catch {
    return undefined;
  }
}
export type ProcessSnapshot = ReadonlyMap<
  number,
  ProcessIdentity & { pgid: number; ppid?: number }
> | null;
const snapshotArgs = ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='];
function parseSnapshot(
  output: string,
  parents = true,
): NonNullable<ProcessSnapshot> {
  const snapshot = new Map<
    number,
    ProcessIdentity & { pgid: number; ppid?: number }
  >();
  for (const line of output.split('\n')) {
    const fields = line.trim().split(/\s+/);
    const pid = fields.shift()!;
    const ppid = parents ? Number(fields.shift()) : undefined;
    const [pgid, state, ...started] = fields;
    if (Number(pid) > 0 && state && !state.startsWith('Z'))
      snapshot.set(Number(pid), {
        pid: Number(pid),
        pgid: Number(pgid),
        ...(parents ? { ppid } : {}),
        startTime: started.join(' '),
      });
  }
  return snapshot;
}
/** Absence is evidence only from a successful full listing that includes us. */
function parseProcessListing(output: string, parents = true): ProcessSnapshot {
  const snapshot = parseSnapshot(output, parents);
  return snapshot.has(process.pid) ? snapshot : null;
}
/** CLI/API stops need the same fresh, complete snapshot as reconciliation. */
export function processSnapshotSync(): ProcessSnapshot {
  try {
    return parseProcessListing(
      execFileSync('ps', snapshotArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
        maxBuffer: 8 * 1024 * 1024,
      }),
    );
  } catch {
    return null;
  }
}
/** null means ps failed or its listing could not even observe this process. */
export function processSnapshot(): Promise<ProcessSnapshot> {
  return new Promise<ProcessSnapshot>((done) => {
    execFile(
      'ps',
      snapshotArgs,
      {
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, output) => {
        if (error) return done(null);
        done(parseProcessListing(output));
      },
    ).stdin?.end();
  }).catch(() => null);
}
/** Invariants 2–3: only a verified leader proves ownership; only its absence
 * AND an empty group prove death. Surviving members without that leader are
 * neither ours to signal nor gone. Full snapshot readers require our own pid,
 * returning null on failure; failed ps never proves either condition. */
export function groupState(
  holder: ProcessIdentity & { pgid: number },
  snapshot: ProcessSnapshot,
): 'alive-leader' | 'gone' | 'unknown' {
  if (!snapshot) return 'unknown';
  const leader = snapshot.get(holder.pid);
  if (processAlive(holder, snapshot))
    return holder.pid > 0 &&
      holder.pgid === holder.pid &&
      leader?.pgid === holder.pid
      ? 'alive-leader'
      : 'unknown';
  // '' always means unknown identity and must NEVER authorize a signal. A
  // SUCCESSFUL snapshot with neither this pid nor a member with pgid == pid
  // does prove it gone: a process that no longer exists cannot come back.
  if (!holder.startTime && leader) return 'unknown';
  return [...snapshot.values()].some((p) => p.pgid === holder.pgid)
    ? 'unknown'
    : 'gone';
}
export function processAlive(
  identity: ProcessIdentity | null | undefined,
  snapshot?: ProcessSnapshot,
) {
  return (
    snapshot !== null &&
    !!identity &&
    !!identity.startTime &&
    (snapshot
      ? snapshot.get(identity.pid)?.startTime
      : processRunning(identity) === true
        ? identity.startTime
        : undefined) === identity.startTime
  );
}
export function readWorkPid(dir: string, row: WorkRow): WorkPid | undefined {
  try {
    const pid = readJson<WorkPid>(workPath(dir, row.graph, row.id, 'pid'));
    return pid.launchToken === row.launchToken ? pid : undefined;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}
export function signalShim(
  dir: string,
  row: WorkRow,
  snapshot?: ProcessSnapshot,
) {
  const pid = readWorkPid(dir, row);
  // The tick snapshot may veto a signal, but never authorize one by itself.
  return (
    !!pid &&
    (snapshot === undefined || processAlive(pid.shim, snapshot)) &&
    signalProcess(pid.shim, 'SIGTERM')
  );
}
/** Synchronous check immediately before EACH signal; never reuse a tick snapshot.
 * Ordinary groups require their verified leader. Escaped groups alone may use a
 * verified member: its live identity pins the pgid against group-id reuse. */
export function signalProcess(
  identity: ProcessIdentity,
  signal: NodeJS.Signals,
  group?: { pgid: number; member?: boolean },
): boolean {
  if (
    !identity.startTime ||
    !Number.isInteger(identity.pid) ||
    identity.pid <= 0
  )
    return false;
  if (
    group &&
    (!Number.isInteger(group.pgid) ||
      group.pgid <= 0 ||
      (!group.member && group.pgid !== identity.pid))
  )
    return false;
  let current: NonNullable<ProcessSnapshot>;
  try {
    current = parseSnapshot(
      execFileSync(
        'ps',
        ['-o', 'pid=,pgid=,stat=,lstart=', '-p', String(identity.pid)],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 1000,
        },
      ),
      false,
    );
  } catch {
    return false;
  }
  if (
    !processAlive(identity, current) ||
    (group && current.get(identity.pid)?.pgid !== group.pgid)
  )
    return false;
  try {
    process.kill(group ? -group.pgid : identity.pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}
/** Walk only a verified root, so a reused holder pid cannot capture strangers. */
export function escapedDescendants(
  holder: NonNullable<WorkPid['holder']>,
  snapshot: ProcessSnapshot,
): EscapedGroup[] {
  if (!snapshot || groupState(holder, snapshot) !== 'alive-leader') return [];
  const descendants = descendantPids(
    [...snapshot.values()].map((p) => [p.pid, p.ppid ?? 0, p.pgid]),
    holder.pid,
  );
  const groups = new Set(
    [...snapshot.values()]
      .filter((p) => descendants.has(p.pid))
      .map((p) => p.pgid),
  );
  return [...groups]
    .filter((pgid) => pgid > 0 && pgid !== holder.pgid)
    .map((pgid) => ({
      pgid,
      members: [...snapshot.values()]
        .filter((p) => p.pgid === pgid && descendants.has(p.pid) && p.startTime)
        .map(({ pid, startTime }) => ({ pid, startTime })),
    }));
}
/** Bounded durable history; never evict a still potentially live identity. */
export function mergeEscapedGroups(
  recorded: EscapedGroup[] = [],
  fresh: EscapedGroup[] = [],
): EscapedGroup[] {
  const groups = new Map<number, EscapedGroup>();
  for (const group of [...recorded, ...fresh]) {
    if (!groups.has(group.pgid)) {
      if (groups.size >= 64)
        throw new Error('Escaped group tracking limit exceeded');
      groups.set(group.pgid, { pgid: group.pgid, members: [] });
    }
    const members = groups.get(group.pgid)!.members;
    for (const member of group.members) {
      if (
        members.some(
          (m) => m.pid === member.pid && m.startTime === member.startTime,
        )
      )
        continue;
      members.push(member);
    }
  }
  return [...groups.values()];
}
export function escapedGroupsAlive(
  groups: EscapedGroup[] = [],
  snapshot: ProcessSnapshot,
): boolean | undefined {
  if (!groups.length) return false;
  if (!snapshot) return undefined;
  if (
    groups.some((group) =>
      group.members.some(
        (member) =>
          processAlive(member, snapshot) &&
          snapshot.get(member.pid)?.pgid === group.pgid,
      ),
    )
  )
    return true;
  // As for holder groups, unmatched survivors prove neither ownership nor death.
  return groups.some((group) =>
    [...snapshot.values()].some((p) => p.pgid === group.pgid),
  )
    ? undefined
    : false;
}
export function killEscapedGroups(groups: EscapedGroup[]) {
  let sent = false;
  for (const group of groups)
    for (const member of group.members)
      if (
        signalProcess(member, 'SIGKILL', { pgid: group.pgid, member: true })
      ) {
        sent = true;
        break;
      }
  return sent;
}

/**
 * Whether a recorded process is running (not a zombie) with its recorded OS
 * start time. undefined: ps is unavailable, so it cannot be decided.
 */
export function processRunning(identity: ProcessIdentity): boolean | undefined {
  if (!identity.startTime) return undefined;
  try {
    const snapshot = parseProcessListing(
      execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat=,lstart='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
        maxBuffer: 8 * 1024 * 1024,
      }),
      false,
    );
    return snapshot ? processAlive(identity, snapshot) : undefined;
  } catch {
    // Any failure (including exit 1) is unknown, never proof of death.
    return undefined;
  }
}
/**
 * Stop a live checkout: the holder ignores TERM and leads the group of git
 * and its hooks, so a verified holder makes KILL to its group safe. Returns
 * true once nothing of the checkout runs any more, false if that cannot be
 * shown (then the row must stay live).
 */
function stopCheckout(checkout: NonNullable<WorkRow['checkout']>) {
  const state = groupState(checkout, processSnapshotSync());
  if (state !== 'alive-leader') return state === 'gone';
  if (!signalProcess(checkout, 'SIGKILL', { pgid: checkout.pgid }))
    return false;
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const state = groupState(checkout, processSnapshotSync());
    if (state === 'gone') return true;
    if (state === 'unknown') return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return false;
}
export function requestStop(dir: string, graph: string, id: string) {
  return withGraphLock(dir, graph, () => {
    const row = readWork(dir, graph, id);
    if (
      row.result === 'queued' &&
      row.checkout &&
      !stopCheckout(row.checkout)
    ) {
      // Invariant 7: a checkout that may still run keeps the row queued
      // (live, so delete and archive still refuse); the launcher sets it
      // stopped once its checkout has ended, instead of spawning.
      row.stopRequested = true;
      writeJson(workPath(dir, graph, id), row);
    } else if (row.result === 'queued') {
      // The checkout (if any) is verified gone: liveness, never age.
      delete row.checkout;
      row.result = 'stopped';
      row.reason = 'stopped before start';
      row.finishedAt = new Date().toISOString();
      // Audit before terminal metadata, guarded under the same lock: recovery
      // after either write produces one terminal event, including queued stops.
      const prior = readGraph(dir, graph).events.find(
        (e) =>
          e.type === 'work' &&
          e.work === id &&
          ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
      );
      if (prior) row.finishedAt = prior.ts;
      else
        appendEvent(dir, graph, {
          ts: row.finishedAt,
          type: 'work',
          by: 'mg',
          work: id,
          node: row.node,
          item: row.item,
          round: row.round,
          harness: row.harness,
          result: 'stopped',
          reason: row.reason,
        });
      writeJson(workPath(dir, graph, id), row);
    } else if (row.result === 'running') {
      row.stopRequested = true;
      writeJson(workPath(dir, graph, id), row);
      signalShim(dir, row);
    }
    return row;
  });
}
export function stopAll(dir: string, graph: string) {
  return liveWork(dir, graph).map((r) => requestStop(dir, graph, r.id));
}
function optionalText(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return '';
    throw error;
  }
}
export function applyExit(
  dir: string,
  graphId: string,
  id: string,
  adapterParse: HarnessAdapter['parse'],
) {
  return withGraphLock(dir, graphId, () =>
    applyExitLocked(dir, graphId, id, adapterParse),
  );
}
/** Caller must hold withGraphLock and establish that all recorded processes are gone. */
export function applyExitLocked(
  dir: string,
  graphId: string,
  id: string,
  adapterParse: HarnessAdapter['parse'],
) {
  const row = readWork(dir, graphId, id);
  if (row.result !== 'running') return row;
  let exit: WorkExit;
  try {
    exit = readJson<WorkExit>(workPath(dir, graphId, id, 'exit.json'));
  } catch (error) {
    if (isMissing(error)) return row;
    throw error;
  }
  if (exit.launchToken !== row.launchToken || row.applied === row.launchToken)
    return row;
  if (
    !['done', 'deadline', 'stopped'].includes(exit.reason) ||
    !Number.isFinite(Date.parse(exit.finishedAt))
  )
    throw new Error('Invalid work exit');
  let result: WorkRow['result'] = 'failed';
  let reason: string | undefined;
  if (exit.reason === 'deadline' || exit.reason === 'stopped') {
    result = 'stopped';
    reason = exit.reason;
  } else if (exit.commitError) reason = exit.commitError;
  else if (exit.code === 0) {
    if (row.kind === 'implement' && exit.commit === null) reason = 'no changes';
    else result = 'delivered';
  } else
    reason = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
  if (reason) reason = reason.replace(/[\r\n]+/g, ' ').slice(0, 1000);
  const parsed = adapterParse(optionalText(workPath(dir, graphId, id, 'log')));
  const tokens = parsed.tokens ?? null;
  const minutes = row.startedAt
    ? Math.round(
        (Date.parse(exit.finishedAt) - Date.parse(row.startedAt)) / 6000,
      ) / 10
    : null;
  let summary: string | undefined;
  // A review runs in the implementer's worktree: its result.json is not the
  // reviewer's; the verdict comes from the reviewer's own output.
  const report =
    row.kind === 'review'
      ? ''
      : optionalText(workPath(dir, graphId, id, 'result.json'));
  if (report) {
    const value = JSON.parse(report) as { summary?: unknown };
    if (typeof value.summary === 'string') summary = value.summary;
  }
  const graph = readGraph(dir, graphId),
    node = graph.nodes[row.node];
  if (!node) throw new Error(`Unknown node: ${row.node}`);
  // Invariant 6: evidence is the durable application marker. Save graph before
  // row; retrying between those writes cannot double usage or evidence.
  if (!(node.evidence ?? []).some((e) => e.work === id)) {
    (node.evidence ??= []).push({
      ts: exit.finishedAt,
      work: id,
      summary: `${row.item} (round ${row.round}, ${row.harness}): ${summary || parsed.summary || result}`,
      ok: result === 'delivered',
    });
    if (graph.autonomy) {
      graph.autonomy.used.workers++;
      if (tokens === null) graph.autonomy.used.tokensUnknownRuns++;
      else graph.autonomy.used.tokens += tokens;
    }
    save(dir, graph);
  }
  // Repair a crash after graph save but before event append too. No status:
  // work outcomes must never look like node marks to the autonomy tamper check.
  if (
    !graph.events.some(
      (e) =>
        e.type === 'work' &&
        e.work === id &&
        ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
    )
  ) {
    appendEvent(dir, graphId, {
      ts: exit.finishedAt,
      type: 'work',
      by: 'launcher',
      node: row.node,
      work: id,
      item: row.item,
      round: row.round,
      harness: row.harness,
      result,
      reason,
      tokens,
      minutes,
    });
  }
  Object.assign(row, {
    result,
    reason,
    tokens,
    minutes,
    finishedAt: exit.finishedAt,
    commit: exit.commit,
    applied: row.launchToken,
  });
  writeJson(workPath(dir, graphId, id), row);
  return row;
}
