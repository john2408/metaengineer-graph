import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { turnOffLocked } from './autonomy.js';
import { isMissing } from './files.js';
import { appendEvent, readGraph } from './graphs.js';
import { getHarness, loadGenericHarnesses } from './harnesses/index.js';
import { openLedger } from './ledger.js';
import { withGraphLock } from './lock.js';
import { agentId, type LedgerMirror } from './mirror.js';
import {
  readSwarmItems,
  swarmBrief,
  swarmItems,
  type SwarmItem,
} from './swarm.js';
import type { Graph, WorkRow } from './types.js';
import { listWork, reserveWorkLocked, workPath } from './work.js';
import { worktreeCwd } from './worktrees.js';

/**
 * Per-item review (plan §6). After an implement row is delivered with a
 * commit, the server queues one read-only review row on the swarm's
 * `reviewer` harness in the same worktree, bound to that commit (`head`).
 * When the review ends, the server reads the verdict from the reviewer's own
 * output (never from a file in the worktree, which the implementer could
 * write) and ingests it into the ledger `verdicts` table through its single
 * writer. GO sets `verified_done_at`; NO_GO queues the next implement round
 * with the findings on the same branch; NO_GO in the last round, or a review
 * without a verdict bound to the current head, stops autonomy for a human.
 */
export const DEFAULT_REVIEW_ROUNDS = 3;
const MAX_FINDINGS = 16_000;

