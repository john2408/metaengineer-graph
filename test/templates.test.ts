import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import { markNode } from '../src/core/graphs.js';
import {
  getTemplate,
  instantiateTemplate,
  loadTemplates,
  refreshTemplates,
  listTemplates,
  saveTemplate,
  defaultPrompt,
  templatePrompt,
  terminalSafe,
} from '../src/core/templates.js';

let f: ReturnType<typeof fixture>, dir: string;
beforeEach(() => {
  f = fixture();
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
});
afterEach(() => f.cleanup());
function template(folder: string, id = 'quick-task', meta: object = {}) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, `${id}.mmd`),
    'flowchart TB\ndo[Do] --> approve{Approve?}',
  );
  writeFileSync(
    join(folder, `${id}.template.json`),
    JSON.stringify({ title: 'Custom', description: 'Reusable', ...meta }),
  );
}
it('merges built-ins, product and linked repo templates with later overrides', () => {
  expect(
    listTemplates(dir)
      .map((t) => t.id)
      .sort(),
  ).toEqual(['bug-fix', 'feature', 'quick-task']);
  template(join(dir, 'templates'));
  expect(listTemplates(dir).find((t) => t.id === 'quick-task')).toMatchObject({
    source: 'Product',
    worktree: true,
  });
  template(join(f.repo, 'graph-templates'), 'quick-task', { worktree: false });
  expect(listTemplates(dir).find((t) => t.id === 'quick-task')).toMatchObject({
    source: 'Repo: app',
    worktree: false,
  });
});
it('instantiates fresh pending graphs with unique ids, session title and human diamonds', () => {
  template(join(dir, 'templates'));
  const first = instantiateTemplate(dir, 'quick-task', 'Fix login');
  expect(first).toMatchObject({
    id: 'quick-task-fix-login',
    title: 'Fix login',
    description: 'Reusable',
    nodes: { approve: { owner: 'human', status: 'pending' } },
  });
  markNode(dir, first.id, 'do', 'done');
  const second = instantiateTemplate(dir, 'quick-task', 'Fix login');
  expect(second.id).toBe('quick-task-fix-login-2');
  expect(second.nodes.do.status).toBe('pending');
  expect(second.events).toEqual([]);
  expect(saveTemplate(dir, first.id, { id: 'saved' })).toMatchObject({
    id: 'saved',
    worktree: true,
  });
  expect(
    saveTemplate(dir, first.id, { id: 'shared', to: 'repo:app' }).source,
  ).toBe('Repo: app');
  expect(() => saveTemplate(dir, first.id, { to: 'repo:missing' })).toThrow();
});
it('rejects invalid ids, metadata and escaping symlinks', () => {
  expect(() => instantiateTemplate(dir, '../escape', 'Title')).toThrow(/id/i);
  template(join(dir, 'templates'), 'bad', { worktree: 'yes' });
  expect(() => listTemplates(dir)).toThrow(/worktree/i);
});
it('never follows template files or directories outside their source', () => {
  template(join(dir, 'templates'));
  symlinkSync(
    join(dir, 'templates', 'quick-task.mmd'),
    join(dir, 'templates', 'escape.mmd'),
  );
  writeFileSync(
    join(dir, 'templates', 'escape.template.json'),
    '{"title":"Escape","description":""}',
  );
  expect(() => listTemplates(dir)).toThrow(/symlink/i);
});
it('expands supported placeholders literally without recursively expanding values', () => {
  expect(
    templatePrompt('{{graph}} {{product}} {{worktree}} {{branch}} {{title}}', {
      graph: 'task',
      product: '/product',
      worktree: '/repo/.worktrees/task',
      branch: 'fix/task',
      title: '{{graph}} $&',
      goal: '',
    }),
  ).toBe('task /product /repo/.worktrees/task fix/task {{graph}} $&');
});
const values = {
  graph: 'g',
  product: '/p',
  worktree: '/r/.worktrees/x',
  branch: 'fix/x',
  title: 'X',
  goal: 'Login fails on Safari',
};
it('appends the goal unless the template places it with {{goal}}', () => {
  expect(templatePrompt('Fix {{title}}.', values)).toBe(
    'Fix X. Goal: Login fails on Safari',
  );
  expect(templatePrompt('Fix {{title}}: {{goal}}.', values)).toBe(
    'Fix X: Login fails on Safari.',
  );
  expect(templatePrompt('Fix {{title}}.', { ...values, goal: '' })).toBe(
    'Fix X.',
  );
});
it('asks the agent to plan a new graph with graph-create when no template is chosen', () => {
  const plan = defaultPrompt('plan', values);
  expect(plan).toContain('/p/skills/graph-create/SKILL.md');
  expect(plan).toContain('graph g');
  expect(plan).toContain('on branch fix/x');
  expect(plan).toContain('Goal: Login fails on Safari');
  expect(defaultPrompt('existing', { ...values, branch: '' })).not.toContain(
    'branch',
  );
  expect(defaultPrompt('template', values)).toContain(
    '/p/skills/graph-run/SKILL.md',
  );
});
it('keeps the full template id and shortens only the title slug to fit graph ids', () => {
  const id = `template-${'long'.repeat(14)}`;
  template(join(dir, 'templates'), id);
  const first = instantiateTemplate(dir, id, 'A'.repeat(80));
  expect(first.id.startsWith(`${id}-`)).toBe(true);
  expect(first.id).toHaveLength(100);
  const second = instantiateTemplate(dir, id, 'A'.repeat(80));
  expect(second.id.startsWith(`${id}-`)).toBe(true);
  expect(second.id).toHaveLength(100);
  expect(second.id).toMatch(/-2$/);
});

