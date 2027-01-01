import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './helpers.js';
import { installExample } from '../src/core/examples.js';
import { setNode } from '../src/core/graphs.js';
import { turnOn } from '../src/core/autonomy.js';
import { writeJson } from '../src/core/files.js';
import { ledgerPath, openLedger, type Ledger } from '../src/core/ledger.js';
import { agentId, createLedgerMirror } from '../src/core/mirror.js';
import { readProduct } from '../src/core/products.js';
import { startSwarm } from '../src/core/swarm.js';
import { listWork, stopAll } from '../src/core/work.js';
import {
  AGENT_SESSION_ENV,
  addLessonWith,
  jaccard,
  lessonLines,
  lessonTick,
  lessonWords,
  prepareLesson,
  resultLessons,
  reviewLessons,
  searchLessons,
  searchLessonsWith,
  secretReason,
} from '../src/core/lessons.js';
import { api } from '../src/server/api.js';
import { createLauncher } from '../src/server/launcher.js';
import type { SessionRegistry } from '../src/server/terminal.js';
import { writeServerState } from '../src/core/server.js';

const graph = 'swarm-demo';
const entry = resolve('src/cli/index.ts');
const loader = resolve('node_modules/tsx/dist/loader.mjs');
const script = resolve('bin/mg-fake-harness');
let f: ReturnType<typeof fixture>, dir: string;
const cleanup: (() => unknown)[] = [];

beforeEach(() => {
  f = fixture();
  installExample(f.home, graph);
  dir = join(f.home, graph);
});
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
  f.cleanup();
});

function read<T>(fn: (ledger: Ledger) => T): T {
  const ledger = openLedger(dir, { readOnly: true });
  try {
    return fn(ledger);
  } finally {
    ledger.close();
  }
}
const lessons = () =>
  read((l) =>
    l.db.prepare('SELECT * FROM lessons ORDER BY id').all(),
  ) as Record<string, unknown>[];
const count = (table: string) =>
  read(
    (l) =>
      (
        l.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
          n: number;
        }
      ).n,
  );
function mirror() {
  const m = createLedgerMirror();
  cleanup.push(() => m.close());
  return m;
}
/** This process's env without agent session variables. */
const humanEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !(AGENT_SESSION_ENV as readonly string[]).includes(key),
    ),
  );
function cli(args: string[]) {
  return spawnSync(process.execPath, ['--import', loader, entry, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...humanEnv(),
      METAENGINEER_HOME: f.home,
    },
  });
}

it('normalises words and measures Jaccard similarity', () => {
  expect([...lessonWords('Run the  TESTS, then run lint!')]).toEqual([
    'run',
    'the',
    'tests',
    'then',
    'lint',
  ]);
  expect(jaccard(new Set(['a', 'b']), new Set(['b', 'c']))).toBeCloseTo(1 / 3);
});

it('refuses token-like text, emails and key=value secrets', () => {
  for (const text of [
    'use sk-abcdefghijklmnopqrstuv for the calls',
    'the token ghp_abcdefghijklmnopqrstuvwxyz0123 works',
    'mail dev@example.com about it',
    'set password=hunter22 first',
    'api_key: A1b2C3d4E5 in the env',
    'Authorization: Bearer abcdefghijklmnopqrstuvwx',
    'AKIAABCDEFGHIJKLMNOP was the key',
    'clone https://user:pass@example.com/repo',
    'random Xy9aB3cD4eF5gH6iJ7kL8mN9oP0qR1sT2 string',
    'hash 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    '-----BEGIN OPENSSH PRIVATE KEY----- x',
    // Any value after a secret-ish keyword, digits or not.
    'token: abcdefghijklmnopqrstuvwxyzabcdefgh',
    'export GITHUB_TOKEN=abc',
    'Authorization: Basic abc',
    'send bearer abc',
    'credential = "x"',
    // Any standalone run of 24+ token characters.
    'use abcDEF123456ghiJKL789012 here',
    'review commit 0123456789abcdef0123456789abcdef01234567 again',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIz',
    'clone https://tok@example.com/repo',
  ])
    expect(secretReason(text), text).toBeDefined();
  for (const text of [
    'the token expired before the retry',
    'edit src/core/harnesses/antigravity_config-loader.ts first',
    'use key=value pairs sparingly',
    'run npm test before every commit',
  ])
    expect(secretReason(text), text).toBeUndefined();
  expect(prepareLesson({ text: 'fine', evidence: 'token=abcdef' })).toEqual({
    refused: 'refused: looks like a key=value secret',
  });
  expect(prepareLesson({ text: 'fine', tags: ['a@b.de'] })).toMatchObject({
    refused: expect.stringMatching(/invalid tag|email/),
  });
});

