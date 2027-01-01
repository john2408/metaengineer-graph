import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { turnOff, turnOn } from '../src/core/autonomy.js';
import { installExample } from '../src/core/examples.js';
import {
  decideGate,
  markNode,
  openGate,
  readGraph,
} from '../src/core/graphs.js';
import {
  collectSwarm,
  readSwarmItems,
  startSwarm,
  swarmBrief,
} from '../src/core/swarm.js';
import { listWork, stopAll } from '../src/core/work.js';
import { createLauncher } from '../src/server/launcher.js';
import { fixture } from './helpers.js';

const example = resolve('examples/bike-shop-live');
const fixtures = join(example, 'fixtures');
const fakeBin = resolve('bin/mg-fake-harness');
const graphId = 'bike-shop-live';
let f: ReturnType<typeof fixture>, dir: string;
let launcher: ReturnType<typeof createLauncher> | undefined;
beforeEach(() => {
  f = fixture();
  dir = join(f.home, graphId);
});
afterEach(async () => {
  launcher?.stop();
  if (existsSync(dir)) stopAll(dir, graphId);
  launcher = undefined;
  f.cleanup();
});

function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function fake(cwd: string, brief: string, readOnly = false) {
  return spawnSync(
    process.execPath,
    [
      fakeBin,
      '--cwd',
      cwd,
      ...(readOnly ? ['--read-only'] : []),
      '--brief',
      brief,
    ],
    { encoding: 'utf8' },
  );
}
/** Every FAKE_COPY line of a brief: [fixture, destination]. */
function copies(brief: string) {
  return brief
    .split('\n')
    .filter((line) => line.startsWith('FAKE_COPY '))
    .map((line) => line.split(' ').slice(1) as [string, string]);
}
/** Applies a brief's FAKE_COPY lines the way the fake harness does. */
function applyCopies(brief: string, cwd: string) {
  for (const [from, to] of copies(brief)) {
    mkdirSync(join(cwd, to, '..'), { recursive: true });
    cpSync(join(fixtures, from.split('/').slice(1).join('/')), join(cwd, to));
  }
}
async function poll(check: () => Promise<boolean>, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('Swarm deadline exceeded');
}

it('installs the live shop from the static site, with two swarm nodes, gates and item files', () => {
  const product = installExample(f.home, 'bike-shop-live');
  const repo = product.repos[0].path;
  expect(product).toMatchObject({
    id: 'bike-shop-live',
    repos: [{ name: 'bike-shop-live-site' }],
  });
  expect(readFileSync(join(repo, 'catalog.html'))).toEqual(
    readFileSync('examples/bike-shop/site/catalog.html'),
  );
  expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toContain('.data/');
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  expect(Object.keys(pkg.dependencies)).toEqual(['@electric-sql/pglite']);
  expect(existsSync(join(repo, 'db'))).toBe(false);
  expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');
  expect(git(repo, 'status', '--porcelain')).toBe('');
  const graph = readGraph(dir, graphId);
  expect(Object.keys(graph.nodes)).toEqual([
    'plan',
    'schema',
    'apply-migrations',
    'build',
    'approve-merge',
  ]);
  expect(graph.nodes['apply-migrations']).toMatchObject({
    owner: 'human',
    status: 'pending',
  });
  // The tool itself never gains the database as a runtime dependency.
  const tool = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(tool.dependencies['@electric-sql/pglite']).toBeUndefined();
});

