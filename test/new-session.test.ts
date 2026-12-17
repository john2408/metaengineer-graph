// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  NewSession,
  orderedTemplates,
  templateOrigin,
} from '../src/web/NewSession.js';
import { request } from '../src/web/api.js';
import type { HarnessStatus } from '../src/server/harnessStatus.js';

vi.mock('../src/web/api.js', () => ({
  request: vi.fn(),
  errorText: (error: Error) => error.message,
}));
let root: Root, container: HTMLDivElement;
const status = (
  id: string,
  found: boolean,
  version: string | null,
  extra: Partial<HarnessStatus> = {},
): HarnessStatus => ({
  id,
  found,
  version,
  testedVersion: '1.0.0',
  sandboxed: true,
  readOnlyEnforced: true,
  interactive: true,
  ...extra,
});
// Invented versions; detection itself is covered in harness-status.test.ts.
const harnesses: HarnessStatus[] = [
  status('claude', true, '9.1.0'),
  status('codex', true, null),
  status('opencode', false, null, { sandboxed: false }),
  status('antigravity', true, '7.2.3', {
    sandboxed: false,
    interactive: false,
  }),
  status('fake', true, null, { interactive: false }),
];
const created = vi.fn();
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(request).mockImplementation(async (path, body) =>
    path === '/harnesses'
      ? harnesses
      : body === undefined
        ? [
            {
              id: 'bug-fix',
              title: 'Bug fix',
              description: 'Reproduce first',
              source: 'Built-in',
              worktree: false,
            },
            {
              id: 'existing',
              title: 'Custom',
              description: 'Product steps',
              source: 'Product',
              worktree: true,
            },
          ]
        : { id: 'session-new' },
  );
  await act(async () =>
    root.render(
      createElement(NewSession, {
        productId: 'demo',
        repos: [
          { name: 'app', path: '/app' },
          { name: 'docs', path: '/docs' },
        ],
        graphs: [
          {
            id: 'work',
            title: 'Work',
            description: '',
            kind: 'work',
            nodes: {},
            updatedAt: '',
          },
        ],
        onCancel() {},
        onCreate: created,
      }),
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
async function change(selector: string, value: string) {
  const input = container.querySelector<HTMLInputElement | HTMLSelectElement>(
    selector,
  )!;
  await act(async () => {
    const proto =
      input instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLSelectElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(
      new Event(input instanceof HTMLInputElement ? 'input' : 'change', {
        bubbles: true,
      }),
    );
  });
}
async function pick(selector: string) {
  await act(async () =>
    container.querySelector<HTMLInputElement>(selector)!.click(),
  );
}
async function submit() {
  await act(async () =>
    container
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
}
const starts = () =>
  [...container.querySelectorAll<HTMLInputElement>('input[name=start]')].map(
    (i) => i.value,
  );
it('offers templates first, then planning with the agent and continuing a graph', async () => {
  expect(container.textContent).toContain('New session');
  expect(container.querySelector('input[name=title][required]')).not.toBeNull();
  // Product and repo templates come before built-ins.
  expect(starts()).toEqual(['existing', 'bug-fix', ':plan', ':existing']);
  // The first template is preselected with its worktree default.
  expect(
    container.querySelector<HTMLInputElement>('input[value=existing]')!.checked,
  ).toBe(true);
  await pick('input[value=bug-fix]');
  expect(
    container.querySelector<HTMLInputElement>('input[name=worktree]')!.checked,
  ).toBe(false);
  expect(container.textContent).toContain('Reproduce first');
});
it('starts a template session with the goal, repo, worktree and chosen agent', async () => {
  await change('input[name=title]', 'Repair login');
  await act(async () => {
    const goal = container.querySelector('textarea[name=goal]')!;
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(goal, 'Safari only');
    goal.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await change('select[name=repo]', 'docs');
  await pick('input[value=bug-fix]');
  await pick('input[name=worktree]');
  expect(container.textContent).toContain('docs/.worktrees/repair-login');
  await pick('input[value=codex]');
  await submit();
  expect(request).toHaveBeenLastCalledWith('/products/demo/sessions', {
    title: 'Repair login',
    goal: 'Safari only',
    templateId: 'bug-fix',
    repo: 'docs',
    worktree: true,
    harness: 'codex',
  });
  expect(created).toHaveBeenCalledWith({ id: 'session-new' });
});
it('plans a new graph with the agent, or opens a shell on an existing graph', async () => {
  await change('input[name=title]', 'Checkout redesign');
  await pick('input[value=":plan"]');
  expect(
    container.querySelector<HTMLInputElement>('input[name=worktree]')!.checked,
  ).toBe(true);
  expect(container.textContent).toContain('work/checkout-redesign');
  await submit();
  expect(request).toHaveBeenLastCalledWith('/products/demo/sessions', {
    title: 'Checkout redesign',
    repo: 'app',
    worktree: true,
    harness: 'claude',
  });
  await pick('input[value=":existing"]');
  expect(container.querySelector('select[name=graph]')).not.toBeNull();
  await pick('input[value=shell]');
  await submit();
  expect(request).toHaveBeenLastCalledWith('/products/demo/sessions', {
    title: 'Checkout redesign',
    graphId: 'work',
    repo: 'app',
    worktree: false,
  });
});
it('can launch a template whose id is existing', async () => {
  await change('input[name=title]', 'Custom task');
  await pick('input[value=existing]');
  expect(container.querySelector('select[name=graph]')).toBeNull();
  await submit();
  expect(request).toHaveBeenLastCalledWith(
    '/products/demo/sessions',
    expect.objectContaining({ templateId: 'existing', worktree: true }),
  );
});
it('keeps the dialog open and shows server errors', async () => {
  await change('input[name=title]', 'Task');
  vi.mocked(request).mockRejectedValueOnce(new Error('Branch already exists'));
  await act(async () =>
    container
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  expect(container.querySelector('[role=alert]')?.textContent).toBe(
    'Branch already exists',
  );
  expect(created).not.toHaveBeenCalled();
});
it('remembers the last agent for the next session', async () => {
  await change('input[name=title]', 'First');
  await pick('input[value=opencode]');
  await submit();
  expect(localStorage.getItem('mg-session-harness')).toBe('opencode');
});
it('keeps a start picked before the templates finish loading', async () => {
  await act(async () => root.unmount());
  let resolve: (value: unknown) => void = () => {};
  vi.mocked(request).mockImplementationOnce(
    () => new Promise((r) => (resolve = r)),
  );
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(NewSession, {
        productId: 'demo',
        graphs: [],
        onCancel() {},
        onCreate: created,
      }),
    ),
  );
  await pick('input[value=":plan"]');
  await act(async () =>
    resolve([
      {
        id: 'bug-fix',
        title: 'Bug fix',
        description: '',
        source: 'Built-in',
        worktree: false,
      },
    ]),
  );
  expect(
    container.querySelector<HTMLInputElement>('input[value=":plan"]')!.checked,
  ).toBe(true);
  expect(
    container.querySelector<HTMLInputElement>('input[name=worktree]')!.checked,
  ).toBe(true);
});
it('starts an architecture graph when opened from Create architecture graph', async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(NewSession, {
        productId: 'demo',
        graphs: [],
        start: 'architecture',
        onCancel() {},
        onCreate: created,
      }),
    ),
  );
  expect(starts()[0]).toBe(':architecture');
  expect(
    container.querySelector<HTMLInputElement>('input[value=":architecture"]')!
      .checked,
  ).toBe(true);
  expect(
    container.querySelector<HTMLInputElement>('input[name=worktree]')!.checked,
  ).toBe(false);
  await change('input[name=title]', 'Product map');
  await submit();
  expect(request).toHaveBeenLastCalledWith('/products/demo/sessions', {
    title: 'Product map',
    kind: 'architecture',
    worktree: false,
    harness: 'claude',
  });
});
it('gives the worktree switch a stable name and describes the preview separately', async () => {
  const toggle = container.querySelector<HTMLInputElement>(
    'input[name=worktree]',
  )!;
  expect(toggle.closest('label')!.textContent).toBe('Create worktree');
  expect(toggle.getAttribute('aria-describedby')).toBe('worktree-preview');
  expect(container.querySelector('[role=radiogroup]')).toBeNull();
  await change('input[name=title]', '  Leading spaces  ');
  expect(container.querySelector('#worktree-preview')!.textContent).toContain(
    '.worktrees/leading-spaces',
  );
});
it('orders repo, then product, then built-in templates and labels their origin', () => {
  const t = (id: string, source: string, revision?: string) => ({
    id,
    title: id,
    description: '',
    source,
    worktree: true,
    ...(revision ? { revision } : {}),
  });
  const list = orderedTemplates([
    t('quick-task', 'Built-in'),
    t('mine', 'Product'),
    t('feature', 'Repo: acme-tools', 'origin/main'),
    t('issue-triage', 'Repo: acme-tools', 'origin/main'),
  ]);
  expect(list.map((x) => x.id)).toEqual([
    'feature',
    'issue-triage',
    'mine',
    'quick-task',
  ]);
  expect(templateOrigin(list[0])).toBe('acme-tools · origin/main');
  expect(templateOrigin(list[3])).toBe('Built-in');
});
it('preselects a template chosen on the start page', async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(NewSession, {
        productId: 'demo',
        graphs: [],
        template: 'bug-fix',
        onCancel() {},
        onCreate: created,
      }),
    ),
  );
  expect(
    container.querySelector<HTMLInputElement>('input[value=bug-fix]')!.checked,
  ).toBe(true);
  // It takes that template's worktree default once templates load.
  expect(
    container.querySelector<HTMLInputElement>('input[name=worktree]')!.checked,
  ).toBe(false);
});
it('keeps a planning preset from the start page after templates load', async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(NewSession, {
        productId: 'demo',
        graphs: [],
        template: ':plan',
        onCancel() {},
        onCreate: created,
      }),
    ),
  );
  expect(
    container.querySelector<HTMLInputElement>('input[value=":plan"]')!.checked,
  ).toBe(true);
});
it('cannot submit a preselected template before it has loaded', async () => {
  await act(async () => root.unmount());
  let resolve: (value: unknown) => void = () => {};
  vi.mocked(request).mockImplementationOnce(
    () => new Promise((r) => (resolve = r)),
  );
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(NewSession, {
        productId: 'demo',
        graphs: [],
        template: 'issue-triage',
        onCancel() {},
        onCreate: created,
      }),
    ),
  );
  await change('input[name=title]', 'Inbox');
  const startButton = () =>
    [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Start session',
    )!;
  expect(startButton().disabled).toBe(true);
  expect(container.textContent).toContain('Loading graphs');
  const calls = vi.mocked(request).mock.calls.length;
  await submit();
  // Nothing is sent while the template is unresolved.
  expect(vi.mocked(request).mock.calls.length).toBe(calls);
  await act(async () =>
    resolve([
      {
        id: 'issue-triage',
        title: 'Issue triage',
        description: '',
        source: 'Repo: acme-tools',
        revision: 'origin/main',
        worktree: true,
      },
    ]),
  );
  expect(startButton().disabled).toBe(false);
  await submit();
  expect(request).toHaveBeenLastCalledWith(
    '/products/demo/sessions',
    expect.objectContaining({ templateId: 'issue-triage' }),
  );
});

it('shows detected harnesses in the agent picker without blocking a missing one', () => {
  const segments = [
    ...container.querySelectorAll<HTMLLabelElement>('.session-agents .segment'),
  ];
  expect(segments.map((s) => s.textContent)).toEqual([
    'claude9.1.0',
    'codexinstalled',
    'opencodenot found',
    'Shell only',
  ]);
  const missing = segments[2];
  expect(missing.classList.contains('missing')).toBe(true);
  expect(missing.title).toMatch(/not found on the server's PATH/);
  expect(missing.querySelector('input')!.disabled).toBe(false);
  // Antigravity is a swarm worker only: a note, never an interactive choice.
  expect(
    [...container.querySelectorAll('.session-agent-note')].map(
      (n) => n.textContent,
    ),
  ).toEqual([
    'Antigravity 7.2.3 · swarm reviewer; implementing needs allowUnsandboxed in product.json',
  ]);
  expect(container.querySelector('input[value="antigravity"]')).toBeNull();
  expect(container.querySelector('input[value="fake"]')).toBeNull();
});
