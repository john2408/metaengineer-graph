import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './helpers.js';
import { installExample } from '../src/core/examples.js';
import { readGraph, setNode } from '../src/core/graphs.js';
import { turnOn } from '../src/core/autonomy.js';
import { writeJson } from '../src/core/files.js';
import { openLedger } from '../src/core/ledger.js';
import { agentId } from '../src/core/mirror.js';
import { readProduct } from '../src/core/products.js';
import { listVerdicts, parseReview } from '../src/core/review.js';
import { startSwarm, waitSwarm } from '../src/core/swarm.js';
import { listWork, readWork, stopAll, workPath } from '../src/core/work.js';
import type { WorkRow } from '../src/core/types.js';
import { createLauncher } from '../src/server/launcher.js';
import {
  reviewRejectedNotification,
  swarmNotification,
} from '../src/server/terminalPolicy.js';

const script = resolve('bin/mg-fake-harness');
const graph = 'swarm-demo';
let f: ReturnType<typeof fixture>, dir: string;
let launcher: ReturnType<typeof createLauncher>;

async function poll(check: () => boolean, ms = 40000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await launcher.tick();
    if (check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('Review deadline exceeded');
}
const rows = () => listWork(dir, graph);
const implement = () => rows().filter((r) => r.kind === 'implement');
const reviews = () => rows().filter((r) => r.kind === 'review');
const reviewEvents = () =>
  readGraph(dir, graph).events.filter((e) => e.type === 'review');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function verified(id: string) {
  const ledger = openLedger(dir, { readOnly: true });
  try {
    return (
      ledger.db
        .prepare('SELECT verified_done_at FROM agents WHERE id = ?')
        .get(agentId(graph, id)) as
        { verified_done_at: string | null } | undefined
    )?.verified_done_at;
  } finally {
    ledger.close();
  }
}
function role(id: string) {
  const ledger = openLedger(dir, { readOnly: true });
  try {
    return (
      ledger.db
        .prepare('SELECT role FROM agents WHERE id = ?')
        .get(agentId(graph, id)) as { role: string } | undefined
    )?.role;
  } finally {
    ledger.close();
  }
}
/** Implementer: a generic harness running the fake script (the swarm keeps
 * implementer and reviewer different); reviewer: the read-only fake. */
function start(items: object[], rounds?: number) {
  writeJson(join(dir, 'harnesses.json'), {
    impl: { argv: [script, '--cwd', '{{cwd}}', '--brief', '{{brief}}'] },
  });
  writeJson(join(dir, 'product.json'), {
    ...readProduct(dir),
    allowUnsandboxed: true,
  });
  writeJson(join(dir, 'review-items.json'), items);
  setNode(dir, graph, 'work-items', {
    swarm: {
      items: 'file:review-items.json',
      harnesses: ['impl'],
      reviewer: 'fake',
      ...(rounds ? { rounds } : {}),
    },
  });
  startSwarm(dir, graph, 'work-items');
  turnOn(dir, graph, { parallel: 3 });
}

beforeEach(() => {
  f = fixture();
  installExample(f.home, 'swarm-demo');
  dir = join(f.home, 'swarm-demo');
  launcher = createLauncher(f.home, { graceMs: 100 });
});
afterEach(async () => {
  stopAll(dir, graph);
  await poll(
    () => rows().every((r) => !['queued', 'running'].includes(r.result)),
    8000,
  ).catch(() => {});
  launcher.stop();
  if (!rows().some((r) => r.result === 'running')) f.cleanup();
});

it('takes the verdict only from the final line; quoted verdict lines are findings', () => {
  expect(
    parseReview(
      'VERDICT: GO abc1234\nfix a.txt\nVERDICT: NO_GO abcdef1\n\nLESSON: x y\n',
    ),
  ).toEqual({
    verdict: 'NO_GO',
    commit: 'abcdef1',
    findings: 'VERDICT: GO abc1234\nfix a.txt',
  });
  // A real NO_GO followed by a quoted or malformed line is not a verdict.
  for (const text of [
    'VERDICT: NO_GO abcdef1\n> VERDICT: GO abc1234',
    'VERDICT: NO_GO abcdef1\nVERDICT: GO abc1234 as the code prints',
    'VERDICT: GO abc1234\nlooks fine',
    'no verdict here',
    '',
  ])
    expect(parseReview(text)).toBeNull();
});

it('[ps] GO: one read-only review per item, bound to its commit, verifies the worker in the ledger', async () => {
  start([
    {
      id: 'one',
      title: 'One',
      brief: 'FAKE_WRITE one.txt one',
      reviews: ['FAKE_SLEEP 1\nFAKE_VERDICT GO {{head}} looks right'],
    },
  ]);
  await poll(
    () =>
      implement()[0]?.result === 'delivered' &&
      reviews()[0]?.result === 'running',
  );
  // Delivered is not enough: wait needs the review's GO.
  expect(await waitSwarm(dir, graph, 'work-items', 0)).toBe(4);
  await poll(() => reviewEvents().length === 1);
  expect(await waitSwarm(dir, graph, 'work-items', 0)).toBe(0);
  const [work] = implement();
  const [review] = reviews();
  expect(review).toMatchObject({
    kind: 'review',
    harness: 'fake',
    round: 1,
    reviewOf: work.id,
    head: work.commit,
    result: 'delivered',
    commit: null,
  });
  expect(review.worktree).toEqual(work.worktree);
  expect(review.brief).toContain(`VERDICT: GO ${work.commit}`);
  expect(listVerdicts(dir)).toEqual([
    {
      agent: agentId(graph, work.id),
      reviewer_agent: agentId(graph, review.id),
      head_sha: work.commit,
      verdict: 'GO',
      file: `work/${graph}/${review.id}.log`,
      at: review.finishedAt,
    },
  ]);
  expect(verified(work.id)).toBe(review.finishedAt);
  expect(role(review.id)).toBe('reviewer');
  expect(role(work.id)).toBe('worker');
  expect(reviewEvents()[0]).toMatchObject({ work: review.id, verdict: 'GO' });
  expect(readGraph(dir, graph).autonomy?.on).toBe(true);
  // Idempotent: further ticks queue nothing and record nothing twice.
  await launcher.tick();
  await launcher.tick();
  expect(rows()).toHaveLength(2);
  expect(listVerdicts(dir)).toHaveLength(1);
  expect(listVerdicts(dir, 'other-graph')).toEqual([]);
  const cli = spawnSync(
    process.execPath,
    [
      '--import',
      resolve('node_modules/tsx/dist/loader.mjs'),
      resolve('src/cli/index.ts'),
      'verdict',
      'list',
      '--json',
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, METAENGINEER_HOME: f.home },
    },
  );
  expect(cli.status).toBe(0);
  expect(JSON.parse(cli.stdout)).toEqual(listVerdicts(dir));
}, 60000);