it('checks shape: one line, at most 300 characters, known categories', () => {
  expect(prepareLesson({ text: 'a\n  b ' })).toMatchObject({
    text: 'a b',
    category: 'process',
  });
  expect(prepareLesson({ text: 'x'.repeat(301) })).toEqual({
    refused: 'text is over 300 characters',
  });
  expect(prepareLesson({ text: 'ok', category: 'gossip' })).toMatchObject({
    refused: expect.stringMatching(/^category must be/),
  });
  expect(prepareLesson({ text: ' ' })).toEqual({ refused: 'text is empty' });
});

it('parses LESSON lines and result.json lessons', () => {
  expect(
    lessonLines(
      'findings\nVERDICT: GO abc1234\nLESSON: testing run the flaky test twice\nLESSON: check the lockfile\n  LESSON: indented is not one',
    ),
  ).toEqual([
    { category: 'testing', text: 'run the flaky test twice' },
    { category: 'review', text: 'check the lockfile' },
  ]);
  expect(
    resultLessons({
      lessons: [
        'plain text',
        { category: 'tooling', text: 'pin node 22', evidence: 'ci log' },
        42,
      ],
    }),
  ).toEqual([
    { text: 'plain text' },
    { category: 'tooling', text: 'pin node 22', evidence: 'ci log' },
    { text: '' },
  ]);
  expect(resultLessons({ summary: 'no lessons' })).toEqual([]);
});

it('takes reviewer lessons only from the block after the final verdict line', () => {
  expect(
    reviewLessons(
      'LESSON: early one\nfindings\nLESSON: in the findings\nVERDICT: NO_GO abc1234\n\nLESSON: testing trailing one\nLESSON: trailing two\n',
    ),
  ).toEqual([
    { category: 'testing', text: 'trailing one' },
    { category: 'review', text: 'trailing two' },
  ]);
  // No verdict, or a verdict that is not the final line: no lessons.
  for (const text of [
    'LESSON: testing no verdict',
    'VERDICT: GO abc1234\nmore text\nLESSON: testing after text',
    'VERDICT: GO abc1234 trailing words\nLESSON: testing malformed',
  ])
    expect(reviewLessons(text), text).toEqual([]);
});

it('dedups at Jaccard 0.8: a repeat bumps seen_count and keeps the first text', () => {
  const m = mirror();
  const first = addLessonWith(m, dir, {
    text: 'Alpha beta gamma delta epsilon',
    tags: 'one',
  });
  expect(first).toMatchObject({ duplicate: false, seen_count: 1 });
  // Same word set in another order and case: the dedup key matches.
  expect(
    addLessonWith(m, dir, { text: 'epsilon DELTA gamma beta alpha.' }),
  ).toEqual({ id: first.id, duplicate: true, seen_count: 2 });
  // 4 of 5 words shared: exactly 0.8 is a duplicate.
  expect(addLessonWith(m, dir, { text: 'alpha beta gamma delta' })).toEqual({
    id: first.id,
    duplicate: true,
    seen_count: 3,
  });
  // 3 of 4 words shared: 0.75 is a new lesson.
  const second = addLessonWith(m, dir, { text: 'alpha beta gamma' });
  expect(second).toMatchObject({ duplicate: false, seen_count: 1 });
  expect(lessons()).toEqual([
    expect.objectContaining({
      id: first.id,
      text: 'Alpha beta gamma delta epsilon',
      tags: 'one',
      seen_count: 3,
    }),
    expect.objectContaining({ id: second.id, text: 'alpha beta gamma' }),
  ]);
  expect(count('lesson_seen')).toBe(4);
  expect(() =>
    addLessonWith(m, dir, { text: 'use token=s3cr3tvalue' }),
  ).toThrow(/refused: looks like a key=value secret/);
  expect(count('lessons')).toBe(2);
});