it('makes terminal input one plain line without control characters', () => {
  expect(
    terminalSafe('Fix\r\nlogin\u001b[2J now\u0003\u0004\u007f\u009b done '),
  ).toBe('Fix login[2J now done');
});
it('points architecture sessions at the graph-architecture skill', () => {
  expect(defaultPrompt('architecture', values)).toContain(
    '/p/skills/graph-architecture/SKILL.md',
  );
});
describe('repo templates from the default branch', () => {
  function git(...args: string[]) {
    return execFileSync('git', ['-C', f.repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }
  function commitAll(message: string) {
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', message);
  }
  beforeEach(() => {
    const origin = join(f.root, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
    git('checkout', '-qb', 'main');
    git('remote', 'add', 'origin', origin);
    template(join(f.repo, 'graph-templates'), 'triage', {
      title: 'Committed triage',
      worktree: false,
    });
    commitAll('templates');
    git('push', '-q', 'origin', 'main');
    git('remote', 'set-head', 'origin', 'main');
  });
  it('reads merged templates from origin, not a stale or dirty checkout', async () => {
    // Someone else merged a newer version; the local checkout is behind.
    const clone = join(f.root, 'clone');
    execFileSync('git', ['clone', '-q', join(f.root, 'origin.git'), clone]);
    template(join(clone, 'graph-templates'), 'triage', {
      title: 'Merged triage',
      worktree: false,
    });
    template(join(clone, 'graph-templates'), 'feature', {
      title: 'Merged feature',
    });
    execFileSync('git', ['-C', clone, 'add', '-A']);
    execFileSync('git', [
      '-C',
      clone,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'newer',
    ]);
    execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'main']);
    // And the local copy has an uncommitted edit.
    template(join(f.repo, 'graph-templates'), 'triage', { title: 'Dirty' });
    await refreshTemplates(dir, 0);
    const listed = listTemplates(dir);
    expect(listed.find((t) => t.id === 'triage')).toMatchObject({
      title: 'Merged triage',
      source: 'Repo: app',
      revision: 'origin/main',
    });
    expect(listed.find((t) => t.id === 'feature')).toMatchObject({
      title: 'Merged feature',
      revision: 'origin/main',
    });
    const graph = instantiateTemplate(dir, 'feature', 'New thing');
    expect(graph.title).toBe('New thing');
  });
  it('still offers templates that exist only in the working tree', () => {
    template(join(f.repo, 'graph-templates'), 'draft', { title: 'Draft' });
    expect(listTemplates(dir).find((t) => t.id === 'draft')).toMatchObject({
      title: 'Draft',
      source: 'Repo: app',
    });
    expect(
      listTemplates(dir).find((t) => t.id === 'draft')!.revision,
    ).toBeUndefined();
  });
  it('uses origin/main without origin/HEAD, even on a feature branch', async () => {
    git('remote', 'set-head', 'origin', '--delete');
    git('checkout', '-qb', 'feature/x');
    template(join(f.repo, 'graph-templates'), 'triage', {
      title: 'Feature branch copy',
    });
    commitAll('feature');
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'triage')).toMatchObject({
      title: 'Committed triage',
      revision: 'origin/main',
    });
  });
  it('accepts executable template files', async () => {
    git('update-index', '--chmod=+x', 'graph-templates/triage.mmd');
    git('-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'exec');
    git('push', '-q', 'origin', 'main');
    git('fetch', '-q', 'origin');
    expect(
      git('ls-tree', 'origin/main', '--', 'graph-templates/triage.mmd'),
    ).toMatch(/^100755/);
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'triage')!.title).toBe(
      'Committed triage',
    );
  });
  it('builds a session graph from the revision it resolved, even if origin moves', async () => {
    await loadTemplates(dir);
    const entry = getTemplate(dir, 'triage');
    const clone = join(f.root, 'clone2');
    execFileSync('git', ['clone', '-q', join(f.root, 'origin.git'), clone]);
    writeFileSync(
      join(clone, 'graph-templates', 'triage.mmd'),
      'flowchart TB\nother[Other]',
    );
    execFileSync('git', [
      '-C',
      clone,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@t',
      'commit',
      '-qam',
      'moved',
    ]);
    execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'main']);
    await refreshTemplates(dir, 0);
    const graph = instantiateTemplate(dir, 'triage', 'Today', entry);
    expect(Object.keys(graph.nodes)).toEqual(['do', 'approve']);
    // A fresh lookup does see the moved revision.
    expect(
      Object.keys(instantiateTemplate(dir, 'triage', 'Later').nodes),
    ).toEqual(['other']);
  });
  it('shares one background fetch between concurrent refreshes', async () => {
    const first = refreshTemplates(dir, 0);
    const second = refreshTemplates(dir, 0);
    await Promise.all([first, second]);
    expect(await refreshTemplates(dir, 60_000)).toBeUndefined();
  });
  it('refuses a committed symlink as template metadata', async () => {
    symlinkSync(
      '/etc/hosts',
      join(f.repo, 'graph-templates', 'meta.template.json'),
    );
    writeFileSync(
      join(f.repo, 'graph-templates', 'meta.mmd'),
      'flowchart TB\na[A]',
    );
    commitAll('meta');
    git('push', '-q', 'origin', 'main');
    git('fetch', '-q', 'origin');
    await loadTemplates(dir);
    expect(() => listTemplates(dir)).toThrow(/regular file/);
  });
  it('refuses a committed symlink in place of a template file', async () => {
    symlinkSync('/etc/hosts', join(f.repo, 'graph-templates', 'evil.mmd'));
    writeFileSync(
      join(f.repo, 'graph-templates', 'evil.template.json'),
      '{"title":"Evil","description":""}',
    );
    commitAll('evil');
    git('push', '-q', 'origin', 'main');
    git('fetch', '-q', 'origin');
    await loadTemplates(dir);
    expect(() => listTemplates(dir)).toThrow(/regular file/);
  });
  it('learns a remote default branch other than main without origin/HEAD', async () => {
    const origin = join(f.root, 'origin.git');
    // The remote's default branch is "trunk"; this clone has no origin/HEAD.
    git('push', '-q', 'origin', 'main:trunk');
    execFileSync('git', [
      '-C',
      origin,
      'symbolic-ref',
      'HEAD',
      'refs/heads/trunk',
    ]);
    execFileSync('git', ['-C', origin, 'branch', '-qD', 'main']);
    git('remote', 'set-head', 'origin', '--delete');
    git('update-ref', '-d', 'refs/remotes/origin/main');
    // No tracking ref for the reported default yet, and a single-branch
    // fetch mapping that would not create one: the fetch must still do it.
    git('update-ref', '-d', 'refs/remotes/origin/trunk');
    git(
      'config',
      'remote.origin.fetch',
      '+refs/heads/feature/y:refs/remotes/origin/feature/y',
    );
    git('checkout', '-qb', 'feature/y');
    await refreshTemplates(dir, 0);
    expect(listTemplates(dir).find((t) => t.id === 'triage')).toMatchObject({
      revision: 'origin/trunk',
    });
  });
  it('ignores unrelated large files and refuses oversized template files', async () => {
    writeFileSync(
      join(f.repo, 'graph-templates', 'diagram.png'),
      Buffer.alloc(20 * 1024 * 1024),
    );
    commitAll('big unrelated file');
    git('push', '-q', 'origin', 'main');
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'triage')).toBeDefined();
    writeFileSync(
      join(f.repo, 'graph-templates', 'huge.mmd'),
      `flowchart TB\n${'%% x\n'.repeat(80_000)}`,
    );
    writeFileSync(
      join(f.repo, 'graph-templates', 'huge.template.json'),
      '{"title":"Huge","description":""}',
    );
    commitAll('huge template');
    git('push', '-q', 'origin', 'main');
    await expect(loadTemplates(dir)).rejects.toThrow(/too large/);
  });
  it('reads many large template files in chunks', async () => {
    // 45 x 200 KiB is over the old single 8 MiB read.
    for (let i = 0; i < 45; i++)
      template(join(f.repo, 'graph-templates'), `big-${i}`, {
        title: `Big ${i}`,
        description: 'x'.repeat(200 * 1024),
      });
    commitAll('many big');
    git('push', '-q', 'origin', 'main');
    await loadTemplates(dir);
    expect(
      listTemplates(dir).filter((t) => t.id.startsWith('big-')),
    ).toHaveLength(45);
  });
  it('sees a fetch that finishes while another load is running', async () => {
    const clone = join(f.root, 'clone3');
    execFileSync('git', ['clone', '-q', join(f.root, 'origin.git'), clone]);
    template(join(clone, 'graph-templates'), 'triage', { title: 'Raced' });
    execFileSync('git', ['-C', clone, 'add', '-A']);
    execFileSync('git', [
      '-C',
      clone,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'raced',
    ]);
    execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'main']);
    const early = loadTemplates(dir);
    await refreshTemplates(dir, 0);
    await early;
    expect(listTemplates(dir).find((t) => t.id === 'triage')!.title).toBe(
      'Raced',
    );
  });
  it('offers no repo templates, not the working tree, when the first read fails', async () => {
    template(join(f.repo, 'graph-templates'), 'triage', { title: 'Dirty' });
    // Corrupt the committed template blob so reading the tree fails.
    const sha = git('rev-parse', 'origin/main:graph-templates/triage.mmd');
    rmSync(join(f.repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2)));
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'triage')).toBeUndefined();
  });
  it('retries a failed first read and recovers', async () => {
    const sha = git('rev-parse', 'origin/main:graph-templates/triage.mmd');
    const object = join(
      f.repo,
      '.git',
      'objects',
      sha.slice(0, 2),
      sha.slice(2),
    );
    const saved = readFileSync(object);
    rmSync(object);
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'triage')).toBeUndefined();
    writeFileSync(object, saved);
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'triage')!.title).toBe(
      'Committed triage',
    );
  });
  it('size-caps working-tree template files', async () => {
    writeFileSync(
      join(f.repo, 'graph-templates', 'local.template.json'),
      JSON.stringify({ title: 'Local', description: 'x'.repeat(300 * 1024) }),
    );
    writeFileSync(
      join(f.repo, 'graph-templates', 'local.mmd'),
      'flowchart TB\na[A]',
    );
    await loadTemplates(dir);
    expect(() => listTemplates(dir)).toThrow(/too large/);
  });
  it('gives every concurrent caller the same fatal error', async () => {
    writeFileSync(
      join(f.repo, 'graph-templates', 'huge.mmd'),
      `flowchart TB\n${'%% x\n'.repeat(80_000)}`,
    );
    writeFileSync(
      join(f.repo, 'graph-templates', 'huge.template.json'),
      '{"title":"Huge","description":""}',
    );
    commitAll('huge');
    git('push', '-q', 'origin', 'main');
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => loadTemplates(dir)),
    );
    expect(results.map((r) => r.status)).toEqual([
      'rejected',
      'rejected',
      'rejected',
      'rejected',
    ]);
  });
  it('refuses a working-tree template that is not a regular file', async () => {
    execFileSync('mkfifo', [join(f.repo, 'graph-templates', 'pipe.mmd')]);
    writeFileSync(
      join(f.repo, 'graph-templates', 'pipe.template.json'),
      '{"title":"Pipe","description":""}',
    );
    await loadTemplates(dir);
    expect(() => listTemplates(dir)).toThrow(/regular file/);
  });
});
describe('local-only repos', () => {
  function git(...args: string[]) {
    return execFileSync('git', ['-C', f.repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }
  it('does not fall back to the working tree when a committed branch is corrupt', async () => {
    git('checkout', '-qb', 'main');
    template(join(f.repo, 'graph-templates'), 'local', { title: 'Committed' });
    git('add', '-A');
    git('-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', 'tpl');
    const commit = git('rev-parse', 'HEAD');
    rmSync(
      join(f.repo, '.git', 'objects', commit.slice(0, 2), commit.slice(2)),
    );
    template(join(f.repo, 'graph-templates'), 'local', { title: 'Dirty' });
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'local')).toBeUndefined();
    // Moving to a branch without commits is legitimate: the working tree
    // is offered again.
    git('symbolic-ref', 'HEAD', 'refs/heads/fresh');
    await loadTemplates(dir);
    expect(listTemplates(dir).find((t) => t.id === 'local')!.title).toBe(
      'Dirty',
    );
  });
});