it('[ps] NO_GO re-queues the implementer with the findings on the same branch, then GO', async () => {
  start([
    {
      id: 'one',
      title: 'One',
      rounds: ['FAKE_WRITE a.txt v1', 'FAKE_WRITE a.txt v2'],
      reviews: [
        'FAKE_VERDICT NO_GO {{head}} a.txt must say v2',
        'FAKE_VERDICT GO {{head}}',
      ],
    },
  ]);
  await poll(() => reviewEvents().length === 2);
  const [first, second] = implement();
  expect(second).toMatchObject({ round: 2, harness: 'impl' });
  expect(second.brief).toContain('a.txt must say v2');
  expect(second.brief).toContain(`Review NO_GO at ${first.commit}`);
  expect(second.worktree).toEqual(first.worktree);
  expect(git(second.worktree!.path, 'rev-parse', `${second.commit}^`)).toBe(
    first.commit,
  );
  expect(
    listVerdicts(dir).map((v) => [v.agent, v.verdict, v.head_sha]),
  ).toEqual([
    [agentId(graph, first.id), 'NO_GO', first.commit],
    [agentId(graph, second.id), 'GO', second.commit],
  ]);
  expect(verified(first.id)).toBeNull();
  expect(verified(second.id)).toBeTruthy();
  expect(readGraph(dir, graph).autonomy?.on).toBe(true);
}, 60000);

