import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fixture } from './helpers.js';
import { symlinkedComponent } from '../src/core/files.js';
import {
  createProduct,
  listProducts,
  productDir,
} from '../src/core/products.js';
import {
  createGraph,
  listGraphs,
  readGraph,
  writeGraph,
  setNode,
  markNode,
  openGate,
  decideGate,
  waitGate,
  useGraph,
  currentGraph,
} from '../src/core/graphs.js';

let f: ReturnType<typeof fixture>;
let dir: string;
beforeEach(() => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  dir = join(f.home, 'website');
});
afterEach(() => {
  f.cleanup();
  vi.unstubAllEnvs();
});
function product() {
  return createProduct(f.home, {
    id: 'website',
    name: 'Website',
    pattern: 'monorepo',
    repos: [{ name: 'web', path: f.repo, mode: 'existing' }],
    rules: '# Rules\nReview changes.',
  });
}
function graph() {
  product();
  createGraph(dir, 'website', { title: 'Website' });
  writeGraph(
    dir,
    'website',
    'flowchart LR\nplan[Plan] --> implement[Implement]\nimplement --> review{Review}\nreview -->|approved| ship[Ship]\nreview -->|rejected| implement',
  );
}

describe('products', () => {
  it('creates a monorepo with rules, repo links and both skill locations', () => {
    expect(product()).toMatchObject({ id: 'website', pattern: 'monorepo' });
    expect(listProducts(f.home).map((p) => p.id)).toEqual(['website']);
    expect(readlinkSync(join(dir, 'repos/web'))).toBe(f.repo);
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain(
      'Review changes.',
    );
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
    for (const name of ['graph-create', 'graph-run', 'graph-architecture']) {
      expect(readFileSync(join(dir, 'skills', name, 'SKILL.md'), 'utf8')).toBe(
        readFileSync(join(dir, '.claude/skills', name, 'SKILL.md'), 'utf8'),
      );
    }
    expect(() => product()).toThrow(/exists/i);
  });
  it('creates a multirepo with an existing repo and a new git repo', () => {
    const path = join(f.root, 'new');
    createProduct(f.home, {
      id: 'many',
      name: 'Many',
      pattern: 'multirepo',
      repos: [
        { name: 'old', path: f.repo, mode: 'existing' },
        { name: 'new', path, mode: 'new' },
      ],
      rules: 'Keep it small.',
    });
    expect(existsSync(join(path, '.git'))).toBe(true);
    expect(readlinkSync(join(f.home, 'many/repos/new'))).toBe(path);
  });
  it('validates counts, unique names, absolute paths and git repositories before creating files', () => {
    const input = {
      id: 'bad',
      name: 'Bad',
      pattern: 'monorepo' as const,
      repos: [],
      rules: '',
    };
    expect(() => createProduct(f.home, input)).toThrow(/exactly one/i);
    expect(() =>
      createProduct(f.home, { ...input, pattern: 'multirepo' }),
    ).toThrow(/at least one/i);
    expect(() =>
      createProduct(f.home, {
        ...input,
        repos: [{ name: 'web', path: '.', mode: 'existing' }],
      }),
    ).toThrow(/absolute/i);
    expect(() =>
      createProduct(f.home, {
        ...input,
        repos: [{ name: 'web', path: f.root, mode: 'existing' }],
      }),
    ).toThrow(/git/i);
    expect(existsSync(join(f.home, 'bad'))).toBe(false);
  });
});

