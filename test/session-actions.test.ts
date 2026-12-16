// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { Sessions } from '../src/web/Sessions.js';
import { request } from '../src/web/api.js';
vi.mock('../src/web/Terminal.js', () => ({ Terminal: () => null }));
vi.mock('../src/web/api.js', () => ({
  request: vi.fn(),
  errorText: (error: Error) => error.message,
}));
it('shows a worktree branch and requires explicit force after a removal refusal', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div'),
    root = createRoot(container),
    refresh = vi.fn();
  document.body.append(container);
  const session = {
    id: 'session-one',
    graphId: 'work',
    title: 'Task',
    harness: 'codex',
    state: 'exited' as const,
    createdAt: '',
    lastActiveAt: '',
    worktree: {
      repo: 'app',
      path: '/repo/.worktrees/task',
      branch: 'work/task',
      base: 'main',
    },
  };
  const button = (text: string) =>
    [...container.querySelectorAll('button')].find(
      (b) =>
        b.textContent?.trim() === text || b.getAttribute('aria-label') === text,
    )!;
  try {
    await act(async () =>
      root.render(
        createElement(Sessions, {
          productId: 'demo',
          sessions: [session],
          graphs: [],
          activeId: session.id,
          onSelect() {},
          onRefresh: refresh,
          onNew() {},
          socket: null,
          visible: true,
          theme: 'light',
          graph: null,
          onDecide: async () => {},
        }),
      ),
    );
    expect(container.textContent).toContain('work/task');
    await act(async () => button('Remove worktree for Task').click());
    expect(container.querySelector('[role=dialog]')).not.toBeNull();
    vi.mocked(request).mockRejectedValueOnce(
      new Error('Worktree has uncommitted changes'),
    );
    await act(async () => button('Remove worktree').click());
    expect(request).toHaveBeenLastCalledWith(
      '/products/demo/sessions/session-one/remove-worktree',
      { force: false },
    );
    expect(container.textContent).toContain('uncommitted changes');
    await act(async () =>
      container
        .querySelector<HTMLInputElement>('input[type=checkbox]')!
        .click(),
    );
    vi.mocked(request).mockResolvedValueOnce({});
    await act(async () => button('Remove worktree').click());
    expect(request).toHaveBeenLastCalledWith(
      '/products/demo/sessions/session-one/remove-worktree',
      { force: true },
    );
    expect(refresh).toHaveBeenCalledOnce();
    expect(container.querySelector('[role=dialog]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