it('item files copy every fixture once, to the paths each item declares', () => {
  installExample(f.home, 'bike-shop-live');
  const used = new Set<string>();
  for (const file of ['schema-items.json', 'build-items.json'])
    for (const item of readSwarmItems(dir, `file:${file}`)) {
      const briefs = item.rounds ?? [item.brief];
      for (const brief of briefs) {
        const pairs = copies(brief);
        expect(pairs.length).toBeGreaterThan(0);
        expect(pairs.map(([, to]) => to).sort()).toEqual(
          [...(item.paths ?? [])].sort(),
        );
        for (const [from] of pairs) {
          expect(from.startsWith(`bike-shop-live/${item.id}/`)).toBe(true);
          used.add(from.split('/').slice(1).join('/'));
        }
      }
    }
  const all = (sub: string): string[] =>
    readdirSync(join(fixtures, sub), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? all(join(sub, e.name))
        : [join(sub, e.name).replace(/^\//, '')],
    );
  expect([...used].sort()).toEqual(all('').sort());
});

it('picks the brief of the current round and keeps the last one for later rounds', () => {
  installExample(f.home, 'bike-shop-live');
  const bookings = readSwarmItems(dir, 'file:build-items.json').find(
    (i) => i.id === 'api-bookings',
  )!;
  expect(bookings.rounds).toHaveLength(2);
  expect(bookings.brief).toBe(bookings.rounds![0]);
  expect(swarmBrief(bookings, 1)).toContain('api-bookings/round-1/');
  expect(swarmBrief(bookings, 1)).not.toContain('round-2/');
  expect(swarmBrief(bookings, 2, 'Reject a taken slot')).toContain(
    'api-bookings/round-2/',
  );
  expect(swarmBrief(bookings, 3)).toContain('api-bookings/round-2/');
  const plain = { id: 'x', title: 'X', brief: 'FAKE_WRITE a.txt a' };
  expect(swarmBrief(plain, 2)).toContain('FAKE_WRITE a.txt a');
  for (const rounds of [[], 'one', [''], [1]]) {
    writeFileSync(
      join(dir, 'bad-items.json'),
      JSON.stringify([{ id: 'x', title: 'X', rounds }]),
    );
    expect(() => readSwarmItems(dir, 'file:bad-items.json')).toThrow(
      /rounds|brief/,
    );
  }
});

it('FAKE_COPY copies multi-line fixtures byte for byte and refuses escapes', () => {
  const cwd = join(f.root, 'work');
  mkdirSync(cwd);
  const source = 'bike-shop-live/schema-bikes/scripts/migrate.mjs';
  const ok = fake(cwd, `FAKE_COPY ${source} scripts/migrate.mjs`);
  expect(ok.status, ok.stdout).toBe(0);
  expect(readFileSync(join(cwd, 'scripts/migrate.mjs'))).toEqual(
    readFileSync(join(fixtures, 'schema-bikes/scripts/migrate.mjs')),
  );
  for (const line of [
    'FAKE_COPY bike-shop-live/../../package.json x.json',
    'FAKE_COPY bike-shop-live/schema-bikes/../../graphs/bike-shop-live.json x.json',
    'FAKE_COPY ../bike-shop/site/index.html x.html',
    `FAKE_COPY ${resolve('package.json')} x.json`,
    'FAKE_COPY bike-shop-live/schema-bikes x',
    'FAKE_COPY bike-shop-live/no-such-file x',
    'FAKE_COPY no-such-example/a x',
    `FAKE_COPY ${source} ../outside.mjs`,
    `FAKE_COPY ${source} .git/hooks/pre-commit`,
    `FAKE_COPY ${source}`,
  ]) {
    const result = fake(cwd, line);
    expect(result.status, line).toBe(2);
    expect(JSON.parse(result.stdout).evidence[0].ok).toBe(false);
  }
  expect(readdirSync(cwd).sort()).toEqual(['.mg', 'scripts']);
  expect(existsSync(join(f.root, 'outside.mjs'))).toBe(false);
  const readOnly = join(f.root, 'review');
  mkdirSync(readOnly);
  expect(fake(readOnly, `FAKE_COPY ${source} a.mjs`, true).status).toBe(2);
  expect(readdirSync(readOnly)).toEqual([]);
});

it('FAKE_COPY refuses an example folder or fixtures root that is a symlink', () => {
  // A temporary examples root: nothing is created under the repo's examples/.
  const examples = join(f.root, 'examples');
  const outside = join(f.root, 'outside');
  mkdirSync(join(outside, 'fixtures'), { recursive: true });
  writeFileSync(join(outside, 'fixtures/secret.txt'), 'secret');
  mkdirSync(join(examples, 'real/fixtures'), { recursive: true });
  writeFileSync(join(examples, 'real/fixtures/ok.txt'), 'ok');
  symlinkSync(outside, join(examples, 'linked'));
  mkdirSync(join(examples, 'inner'));
  symlinkSync(join(outside, 'fixtures'), join(examples, 'inner/fixtures'));
  const env = {
    ...process.env,
    VITEST: 'true',
    MG_FAKE_EXAMPLES_DIR: examples,
  };
  const run = (brief: string, extra: NodeJS.ProcessEnv = env) =>
    spawnSync(process.execPath, [fakeBin, '--cwd', cwd, '--brief', brief], {
      encoding: 'utf8',
      env: extra,
    });
  const cwd = join(f.root, 'work');
  mkdirSync(cwd);
  expect(run('FAKE_COPY real/ok.txt ok.txt').status).toBe(0);
  expect(readFileSync(join(cwd, 'ok.txt'), 'utf8')).toBe('ok');
  for (const example of ['linked', 'inner']) {
    const result = run(`FAKE_COPY ${example}/secret.txt x.txt`);
    expect(result.status, example).toBe(2);
    expect(JSON.parse(result.stdout).evidence[0].summary).toMatch(
      /symlink refused/,
    );
  }
  expect(existsSync(join(cwd, 'x.txt'))).toBe(false);
  // Outside vitest the override is ignored: the packaged examples are used.
  const { VITEST: _vitest, ...plain } = env;
  void _vitest;
  expect(run('FAKE_COPY real/ok.txt ok2.txt', plain).status).toBe(2);
});

it('FAKE_LESSON records up to three lessons for workers and prints LESSON lines for reviewers', () => {
  const cwd = join(f.root, 'work');
  mkdirSync(cwd);
  const lesson =
    'FAKE_LESSON validation Validate input at the API boundary, failing test first';
  const worker = fake(
    cwd,
    `${lesson}\nFAKE_LESSON testing Stub the db\nFAKE_UNKNOWN x`,
  );
  expect(worker.status, worker.stdout).toBe(0);
  const report = JSON.parse(readFileSync(join(cwd, '.mg/result.json'), 'utf8'));
  expect(report.lessons).toEqual([
    {
      category: 'validation',
      text: 'Validate input at the API boundary, failing test first',
    },
    { category: 'testing', text: 'Stub the db' },
  ]);
  expect(worker.stdout).not.toContain('LESSON:');
  const plain = fake(cwd, 'FAKE_WRITE a.txt a');
  expect(
    JSON.parse(readFileSync(join(cwd, '.mg/result.json'), 'utf8')).lessons,
  ).toBeUndefined();
  expect(plain.status).toBe(0);
  for (const bad of [
    `${lesson}\n${lesson}\n${lesson}\n${lesson}`,
    'FAKE_LESSON validation',
    'FAKE_LESSON Bad-Category text',
    `FAKE_LESSON validation ${'x'.repeat(301)}`,
  ]) {
    const result = fake(cwd, bad);
    expect(result.status, bad).toBe(2);
    expect(
      JSON.parse(readFileSync(join(cwd, '.mg/result.json'), 'utf8')).lessons
        ?.length ?? 0,
    ).toBeLessThanOrEqual(3);
  }
  const review = join(f.root, 'review');
  mkdirSync(review);
  const reviewer = fake(
    review,
    `FAKE_VERDICT NO_GO abc1234 a taken slot is accepted\n${lesson}`,
    true,
  );
  expect(reviewer.status).toBe(0);
  expect(reviewer.stdout).toMatch(
    /^a taken slot is accepted\nVERDICT: NO_GO abc1234\nLESSON: validation Validate input at the API boundary, failing test first\n/,
  );
  expect(readdirSync(review)).toEqual([]);
  const lessonOnly = fake(review, lesson, true);
  expect(lessonOnly.stdout.split('\n')[0]).toBe(
    'LESSON: validation Validate input at the API boundary, failing test first',
  );
});

it('[ps] schema swarm delivers the migrations on branches; after the human gate they apply in PGlite and the API serves the seed', async () => {
  const product = installExample(f.home, 'bike-shop-live');
  const repo = product.repos[0].path;
  const base = git(repo, 'rev-parse', 'HEAD');
  const gate = readGraph(dir, graphId).nodes['apply-migrations'];
  launcher = createLauncher(f.home, { graceMs: 100 });
  expect(startSwarm(dir, graphId, 'schema').created).toHaveLength(3);
  turnOn(dir, graphId, { parallel: 3 });
  await poll(async () => {
    await launcher!.tick();
    const rows = listWork(dir, graphId);
    expect(
      rows.filter((r) => r.result === 'failed').map((r) => r.reason),
    ).toEqual([]);
    return rows.length === 3 && rows.every((r) => r.result === 'delivered');
  });
  launcher.stop();
  turnOff(dir, graphId, 'Schema delivered', 'mg');
  // Workers only deliver branches: base and gate stay untouched.
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(base);
  expect(readGraph(dir, graphId).nodes['apply-migrations']).toEqual(gate);
  const rows = collectSwarm(dir, graphId, 'schema');
  const branch = (item: string) => rows.find((r) => r.item === item)!.branch!;
  for (const [item, file] of [
    ['schema-bikes', '0001_bikes.sql'],
    ['schema-slots', '0002_slots.sql'],
    ['schema-bookings', '0003_bookings.sql'],
  ]) {
    expect(git(repo, 'show', `${branch(item)}:db/migrations/${file}`)).toBe(
      readFileSync(join(fixtures, item, 'db/migrations', file), 'utf8').trim(),
    );
    expect(
      git(repo, 'diff', '--name-only', base, branch(item))
        .split('\n')
        .filter((p) => p.startsWith('db/migrations/')),
    ).toEqual([`db/migrations/${file}`]);
  }
  // Existing human gate flow: the agent opens it; only the UI decides it.
  markNode(dir, graphId, 'schema', 'done');
  openGate(dir, graphId, 'apply-migrations', 'Three migrations delivered.');
  expect(readGraph(dir, graphId).nodes['apply-migrations']).toMatchObject({
    status: 'waiting_human',
  });
  expect(() => markNode(dir, graphId, 'apply-migrations', 'done')).toThrow(
    /human gate/,
  );
  decideGate(dir, graphId, 'apply-migrations', 'approved', 'Apply them');

  // Ordinary merges in a scratch clone, then the build fixtures (final rounds).
  const shop = join(f.root, 'shop');
  execFileSync('git', ['clone', '-q', repo, shop]);
  for (const r of rows)
    git(
      shop,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'merge',
      '-q',
      '--no-edit',
      `origin/${r.branch}`,
    );
  expect(readdirSync(join(shop, 'db/migrations')).sort()).toEqual([
    '0001_bikes.sql',
    '0002_slots.sql',
    '0003_bookings.sql',
  ]);
  for (const item of readSwarmItems(dir, 'file:build-items.json'))
    applyCopies(item.rounds?.at(-1) ?? item.brief, shop);

  const db = new PGlite();
  const url = (path: string) => pathToFileURL(join(shop, path)).href;
  const { migrate } = await import(url('scripts/migrate.mjs'));
  expect(await migrate(db, shop)).toHaveLength(3);
  expect(await migrate(db, shop)).toEqual([]);
  const count = async (sql: string) =>
    (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`))
      .rows[0].n;
  expect(await count('schema_migrations')).toBe(3);
  const seed = JSON.parse(readFileSync(join(shop, 'data/bikes.json'), 'utf8'));
  expect(await count('bikes')).toBe(seed.length);

  // The seed is relative to today: every slot is upcoming.
  const upcoming = await count('service_slots where starts_at > now()');
  expect(upcoming).toBe(await count('service_slots'));
  expect(upcoming).toBeGreaterThanOrEqual(24); // Tue-Sat, 3 a day, 14 days
  // Slots expire; every migrate run tops up the next 14 days again.
  await db.exec(
    "update service_slots set starts_at = starts_at - interval '60 days'",
  );
  expect(await migrate(db, shop)).toEqual([]);
  expect(await count('service_slots where starts_at > now()')).toBe(upcoming);
  await db.exec(
    'delete from service_slots where starts_at < now() and id not in (select slot_id from bookings)',
  );
  const ids = (
    await db.query<{ id: number }>(
      'select id from service_slots order by starts_at',
    )
  ).rows.map((r) => r.id);

  // Row-level security in PGlite: public read on bikes, insert-only bookings.
  await db.exec('set role shop_public');
  expect(await count('bikes')).toBe(seed.length);
  await expect(
    db.query("update bikes set price = 0 where id = 'allez-classic'"),
  ).rejects.toThrow(/permission denied/);
  await db.query(
    "insert into bookings (slot_id, name, email) values ($1, 'Public Example', 'public@example.test')",
    [ids[5]],
  );
  await expect(db.query('select * from bookings')).rejects.toThrow(
    /permission denied/,
  );
  await db.exec('reset role');
  // Add one past slot.
  await db.query(
    "insert into service_slots (id, starts_at) values (99, now() - interval '1 day')",
  );

  const { createApp } = await import(url('api/server.mjs'));
  const server: Server = createApp(db, shop);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const bikes = await fetch(`${origin}/api/bikes`);
    expect(bikes.status).toBe(200);
    expect(await bikes.json()).toHaveLength(seed.length);
    const one = await (await fetch(`${origin}/api/bikes/allez-classic`)).json();
    expect(one).toMatchObject({ id: 'allez-classic', inStock: true });
    expect((await fetch(`${origin}/api/bikes/nope`)).status).toBe(404);
    const slots = await (await fetch(`${origin}/api/slots`)).json();
    expect(slots).toHaveLength(upcoming);
    expect(slots.map((s: { id: number }) => s.id)).not.toContain(99);
    expect(slots.filter((s: { taken: boolean }) => s.taken)).toHaveLength(1);
    const book = (slotId = ids[0]) =>
      fetch(`${origin}/api/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slotId,
          bikeId: 'allez-classic',
          name: 'Ada Example',
          email: 'ada@example.test',
        }),
      });
    expect((await book()).status).toBe(201);
    expect((await book()).status).toBe(409);
    expect((await book(99)).status).toBe(422);
    const slot = slots.find(
      (s: { id: number; taken: boolean }) => !s.taken && s.id !== ids[0],
    );
    const post = (body: object) =>
      fetch(`${origin}/api/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Bo', email: 'bo@example.test', ...body }),
      });
    expect(
      (await post({ slotId: slot.id, bikeId: 'no-such-bike' })).status,
    ).toBe(422);
    expect((await post({ slotId: 2 ** 31 })).status).toBe(400);
    expect(await count('bookings where slot_id = 99')).toBe(0);
    const home = await (await fetch(`${origin}/`)).text();
    expect(home).toContain('href="book.html">Book a service');
    expect((await fetch(`${origin}/catalog.html`)).status).toBe(200);
    for (const path of ['/.gitignore', '/package.json', '/db/seed.sql'])
      expect((await fetch(`${origin}${path}`)).status, path).toBe(404);
  } finally {
    await new Promise((done) => server.close(done));
    await db.close();
  }

  // The fixture tests pass with the round-2 handler; round 1 misses the taken slot.
  const nodeTest = () =>
    spawnSync(process.execPath, ['--test'], {
      cwd: shop,
      encoding: 'utf8',
    });
  const passed = nodeTest();
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  cpSync(
    join(fixtures, 'api-bookings/round-1/api/bookings.mjs'),
    join(shop, 'api/bookings.mjs'),
  );
  const failed = nodeTest();
  expect(failed.status).not.toBe(0);
  expect(failed.stdout).toContain('answers 409 for a taken slot');
}, 60000);