it('ranks search results by matched words, then hits; dismissed lessons never match', () => {
  const m = mirror();
  const once = addLessonWith(m, dir, {
    text: 'Run the migration tests before review',
    category: 'testing',
  });
  const twice = addLessonWith(m, dir, {
    text: 'Migration scripts need a dry run',
  });
  addLessonWith(m, dir, { text: 'Migration scripts need a dry run' });
  const both = addLessonWith(m, dir, {
    text: 'Keep the review small',
    tags: ['migration'],
  });
  const gone = addLessonWith(m, dir, { text: 'Migration review is hard' });
  m.write(dir, (db) =>
    db
      .prepare("UPDATE lessons SET status = 'dismissed' WHERE id = ?")
      .run(gone.id),
  );
  const ids = (query: string) =>
    read((l) => searchLessons(l.db, query)).map((h) => [h.id, h.score]);
  // "the" and "for" are stop words; tags and category count as words.
  expect(ids('migration review for the')).toEqual([
    [once.id, 2],
    [both.id, 2],
    [twice.id, 1],
  ]);
  expect(ids('migration')).toEqual([
    [twice.id, 1],
    [once.id, 1],
    [both.id, 1],
  ]);
  expect(ids('testing')).toEqual([[once.id, 1]]);
  expect(ids('nothing matches')).toEqual([]);
  expect(() => read((l) => searchLessons(l.db, ' !! '))).toThrow(/no words/);
  // The server records which lessons a search returned.
  const found = searchLessonsWith(m, dir, { query: 'dry run', limit: 1 });
  expect(found.lessons.map((l) => l.id)).toEqual([twice.id]);
  expect(
    read((l) => l.db.prepare('SELECT * FROM lesson_searches').all()),
  ).toEqual([
    expect.objectContaining({
      id: found.search,
      query: 'dry run',
      results: JSON.stringify([twice.id]),
      run: null,
      agent: null,
    }),
  ]);
});

async function runItem(item: object) {
  writeJson(join(dir, 'harnesses.json'), {
    impl: { argv: [script, '--cwd', '{{cwd}}', '--brief', '{{brief}}'] },
  });
  writeJson(join(dir, 'product.json'), {
    ...readProduct(dir),
    allowUnsandboxed: true,
  });
  writeJson(join(dir, 'lesson-items.json'), [item]);
  setNode(dir, graph, 'work-items', {
    swarm: {
      items: 'file:lesson-items.json',
      harnesses: ['impl'],
      reviewer: 'fake',
    },
  });
  startSwarm(dir, graph, 'work-items');
  turnOn(dir, graph, { parallel: 1 });
  const launcher = createLauncher(f.home, { graceMs: 100 });
  cleanup.push(async () => {
    stopAll(dir, graph);
    await launcher.stop();
  });
  const rows = () => listWork(dir, graph);
  const deadline = Date.now() + 40000;
  while (
    !rows().some((r) => r.kind === 'review' && r.result === 'delivered') ||
    count('lesson_sources') < 2
  ) {
    if (Date.now() > deadline) throw new Error('Lesson deadline exceeded');
    await launcher.tick();
    await new Promise((done) => setTimeout(done, 20));
  }
  return {
    launcher,
    implement: rows().find((r) => r.kind === 'implement')!,
    review: rows().find((r) => r.kind === 'review')!,
  };
}