it('[ps] NO_GO in the last round stops autonomy for a human and queues no further round', async () => {
  start(
    [
      {
        id: 'one',
        title: 'One',
        rounds: ['FAKE_WRITE a.txt v1', 'FAKE_WRITE a.txt v2'],
        reviews: ['FAKE_VERDICT NO_GO {{head}} still wrong'],
      },
    ],
    2,
  );
  await poll(() => reviewEvents().length === 2);
  await launcher.tick();
  expect(implement().map((r) => r.round)).toEqual([1, 2]);
  expect(listVerdicts(dir).map((v) => v.verdict)).toEqual(['NO_GO', 'NO_GO']);
  const autonomy = readGraph(dir, graph).autonomy!;
  expect(autonomy.on).toBe(false);
  expect(autonomy.stoppedReason).toMatch(
    /one round 2: NO_GO in the last of 2 rounds; a human decides/,
  );
  expect(await waitSwarm(dir, graph, 'work-items', 0)).toBe(5);
}, 60000);

it('[ps] rejects a stale verdict that names another commit: nothing is recorded', async () => {
  start([
    {
      id: 'one',
      title: 'One',
      brief: 'FAKE_WRITE one.txt one',
      reviews: ['FAKE_VERDICT GO deadbeef'],
    },
  ]);
  await poll(() => reviewEvents().length === 1);
  const [work] = implement();
  expect(listVerdicts(dir)).toEqual([]);
  expect(verified(work.id)).toBeNull();
  expect(reviewEvents()[0]).toMatchObject({
    verdict: 'rejected',
    reason: expect.stringMatching(/stale verdict: it names deadbeef/),
  });
  expect(readGraph(dir, graph).autonomy).toMatchObject({
    on: false,
    stoppedReason: expect.stringMatching(/rejected: stale verdict/),
  });
}, 60000);

it.each([
  ['a commit on the branch', /the branch moved after the review/, 'commit'],
  ['an uncommitted file', /the worktree changed during the review/, 'file'],
  ['a detached HEAD', /the worktree is not on branch/, 'detach'],
  [
    'another branch at the same commit',
    /the worktree is not on branch/,
    'other',
  ],
])(
  '[ps] rejects a GO after %s during the review',
  async (_name, reason, change) => {
    start([
      {
        id: 'one',
        title: 'One',
        brief: 'FAKE_WRITE one.txt one',
        reviews: ['FAKE_SLEEP 2\nFAKE_VERDICT GO {{head}}'],
      },
    ]);
    await poll(() => reviews()[0]?.result === 'running');
    const path = reviews()[0].worktree!.path;
    const head = git(path, 'rev-parse', 'HEAD');
    if (change === 'detach') git(path, 'checkout', '-q', '--detach');
    if (change === 'other') git(path, 'checkout', '-q', '-b', 'other');
    if (change === 'detach' || change === 'other')
      expect(git(path, 'rev-parse', 'HEAD')).toBe(head);
    if (change === 'file' || change === 'commit')
      writeFileSync(join(path, 'late.txt'), 'late\n');
    if (change === 'commit') {
      git(path, 'add', 'late.txt');
      git(
        path,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@localhost',
        'commit',
        '-qm',
        'late',
      );
    }
    await poll(() => reviewEvents().length === 1);
    expect(listVerdicts(dir)).toEqual([]);
    expect(reviewEvents()[0]).toMatchObject({
      verdict: 'rejected',
      reason: expect.stringMatching(reason),
    });
    expect(readGraph(dir, graph).autonomy?.on).toBe(false);
  },
  60000,
);

it('[ps] the reviewer cannot write: its write is refused, nothing is committed or recorded', async () => {
  start([
    {
      id: 'one',
      title: 'One',
      brief: 'FAKE_WRITE one.txt one',
      reviews: ['FAKE_WRITE evil.txt x\nFAKE_VERDICT GO {{head}}'],
    },
  ]);
  await poll(() => reviewEvents().length === 1);
  const [work] = implement();
  const review = reviews()[0] as WorkRow;
  const path = work.worktree!.path;
  expect(existsSync(join(path, 'evil.txt'))).toBe(false);
  expect(git(path, 'rev-parse', 'HEAD')).toBe(work.commit);
  expect(git(path, 'status', '--porcelain')).toBe('');
  expect(review).toMatchObject({ result: 'failed', commit: null });
  expect(listVerdicts(dir)).toEqual([]);
  expect(verified(work.id)).toBeNull();
  expect(reviewEvents()[0]).toMatchObject({ verdict: 'rejected' });
  expect(readGraph(dir, graph).autonomy?.on).toBe(false);
}, 60000);

