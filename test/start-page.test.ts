// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Canvas } from '../src/web/Canvas.js';

let root: Root, container: HTMLDivElement;
const start = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
function render(templates: object[]) {
  return act(async () =>
    root.render(
      createElement(Canvas, {
        graph: null,
        selected: null,
        onSelect() {},
        onTerminal() {},
        theme: 'light',
        storageKey: 'test',
        templates,
        onStart: start,
      } as never),
    ),
  );
}
it('offers the repo graphs on the empty start page and starts one', async () => {
  await render([
    {
      id: 'issue-triage',
      title: 'Issue triage',
      description: '',
      source: 'Repo: acme-tools',
      revision: 'origin/main',
      worktree: false,
    },
  ]);
  expect(container.textContent).toContain('Start your first session');
  expect(container.textContent).toContain('acme-tools · origin/main');
  const item = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Issue triage'),
  )!;
  await act(async () => item.click());
  expect(start).toHaveBeenLastCalledWith('issue-triage');
  const plan = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('plan a new graph'),
  )!;
  await act(async () => plan.click());
  expect(start).toHaveBeenLastCalledWith(':plan');
});
it('falls back to a single New session button without templates', async () => {
  await render([]);
  const button = [...container.querySelectorAll('button')].find(
    (b) => b.textContent === 'New session',
  )!;
  await act(async () => button.click());
  expect(start).toHaveBeenCalledOnce();
});