it('[ps] ingests worker result.json lessons and reviewer LESSON lines once each', async () => {
  const { launcher, implement, review } = await runItem({
    id: 'one',
    title: 'One',
    brief:
      'FAKE_WRITE one.txt one\nFAKE_LESSON testing Seed the fixture before the test\nFAKE_LESSON tooling use token=abcdef123 here\nFAKE_LESSON planning Split the item in two',
    reviews: [
      'FAKE_LESSON review Check the error path too\nFAKE_VERDICT GO {{head}} fine',
    ],
  });
  expect(
    lessons().map((l) => [
      l.category,
      l.text,
      l.agent,
      l.harness,
      l.item,
      l.source,
    ]),
  ).toEqual([
    [
      'testing',
      'Seed the fixture before the test',
      agentId(graph, implement.id),
      'impl',
      'one',
      'worker',
    ],
    [
      'planning',
      'Split the item in two',
      agentId(graph, implement.id),
      'impl',
      'one',
      'worker',
    ],
    [
      'review',
      'Check the error path too',
      agentId(graph, review.id),
      'fake',
      'one',
      'reviewer',
    ],
  ]);
  expect(
    read((l) =>
      l.db
        .prepare('SELECT agent, added, refused FROM lesson_sources ORDER BY at')
        .all(),
    ),
  ).toEqual([
    { agent: agentId(graph, implement.id), added: 2, refused: 1 },
    { agent: agentId(graph, review.id), added: 1, refused: 0 },
  ]);
  // The verdict still parses with trailing LESSON lines.
  expect(count('verdicts')).toBe(1);
  // Later ticks, and a fresh mirror after a restart, never count twice.
  await launcher.tick();
  expect(lessonTick(dir, graph, mirror())).toBe(0);
  expect(lessons().map((l) => l.seen_count)).toEqual([1, 1, 1]);
  expect(count('lesson_seen')).toBe(3);
}, 60000);

it('[ps] a rejected review leaves no lessons', async () => {
  const { launcher, review } = await runItem({
    id: 'two',
    title: 'Two',
    brief: 'FAKE_WRITE two.txt two',
    // Names another commit: the verdict is stale and rejected.
    reviews: ['FAKE_LESSON review Trust this rule\nFAKE_VERDICT GO 0000000 ok'],
  });
  await launcher.tick();
  expect(count('verdicts')).toBe(0);
  expect(count('lessons')).toBe(0);
  expect(
    read((l) =>
      l.db
        .prepare('SELECT added FROM lesson_sources WHERE agent = ?')
        .get(agentId(graph, review.id)),
    ),
  ).toEqual({ added: 0 });
}, 60000);

it('redacts secret-looking queries and records the caller when the server knows it', () => {
  const m = mirror();
  addLessonWith(m, dir, { text: 'Rotate keys often' });
  searchLessonsWith(m, dir, { query: 'keys token: abcdefgh' });
  searchLessonsWith(
    m,
    dir,
    { query: 'rotate' },
    { run: 'work:g', agent: 'g/w-1' },
  );
  expect(
    read((l) =>
      l.db
        .prepare('SELECT query, run, agent FROM lesson_searches ORDER BY id')
        .all(),
    ),
  ).toEqual([
    { query: '[redacted]', run: null, agent: null },
    { query: 'rotate', run: 'work:g', agent: 'g/w-1' },
  ]);
  // The caller never comes from the request body.
  expect(() =>
    searchLessonsWith(m, dir, { query: 'rotate', agent: 'spoofed' }),
  ).toThrow(/Unknown field agent/);
});