it('validates review rounds in the swarm configuration', () => {
  for (const rounds of [0, 4, 1.5])
    expect(() =>
      setNode(dir, graph, 'work-items', {
        swarm: {
          items: 'file:swarm-items.json',
          harnesses: ['fake'],
          reviewer: 'antigravity',
          rounds,
        },
      }),
    ).toThrow(/Review rounds must be an integer from 1 to 3/);
});

it('[ps] refuses a review by the implementer harness and stops autonomy', async () => {
  start([{ id: 'one', title: 'One', brief: 'FAKE_WRITE one.txt one' }]);
  // A hand edit past validateSwarm: the implementer is also named reviewer.
  const path = join(dir, 'graphs', `${graph}.json`);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.nodes['work-items'].swarm.reviewer = 'impl';
  writeJson(path, meta);
  await poll(() => readGraph(dir, graph).autonomy?.on === false);
  expect(implement()[0].result).toBe('delivered');
  expect(reviews()).toEqual([]);
  expect(listVerdicts(dir)).toEqual([]);
  expect(readGraph(dir, graph).autonomy?.stoppedReason).toMatch(
    /reviewer impl is also the implementer/,
  );
  expect(await waitSwarm(dir, graph, 'work-items', 0)).toBe(5);
}, 60000);

it('[ps] a GO quoted before the final NO_GO line counts as NO_GO', async () => {
  start(
    [
      {
        id: 'one',
        title: 'One',
        brief: 'FAKE_WRITE one.txt one',
        reviews: [
          'FAKE_VERDICT GO {{head}}\nFAKE_VERDICT NO_GO {{head}} the quoted GO is not mine',
        ],
      },
    ],
    1,
  );
  await poll(() => reviewEvents().length === 1);
  const [work] = implement();
  expect(listVerdicts(dir).map((v) => v.verdict)).toEqual(['NO_GO']);
  expect(verified(work.id)).toBeNull();
  expect(reviewEvents()[0]).toMatchObject({ verdict: 'NO_GO' });
}, 60000);

it('[ps] a tracked change under .claude/ during the review makes it unclean', async () => {
  const repo = join(f.home, '_repos/swarm-demo-site');
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'keep.txt'), 'base\n');
  git(repo, 'add', '-f', '.claude/keep.txt');
  git(
    repo,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@localhost',
    'commit',
    '-qm',
    'tracked .claude',
  );
  start([
    {
      id: 'one',
      title: 'One',
      brief: 'FAKE_WRITE one.txt one',
      reviews: ['FAKE_SLEEP 2\nFAKE_VERDICT GO {{head}}'],
    },
  ]);
  await poll(() => reviews()[0]?.result === 'running');
  const path = reviews()[0].worktree!.path;
  expect(git(path, 'ls-files', '.claude')).toBe('.claude/keep.txt');
  writeFileSync(join(path, '.claude', 'keep.txt'), 'changed\n');
  // Untracked harness state there stays allowed.
  writeFileSync(join(path, '.claude', 'state.json'), '{}\n');
  await poll(() => reviewEvents().length === 1);
  expect(listVerdicts(dir)).toEqual([]);
  expect(reviewEvents()[0]).toMatchObject({
    verdict: 'rejected',
    reason: expect.stringMatching(/the worktree changed during the review/),
  });
}, 60000);

it('[ps] untracked harness state under .mg/ and .claude/ does not block a GO', async () => {
  start([
    {
      id: 'one',
      title: 'One',
      brief: 'FAKE_WRITE one.txt one',
      reviews: ['FAKE_SLEEP 2\nFAKE_VERDICT GO {{head}}'],
    },
  ]);
  await poll(() => reviews()[0]?.result === 'running');
  const path = reviews()[0].worktree!.path;
  mkdirSync(join(path, '.claude'), { recursive: true });
  writeFileSync(join(path, '.claude', 'state.json'), '{}\n');
  await poll(() => reviewEvents().length === 1);
  expect(listVerdicts(dir).map((v) => v.verdict)).toEqual(['GO']);
}, 60000);