export interface ReviewOutcome {
  verdict: 'GO' | 'NO_GO';
  findings: string;
}
export interface VerdictRow {
  agent: string;
  reviewer_agent: string;
  head_sha: string;
  verdict: 'GO' | 'NO_GO';
  file: string | null;
  at: string;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim();
}
function optionalText(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
const reviewText = (item: SwarmItem | undefined, round: number) =>
  item?.reviews?.[Math.min(round, item.reviews.length) - 1];

export function reviewBrief(
  row: WorkRow,
  head: string,
  item: SwarmItem | undefined,
) {
  const extra = reviewText(item, row.round)?.replaceAll('{{head}}', head);
  return `Review: ${item?.title ?? row.item}\nItem: ${row.item}; round: ${row.round}; head: ${head}\n\n${extra ? `${extra}\n\n` : ''}Reviewer rule: you run read-only; do not edit files, commit or run mg. Review branch ${row.worktree!.branch} at commit ${head} against ${row.worktree!.base}. Write your findings first; the last line of your final message must be exactly "VERDICT: GO ${head}" or "VERDICT: NO_GO ${head}".\n`;
}

/** The reviewer's channel: codex -o writes last.md; others their final message. */
export function verdictSource(dir: string, row: WorkRow) {
  const last = optionalText(workPath(dir, row.graph, row.id, 'last.md'));
  if (last !== undefined) return { ext: 'last.md', text: last };
  const log = optionalText(workPath(dir, row.graph, row.id, 'log')) ?? '';
  const adapter = getHarness(row.harness, {
    genericHarnesses: loadGenericHarnesses(dir),
  });
  // Generic harnesses have no structured final message: their output is it
  // (bounded; the verdict must still be its last non-empty line). Others use
  // the adapter's final message, never the raw log with tool output.
  if (Object.hasOwn(loadGenericHarnesses(dir), row.harness))
    return { ext: 'log', text: log.slice(-MAX_FINDINGS * 2) };
  return { ext: 'log', text: adapter.parse(log).summary ?? '' };
}
/**
 * Only the final non-empty line of the final message counts (trailing
 * LESSON lines are their own channel); findings are the lines before it.
 * A quoted verdict line earlier in the message is just findings text.
 */
export function parseReview(text: string) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => !l.startsWith('LESSON: '));
  while (lines.length && !lines.at(-1)) lines.pop();
  const match = /^VERDICT: (GO|NO_GO) ([0-9a-f]{7,40})$/.exec(
    lines.at(-1) ?? '',
  );
  if (!match) return null;
  return {
    verdict: match[1] as 'GO' | 'NO_GO',
    commit: match[2],
    findings: lines.slice(0, -1).join('\n').trim().slice(0, MAX_FINDINGS),
  };
}
/** The branch head and a clean worktree, read now; a reason when not. */
function checkWorktree(dir: string, review: WorkRow) {
  try {
    const cwd = worktreeCwd(dir, review.worktree!);
    // HEAD must be the reviewed branch (not detached, not another branch)...
    let branch = '';
    try {
      branch = git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    } catch {
      /* Detached HEAD. */
    }
    if (branch !== review.worktree!.branch)
      return `stale verdict: the worktree is not on branch ${review.worktree!.branch}`;
    // ...at the reviewed commit.
    if (git(cwd, 'rev-parse', 'HEAD') !== review.head)
      return 'stale verdict: the branch moved after the review';
    // Any tracked change counts; only untracked harness state in .mg/ and
    // .claude/ (never committed by the shim) is ignored.
    if (
      git(cwd, 'status', '--porcelain', '--untracked-files=all')
        .split('\n')
        .some((l) => l && !/^\?\? "?\.(mg|claude)\//.test(l))
    )
      return 'the worktree changed during the review';
  } catch {
    return 'the reviewed worktree is unavailable';
  }
}

/** A verdict counts only for the exact delivered head, in an unchanged worktree. */
function judge(
  dir: string,
  review: WorkRow,
  implement: WorkRow,
): (ReviewOutcome & { file: string }) | { rejected: string } {
  if (review.result !== 'delivered')
    return {
      rejected: `review ${review.result}${review.reason ? `: ${review.reason}` : ''}`,
    };
  const source = verdictSource(dir, review);
  const parsed = parseReview(source.text);
  if (!parsed)
    return {
      rejected: 'the final line of the review is not a VERDICT line',
    };
  if (!review.head || review.head !== implement.commit)
    return { rejected: 'the review is not bound to the delivered commit' };
  if (!review.head.startsWith(parsed.commit))
    return {
      rejected: `stale verdict: it names ${parsed.commit}, the reviewed head is ${review.head}`,
    };
  const stale = checkWorktree(dir, review);
  if (stale) return { rejected: stale };
  return {
    verdict: parsed.verdict,
    findings: parsed.findings,
    file: relative(dir, workPath(dir, review.graph, review.id, source.ext)),
  };
}

/**
 * Idempotent per review row; GO also verifies the implement agent. `recheck`
 * runs inside the write transaction, right before the first write: a reason
 * means the head or worktree changed, and nothing is written.
 */
export function recordVerdict(
  mirror: LedgerMirror,
  dir: string,
  verdict: VerdictRow,
  recheck: () => string | undefined = () => undefined,
): string | undefined {
  return mirror.write(dir, (db) => {
    if (
      !db
        .prepare('SELECT 1 FROM verdicts WHERE reviewer_agent = ?')
        .get(verdict.reviewer_agent)
    ) {
      const stale = recheck();
      if (stale) return stale;
      db.prepare(
        `INSERT INTO verdicts (agent, reviewer_agent, head_sha, verdict, file, at)
         VALUES (:agent, :reviewer_agent, :head_sha, :verdict, :file, :at)`,
      ).run({ ...verdict });
    }
    if (verdict.verdict !== 'GO') return;
    const changed = db
      .prepare(
        `UPDATE agents SET verified_done_at = coalesce(verified_done_at, ?)
         WHERE id = ?`,
      )
      .run(verdict.at, verdict.agent).changes;
    // Rolled back and retried next tick, once the mirror has the agent row.
    if (!changed) throw new Error(`No ledger agent ${verdict.agent}`);
  });
}

export function listVerdicts(dir: string, graph?: string): VerdictRow[] {
  let ledger;
  try {
    ledger = openLedger(dir, { readOnly: true });
  } catch (error) {
    if (/^No ledger at /.test((error as Error).message)) return [];
    throw error;
  }
  try {
    return ledger.db
      .prepare(
        `SELECT v.agent, v.reviewer_agent, v.head_sha, v.verdict, v.file, v.at
         FROM verdicts v LEFT JOIN agents a ON a.id = v.agent
         LEFT JOIN runs r ON r.id = a.run
         WHERE ? IS NULL OR r.graph = ?
         ORDER BY v.at, v.reviewer_agent`,
      )
      .all(graph ?? null, graph ?? null) as unknown as VerdictRow[];
  } finally {
    ledger.close();
  }
}

/** Ledger agent ids (`<graph>/<work id>`) with verified_done_at set. */
export function verifiedWork(dir: string): Set<string> {
  let ledger;
  try {
    ledger = openLedger(dir, { readOnly: true });
  } catch (error) {
    if (/^No ledger at /.test((error as Error).message)) return new Set();
    throw error;
  }
  try {
    return new Set(
      (
        ledger.db
          .prepare('SELECT id FROM agents WHERE verified_done_at IS NOT NULL')
          .all() as { id: string }[]
      ).map((r) => r.id),
    );
  } finally {
    ledger.close();
  }
}
/**
 * Review state of an item's delivered current implement row: verified (GO in
 * the ledger), failed (a rejected or final NO_GO review, or a reviewer equal
 * to the implementer) or pending.
 */
export function reviewState(
  graph: Graph,
  rows: WorkRow[],
  reviewer: string,
  current: WorkRow,
  verified: Set<string>,
): 'verified' | 'failed' | 'pending' {
  if (verified.has(agentId(current.graph, current.id))) return 'verified';
  if (reviewer === current.harness) return 'failed';
  const ids = new Set(
    rows
      .filter((r) => r.kind === 'review' && r.reviewOf === current.id)
      .map((r) => r.id),
  );
  return graph.events.some(
    (e) =>
      e.type === 'review' &&
      ids.has(e.work ?? '') &&
      (e.verdict === 'rejected' || e.verdict === 'NO_GO'),
  )
    ? 'failed'
    : 'pending';
}

const resolved = (graph: Graph, review: string) =>
  graph.events.some((e) => e.type === 'review' && e.work === review);

function queueReview(
  dir: string,
  graphId: string,
  reviewer: string,
  implement: WorkRow,
  item: SwarmItem | undefined,
) {
  withGraphLock(dir, graphId, () => {
    const rows = listWork(dir, graphId);
    const current = swarmItems(rows, implement.node).find(
      (i) => i.item === implement.item,
    )?.current;
    if (
      current?.id !== implement.id ||
      rows.some((r) => r.kind === 'review' && r.reviewOf === implement.id)
    )
      return;
    // Plan: implementer and reviewer differ. A hand-edited swarm can still
    // name the same harness; never let it review its own work.
    if (reviewer === implement.harness) {
      turnOffLocked(
        dir,
        readGraph(dir, graphId),
        `Review of ${implement.item} round ${implement.round} refused: reviewer ${reviewer} is also the implementer`,
        'supervisor',
      );
      return;
    }
    reserveWorkLocked(dir, graphId, {
      node: implement.node,
      item: implement.item,
      round: implement.round,
      kind: 'review',
      harness: reviewer,
      brief: reviewBrief(implement, implement.commit!, item),
      branchPrefix: implement.branchPrefix,
      ...(implement.repo ? { repo: implement.repo } : {}),
      worktree: implement.worktree,
      reviewOf: implement.id,
      head: implement.commit!,
    });
  });
}

function resolveReview(
  dir: string,
  graphId: string,
  mirror: LedgerMirror,
  rounds: number,
  review: WorkRow,
  implement: WorkRow,
  item: SwarmItem | undefined,
) {
  const judged = judge(dir, review, implement);
  let stale: string | undefined;
  if (!('rejected' in judged)) {
    // The implement row must be in `agents` before GO can verify it.
    mirror.sync(dir);
    // Recheck head and worktree in the same step that writes the verdict;
    // the written sha is the head that check just read.
    stale = recordVerdict(
      mirror,
      dir,
      {
        // Ledger agent keys are graph-scoped (`<graph>/<work id>`).
        agent: agentId(graphId, implement.id),
        reviewer_agent: agentId(graphId, review.id),
        head_sha: review.head!,
        verdict: judged.verdict,
        file: judged.file,
        at: review.finishedAt ?? new Date().toISOString(),
      },
      () => checkWorktree(dir, review),
    );
  }
  const outcome = stale ? { rejected: stale } : judged;
  withGraphLock(dir, graphId, () => {
    const graph = readGraph(dir, graphId);
    if (resolved(graph, review.id)) return;
    const label = `${review.item} round ${review.round}`;
    let reason: string | undefined;
    let stop: string | undefined;
    if ('rejected' in outcome) {
      reason = outcome.rejected;
      stop = `Review of ${label} rejected: ${outcome.rejected}`;
    } else if (outcome.verdict === 'NO_GO') {
      reason = outcome.findings.split('\n')[0] || undefined;
      if (review.round >= rounds)
        stop = `Review of ${label}: NO_GO in the last of ${rounds} rounds; a human decides`;
      else if (!item)
        stop = `Review of ${label}: NO_GO, but the item left the items file`;
      else if (
        !listWork(dir, graphId).some(
          (r) =>
            r.kind === 'implement' &&
            r.node === review.node &&
            r.item === review.item &&
            r.round > review.round,
        )
      ) {
        const round = review.round + 1;
        reserveWorkLocked(dir, graphId, {
          node: implement.node,
          item: implement.item,
          round,
          kind: 'implement',
          harness: implement.harness,
          ...(implement.model ? { model: implement.model } : {}),
          repo: implement.repo,
          branchPrefix: implement.branchPrefix,
          ...(implement.paths ? { paths: implement.paths } : {}),
          // The fix continues on the reviewed branch.
          worktree: implement.worktree,
          fixOf: review.id,
          brief: swarmBrief(
            item,
            round,
            `Review NO_GO at ${review.head} (${review.harness}):\n${outcome.findings || '(no findings given)'}`,
          ),
        });
      }
    }
    if (stop)
      turnOffLocked(dir, graph, stop.replace(/[\r\n]+/g, ' '), 'supervisor');
    appendEvent(dir, graphId, {
      ts: new Date().toISOString(),
      type: 'review',
      by: 'launcher',
      node: review.node,
      work: review.id,
      item: review.item,
      round: review.round,
      harness: review.harness,
      verdict: 'rejected' in outcome ? 'rejected' : outcome.verdict,
      ...(reason
        ? { reason: reason.replace(/[\r\n]+/g, ' ').slice(0, 1000) }
        : {}),
    });
  });
}

/**
 * One server tick for a graph: queue due reviews and ingest finished ones.
 * Only the launcher calls this, after reconciliation and before launches.
 */
export function reviewTick(dir: string, graphId: string, mirror: LedgerMirror) {
  const graph = readGraph(dir, graphId);
  const rows = listWork(dir, graphId);
  for (const [node, state] of Object.entries(graph.nodes)) {
    const swarm = state.swarm;
    if (!swarm?.reviewer || state.owner !== 'agent') continue;
    let items: SwarmItem[] = [];
    try {
      items = readSwarmItems(dir, swarm.items);
    } catch {
      /* Reviews still run; a NO_GO without its item goes to a human. */
    }
    for (const { item, current } of swarmItems(rows, node)) {
      if (
        current.result !== 'delivered' ||
        !current.commit ||
        !current.worktree
      )
        continue;
      const spec = items.find((i) => i.id === item);
      // Follow the supervisor's retry chain: a row replaced by a retry is
      // never judged; its retry (same reviewOf and head) is.
      const review = rows
        .filter(
          (r) =>
            r.kind === 'review' &&
            r.reviewOf === current.id &&
            !rows.some((x) => x.retryOf === r.id),
        )
        .at(-1);
      if (!review) {
        queueReview(dir, graphId, swarm.reviewer, current, spec);
        continue;
      }
      if (review.result === 'queued' || review.result === 'running') continue;
      if (resolved(graph, review.id)) continue;
      resolveReview(
        dir,
        graphId,
        mirror,
        swarm.rounds ?? DEFAULT_REVIEW_ROUNDS,
        review,
        current,
        spec,
      );
    }
  }
}