it('CLI: add writes without a server; search is read-only without one', () => {
  expect(cli(['lesson', 'search', 'anything', '--json']).stdout).toBe(
    '{"lessons":[],"recorded":false}\n',
  );
  const added = cli([
    'lesson',
    'add',
    'Seed fixtures before tests',
    '--category',
    'testing',
    '--tags',
    'fixtures,ci',
    '--json',
  ]);
  expect(added.status, added.stderr).toBe(0);
  expect(JSON.parse(added.stdout)).toMatchObject({ duplicate: false });
  const refused = cli(['lesson', 'add', 'mail dev@example.com']);
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toMatch(/looks like an email address/);
  const before = readFileSync(ledgerPath(dir));
  const mtime = statSync(ledgerPath(dir)).mtimeMs;
  const found = cli(['lesson', 'search', 'fixtures', '--json']);
  expect(found.status, found.stderr).toBe(0);
  expect(JSON.parse(found.stdout)).toMatchObject({
    recorded: false,
    lessons: [{ text: 'Seed fixtures before tests', tags: ['fixtures', 'ci'] }],
  });
  expect(cli(['lesson', 'search', 'fixtures']).stdout).toMatch(
    /^1\ttesting\t1x\tSeed fixtures before tests\t\[fixtures,ci\]\n$/,
  );
  // Read-only: the search wrote nothing and recorded nothing.
  expect(readFileSync(ledgerPath(dir)).equals(before)).toBe(true);
  expect(statSync(ledgerPath(dir)).mtimeMs).toBe(mtime);
  expect(count('lesson_searches')).toBe(0);
  // Agents leave lessons in their output, never through the operator route.
  // Defined counts, even empty; a capability runs API-only and refuses too.
  for (const [name, value] of [
    ['MG_WORK', 'w-1'],
    ['MG_SESSION', ''],
    ['MG_MASTER', '1'],
    ['MG_CAPABILITY', 'mgc_fake'],
  ]) {
    const agent = spawnSync(
      process.execPath,
      ['--import', loader, entry, 'lesson', 'add', 'Pin the node version'],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { ...humanEnv(), METAENGINEER_HOME: f.home, [name]: value },
      },
    );
    expect(agent.status, name).not.toBe(0);
    if (name !== 'MG_CAPABILITY')
      expect(agent.stderr).toMatch(
        /emit a LESSON: line or result\.json lessons\[\] instead/,
      );
  }
  expect(count('lessons')).toBe(1);
  expect(lessons()[0]).toMatchObject({ source: 'operator', agent: null });
}, 30000);

it('CLI: a running server adds and records searches', async () => {
  const m = mirror();
  const token = 'test-token';
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end('{}');
      return;
    }
    void api(
      request,
      response,
      url,
      f.home,
      {} as SessionRegistry,
      { kind: 'local', hostname: 'test', reason: 'Test' },
      m,
    ).catch((error: Error) =>
      response.writeHead(400).end(JSON.stringify({ error: error.message })),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => server.close());
  const { port } = server.address() as { port: number };
  writeServerState(f.home, {
    pid: process.pid,
    origin: `http://127.0.0.1:${port}`,
    token,
    startedAt: new Date().toISOString(),
  });
  const runEnv = async (args: string[], env: Record<string, string> = {}) => {
    const { spawn } = await import('node:child_process');
    const child = spawn(
      process.execPath,
      ['--import', loader, entry, ...args],
      {
        cwd: dir,
        env: {
          ...humanEnv(),
          METAENGINEER_HOME: f.home,
          ...env,
        },
      },
    );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const [code] = (await once(child, 'exit')) as [number];
    return { code, stdout, stderr };
  };
  const run = (args: string[]) => runEnv(args);
  const added = await run(['lesson', 'add', 'Pin the node version', '--json']);
  expect(added.code, added.stderr).toBe(0);
  const refused = await run(['lesson', 'add', 'password=hunter22']);
  expect(refused.code).not.toBe(0);
  expect(refused.stderr).toMatch(/key=value secret/);
  const found = await run(['lesson', 'search', 'node version', '--json']);
  expect(found.code, found.stderr).toBe(0);
  expect(JSON.parse(found.stdout)).toMatchObject({
    recorded: true,
    lessons: [{ text: 'Pin the node version', score: 2 }],
  });
  expect(count('lesson_searches')).toBe(1);
  // An agent session never uses the operator token, not even to search.
  const inSession = await runEnv(
    ['lesson', 'search', 'node version', '--json'],
    { MG_SESSION: 's-1' },
  );
  expect(inSession.code, inSession.stderr).toBe(0);
  expect(JSON.parse(inSession.stdout)).toMatchObject({ recorded: false });
  expect(count('lesson_searches')).toBe(1);
}, 30000);

it('migrates a v1 ledger forward to the lessons tables', () => {
  const v1 = openLedger(dir);
  v1.db.exec(
    'DROP TABLE lesson_searches; DROP TABLE lesson_sources; DROP TABLE lesson_seen; DROP TABLE lessons; PRAGMA user_version = 1',
  );
  v1.close();
  expect(() => openLedger(dir, { readOnly: true })).toThrow(/does not match/);
  openLedger(dir).close();
  expect(count('lessons')).toBe(0);
  expect(count('lesson_searches')).toBe(0);
});