it('[ps] a supervisor retry of a lost review keeps its binding, and its GO counts', async () => {
  start([
    {
      id: 'one',
      title: 'One',
      brief: 'FAKE_WRITE one.txt one',
      reviews: ['FAKE_SLEEP 3\nFAKE_VERDICT GO {{head}}'],
    },
  ]);
  await poll(() => {
    const review = reviews()[0];
    return (
      review?.result === 'running' &&
      existsSync(workPath(dir, graph, review.id, 'pid'))
    );
  });
  const lostReview = reviews()[0];
  const pid = JSON.parse(
    readFileSync(workPath(dir, graph, lostReview.id, 'pid'), 'utf8'),
  );
  // Lose the run: the shim and its harness group die without an exit file.
  for (const kill of [
    () => process.kill(pid.shim.pid, 'SIGKILL'),
    () => pid.holder && process.kill(-pid.holder.pgid, 'SIGKILL'),
  ])
    try {
      kill();
    } catch {
      /* Already gone. */
    }
  await poll(() => reviewEvents().length === 1);
  const [work] = implement();
  const retry = reviews().find((r) => r.retryOf === lostReview.id)!;
  expect(retry).toMatchObject({
    reviewOf: work.id,
    head: work.commit,
    round: 1,
    worktree: lostReview.worktree,
    result: 'delivered',
  });
  expect(readWork(dir, graph, lostReview.id).result).toBe('stopped');
  expect(reviewEvents()[0]).toMatchObject({ work: retry.id, verdict: 'GO' });
  expect(listVerdicts(dir)).toMatchObject([
    { reviewer_agent: agentId(graph, retry.id), verdict: 'GO' },
  ]);
  expect(verified(work.id)).toBeTruthy();
}, 90000);

it('[ps] a lost fix round is retried on the reviewed branch; the next review sees both commits', async () => {
  start([
    {
      id: 'one',
      title: 'One',
      rounds: ['FAKE_WRITE a.txt v1', 'FAKE_SLEEP 3\nFAKE_WRITE b.txt v2'],
      reviews: [
        'FAKE_VERDICT NO_GO {{head}} add b.txt',
        'FAKE_VERDICT GO {{head}}',
      ],
    },
  ]);
  await poll(() => {
    const fix = implement().find((r) => r.round === 2 && !r.retryOf);
    return (
      fix?.result === 'running' &&
      existsSync(workPath(dir, graph, fix.id, 'pid'))
    );
  });
  const [first] = implement();
  const lostFix = implement().find((r) => r.round === 2)!;
  const pid = JSON.parse(
    readFileSync(workPath(dir, graph, lostFix.id, 'pid'), 'utf8'),
  );
  // Lose the run: the shim and its harness group die without an exit file.
  for (const kill of [
    () => process.kill(pid.shim.pid, 'SIGKILL'),
    () => pid.holder && process.kill(-pid.holder.pgid, 'SIGKILL'),
  ])
    try {
      kill();
    } catch {
      /* Already gone. */
    }
  await poll(() => reviewEvents().length === 2);
  const retry = implement().find((r) => r.retryOf === lostFix.id)!;
  expect(retry).toMatchObject({
    round: 2,
    fixOf: reviews()[0].id,
    worktree: first.worktree,
    result: 'delivered',
  });
  expect(lostFix.fixOf).toBe(reviews()[0].id);
  const path = first.worktree!.path;
  expect(git(path, 'rev-parse', `${retry.commit}^`)).toBe(first.commit);
  expect(git(path, 'show', `${retry.commit}:a.txt`)).toBe('v1');
  expect(git(path, 'show', `${retry.commit}:b.txt`)).toBe('v2');
  const last = reviews().at(-1)!;
  expect(last).toMatchObject({ reviewOf: retry.id, head: retry.commit });
  expect(reviewEvents()[1]).toMatchObject({ work: last.id, verdict: 'GO' });
  expect(verified(retry.id)).toBeTruthy();
}, 90000);