describe('graphs and gates', () => {
  it('creates, writes, shows and selects graphs, architecture first', () => {
    graph();
    createGraph(dir, 'overview', {
      title: 'Overview',
      kind: 'architecture',
      description: 'Map',
    });
    expect(listGraphs(dir).map((g) => g.id)).toEqual(['overview', 'website']);
    useGraph(dir, 'website');
    expect(currentGraph(dir)).toBe('website');
    expect(readGraph(dir, 'website')).toMatchObject({
      title: 'Website',
      nodes: { plan: { owner: 'agent', status: 'pending' } },
      labels: { review: 'Review' },
    });
    expect(readGraph(dir, 'website').mermaid).toContain('|rejected|');
    expect(() => createGraph(dir, 'website', { title: 'Duplicate' })).toThrow(
      /exists/i,
    );
  });
  it('sets owners, agents, roles and graph links and records one-line evidence', () => {
    graph();
    createGraph(dir, 'other', { title: 'Other' });
    setNode(dir, 'website', 'implement', {
      agent: 'codex',
      role: 'implement',
      links: ['other'],
    });
    markNode(dir, 'website', 'implement', 'running', 'Tests started');
    expect(readGraph(dir, 'website').nodes.implement).toMatchObject({
      owner: 'agent',
      agent: 'codex',
      role: 'implement',
      links: ['other'],
      status: 'running',
      note: 'Tests started',
      updatedAt: expect.any(String),
    });
    markNode(dir, 'website', 'implement', 'done', 'Tests pass');
    expect(() =>
      markNode(dir, 'website', 'implement', 'done', 'two\nlines'),
    ).toThrow(/one line/i);
    expect(() =>
      setNode(dir, 'website', 'missing', { owner: 'human' }),
    ).toThrow(/node/i);
    expect(() =>
      setNode(dir, 'website', 'plan', { links: ['missing'] }),
    ).toThrow();
  });
  it('opens a human gate, waits for approval, and clears a stale decision on reopening', async () => {
    graph();
    setNode(dir, 'website', 'review', { owner: 'human' });
    openGate(dir, 'website', 'review', 'Please review');
    expect(readGraph(dir, 'website').nodes.review.status).toBe('waiting_human');
    expect(() => markNode(dir, 'website', 'review', 'done')).toThrow(/gate/i);
    const pending = waitGate(dir, 'website', 'review', 2);
    decideGate(dir, 'website', 'review', 'approved', 'Looks good');
    expect(await pending).toMatchObject({
      decision: 'approved',
      comment: 'Looks good',
      decidedAt: expect.any(String),
    });
    expect(readGraph(dir, 'website').nodes.review.status).toBe('done');
    expect(() => decideGate(dir, 'website', 'review', 'rejected')).toThrow(
      /waiting/i,
    );
    openGate(dir, 'website', 'review');
    expect(readGraph(dir, 'website').nodes.review.decision).toBeUndefined();
    expect(await waitGate(dir, 'website', 'review', 0.03)).toBeNull();
  });
  it('waits for rejection and validates human ownership and timeout', async () => {
    graph();
    expect(() => openGate(dir, 'website', 'plan')).toThrow(/human/i);
    setNode(dir, 'website', 'review', { owner: 'human' });
    openGate(dir, 'website', 'review');
    decideGate(dir, 'website', 'review', 'rejected', 'Needs work');
    expect(await waitGate(dir, 'website', 'review', 1)).toMatchObject({
      decision: 'rejected',
      comment: 'Needs work',
    });
    expect(readGraph(dir, 'website').nodes.review.status).toBe('failed');
    await expect(waitGate(dir, 'website', 'review', -1)).rejects.toThrow(
      /timeout/i,
    );
  });
  it('defaults missing JSON, missing nodes and partial metadata without overwriting Mermaid', () => {
    graph();
    rmSync(join(dir, 'graphs/website.json'));
    expect(readGraph(dir, 'website').nodes.ship).toMatchObject({
      owner: 'agent',
      status: 'pending',
    });
    writeFileSync(
      join(dir, 'graphs/website.json'),
      JSON.stringify({ nodes: { plan: { note: 'Existing' } } }),
    );
    expect(readGraph(dir, 'website').nodes.plan).toMatchObject({
      owner: 'agent',
      status: 'pending',
      note: 'Existing',
    });
    markNode(dir, 'website', 'plan', 'running');
    expect(readGraph(dir, 'website').mermaid).toContain('review{Review}');
  });
  it('parses implicit nodes, labels, semicolons and kebab-case ids; rejects malformed input', () => {
    product();
    createGraph(dir, 'one', { title: 'One' });
    writeGraph(
      dir,
      'one',
      'graph TD; start-here["Goal; with spaces"] -->|a label| next-step; next-step --> finish',
    );
    expect(Object.keys(readGraph(dir, 'one').nodes)).toEqual([
      'start-here',
      'next-step',
      'finish',
    ]);
    for (const source of [
      'sequenceDiagram\na->b',
      'flowchart LR\nbad_id[Bad]',
      'flowchart LR\n../bad[Bad]',
      'flowchart LR\nBAD[Bad]',
      'flowchart LR\na[Unclosed',
    ]) {
      expect(() => writeGraph(dir, 'one', source)).toThrow();
    }
  });
  it('parses compact edges without losing labels or inventing nodes from edge text', () => {
    product();
    createGraph(dir, 'compact', { title: 'Compact' });
    writeGraph(
      dir,
      'compact',
      'flowchart LR\nstart-here["A | B -- C"]-->review{Decide}\nreview -- rejected --> start-here\nreview-. approved .->finish:::success\nclassDef success fill:green',
    );
    const result = readGraph(dir, 'compact');
    expect(Object.keys(result.nodes)).toEqual([
      'start-here',
      'review',
      'finish',
    ]);
    expect(result.labels['start-here']).toBe('A | B -- C');
  });
  it('rejects unsafe ids and symlink escapes without writing outside the product', () => {
    graph();
    for (const id of [
      '../escape',
      '/tmp/escape',
      'bad_id',
      'Bad',
      '',
      'a/b',
      'a--b',
      '__proto__',
    ]) {
      expect(() => productDir(f.home, id)).toThrow(/id/i);
      expect(() => createGraph(dir, id, { title: 'Bad' })).toThrow(/id/i);
      expect(() => setNode(dir, 'website', id, { owner: 'human' })).toThrow(
        /id/i,
      );
    }
    symlinkSync(f.repo, join(f.home, 'escaped'));
    expect(() => productDir(f.home, 'escaped')).toThrow(/symlink/i);
    rmSync(join(dir, 'graphs/website.json'));
    symlinkSync(join(f.repo, 'outside.json'), join(dir, 'graphs/website.json'));
    expect(() => markNode(dir, 'website', 'plan', 'done')).toThrow(/symlink/i);
    expect(existsSync(join(f.repo, 'outside.json'))).toBe(false);
  });
});
it('keeps kebab-case ids that begin with Mermaid directive words', () => {
  product();
  createGraph(dir, 'keywords', { title: 'Keywords' });
  writeGraph(
    dir,
    'keywords',
    'flowchart LR\nend-to-end[Run e2e] --> release[Release]\nstyle-guide[Style guide] --> build[Build]\nsubgraph phase [Phase]\nclass-step[Class step] --> direction-check[Direction check]\nend',
  );
  expect(Object.keys(readGraph(dir, 'keywords').nodes)).toEqual([
    'end-to-end',
    'release',
    'style-guide',
    'build',
    'class-step',
    'direction-check',
  ]);
});
it('repairs malformed existing Mermaid through graph write and preserves assignments', () => {
  graph();
  setNode(dir, 'website', 'plan', { agent: 'codex', role: 'implement' });
  writeFileSync(join(dir, 'graphs/website.mmd'), 'flowchart LR\nplan[Unclosed');
  writeGraph(dir, 'website', 'flowchart LR\nplan[Fixed] --> ship[Ship]');
  expect(readGraph(dir, 'website')).toMatchObject({
    labels: { plan: 'Fixed' },
    nodes: { plan: { agent: 'codex', role: 'implement' } },
  });
});

it('ships phase, description and evidence guidance in both skill locations and AGENTS.md', () => {
  product();
  expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('mg evidence');
  for (const folder of ['skills', '.claude/skills']) {
    const read = (name: string) =>
      readFileSync(join(dir, folder, name, 'SKILL.md'), 'utf8');
    expect(read('graph-create')).toContain('subgraph');
    expect(read('graph-create')).toContain('--description');
    expect(read('graph-run')).toContain('mg evidence');
    expect(read('graph-run')).toContain('--ok');
    expect(read('graph-run')).toContain('--fail');
    expect(read('graph-run')).toContain(
      'mg gate wait approve --json --timeout 540',
    );
    expect(read('graph-run')).toContain('end the turn');
    expect(read('graph-run')).toContain('The app will message this session');
    expect(read('graph-run').indexOf('mg evidence approve')).toBeLessThan(
      read('graph-run').indexOf('mg gate open approve'),
    );
    expect(read('graph-architecture')).toContain('--description');
    expect(read('graph-architecture')).toContain('mg evidence');
  }
});

it('finds the first symlinked component of a path', () => {
  const alias = join(f.root, 'alias');
  symlinkSync(f.root, alias);
  expect(symlinkedComponent(join(f.root, 'home', 'missing'))).toBeUndefined();
  expect(symlinkedComponent(join(alias, 'home', 'missing'))).toBe(alias);
});