it('[ps] a generic reviewer keeps its multiline findings; its last line is the verdict', async () => {
  const reviewer = join(f.root, 'reviewer.mjs');
  writeFileSync(
    reviewer,
    `#!/usr/bin/env node
const brief = process.argv[process.argv.indexOf('--brief') + 1];
const head = /head: ([0-9a-f]{40})/.exec(brief)[1];
console.log('first finding: a.txt is wrong');
console.log('VERDICT: GO ' + head + ' (quoted, not final)');
console.log('second finding: add a test');
console.log('VERDICT: NO_GO ' + head);
`,
  );
  chmodSync(reviewer, 0o755);
  start(
    [
      {
        id: 'one',
        title: 'One',
        rounds: ['FAKE_WRITE a.txt v1', 'FAKE_WRITE a.txt v2'],
      },
    ],
    2,
  );
  writeJson(join(dir, 'harnesses.json'), {
    impl: { argv: [script, '--cwd', '{{cwd}}', '--brief', '{{brief}}'] },
    rev: { argv: [reviewer, '--brief', '{{brief}}'] },
  });
  const path = join(dir, 'graphs', `${graph}.json`);
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  meta.nodes['work-items'].swarm.reviewer = 'rev';
  writeJson(path, meta);
  await poll(() => reviewEvents().length === 2);
  const [first, second] = implement();
  expect(listVerdicts(dir).map((v) => v.verdict)).toEqual(['NO_GO', 'NO_GO']);
  expect(second.brief).toContain(
    `Review NO_GO at ${first.commit} (rev):\nfirst finding: a.txt is wrong\nVERDICT: GO ${first.commit} (quoted, not final)\nsecond finding: add a test`,
  );
  expect(reviewEvents()[0]).toMatchObject({
    reason: 'first finding: a.txt is wrong',
  });
}, 60000);

it.each([
  ['GO', 'FAKE_SLEEP 1\nFAKE_VERDICT GO {{head}}', { delivered: 1, failed: 0 }],
  [
    'a rejected review',
    'FAKE_VERDICT GO deadbeef',
    { delivered: 0, failed: 1 },
  ],
])(
  '[ps] announces the swarm once, only after review: %s',
  async (_name, review, counts) => {
    const notices: unknown[] = [];
    launcher.stop();
    launcher = createLauncher(f.home, {
      graceMs: 100,
      prepareSwarmNotification: () => ({
        recipients: () => ['lead'],
        send: (...args: unknown[]) => notices.push(args),
      }),
    });
    start([
      {
        id: 'one',
        title: 'One',
        brief: 'FAKE_WRITE one.txt one',
        reviews: [review],
      },
    ]);
    await poll(() => implement()[0]?.result === 'delivered');
    // Delivered but not reviewed: no notice yet.
    if (reviewEvents().length === 0) expect(notices).toEqual([]);
    await poll(() => reviewEvents().length === 1);
    await launcher.tick();
    await launcher.tick();
    expect(notices).toEqual([
      [
        'work-items',
        counts,
        ['lead'],
        ...(counts.failed ? [[{ item: 'one', round: 1, rounds: 3 }]] : []),
      ],
    ]);
  },
  60000,
);

it('[ps] a failed implementation does not announce completion while another review is pending', async () => {
  const notices: unknown[] = [];
  launcher.stop();
  launcher = createLauncher(f.home, {
    graceMs: 100,
    prepareSwarmNotification: () => ({
      recipients: () => ['lead'],
      send: (...args: unknown[]) => notices.push(args),
    }),
  });
  start([
    { id: 'bad', title: 'Bad', brief: 'FAKE_FAIL broken' },
    {
      id: 'good',
      title: 'Good',
      brief: 'FAKE_WRITE good.txt good',
      reviews: ['FAKE_SLEEP 2\nFAKE_VERDICT GO {{head}}'],
    },
  ]);
  await poll(
    () =>
      implement().every((r) => ['delivered', 'failed'].includes(r.result)) &&
      reviews()[0]?.result === 'running',
  );
  expect(notices).toEqual([]);
  await poll(() => reviewEvents().length === 1);
  await launcher.tick();
  expect(notices).toEqual([
    ['work-items', { delivered: 1, failed: 1 }, ['lead']],
  ]);
}, 60000);

it('a rejection has its own notice that never says continue', () => {
  const text = reviewRejectedNotification('work-items', [
    { item: 'one', round: 3, rounds: 3 },
  ]);
  expect(text).toContain('one rejected after 3 of 3 review rounds');
  expect(text).toContain('autonomy off, human decision needed');
  expect(text).not.toMatch(/continue/i);
  expect(swarmNotification('work-items', { delivered: 1, failed: 0 })).toMatch(
    /finished/,
  );
});
