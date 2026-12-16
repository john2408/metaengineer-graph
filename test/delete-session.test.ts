// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeleteSession } from '../src/web/DeleteSession.js';
import { WorkspaceRail } from '../src/web/rail/WorkspaceRail.js';
import type { SessionWithActivity } from '../src/core/types.js';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const session: SessionWithActivity = {
  id: 'session-1',
  graphId: 'triage',
  title: 'Issue triage today',
  harness: 'shell',
  state: 'exited',
  createdAt: '',
  lastActiveAt: '',
  archivedAt: '2026-11-09T12:00:00Z',
  worktree: {
    repo: 'app',
    path: '/repo/.worktrees/issue-triage-today',
    branch: 'triage/issue-triage-today',
    base: 'origin/main',
  },
  activity: null,
};

it('asks "are you sure", names the worktree and deletes only on confirm, with force opt-in', async () => {
  const onDelete = vi.fn(async () => {});
  const onCancel = vi.fn();
  act(() =>
    root.render(createElement(DeleteSession, { session, onDelete, onCancel })),
  );
  expect(host.textContent).toContain('Are you sure');
  expect(host.textContent).toContain('/repo/.worktrees/issue-triage-today');
  expect(host.textContent).toContain('triage/issue-triage-today');
  const buttons = [...host.querySelectorAll('button')];
  act(() => buttons.find((b) => b.textContent === 'Cancel')!.click());
  expect(onCancel).toHaveBeenCalled();
  expect(onDelete).not.toHaveBeenCalled();
  act(() =>
    host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(),
  );
  await act(async () =>
    buttons.find((b) => b.textContent === 'Delete session')!.click(),
  );
  expect(onDelete).toHaveBeenCalledWith(true);
});

it('shows a delete error and keeps the dialog open', async () => {
  const onDelete = vi.fn(async () => {
    throw new Error('Worktree has uncommitted changes');
  });
  act(() =>
    root.render(
      createElement(DeleteSession, { session, onDelete, onCancel: vi.fn() }),
    ),
  );
  await act(async () =>
    [...host.querySelectorAll('button')]
      .find((b) => b.textContent === 'Delete session')!
      .click(),
  );
  expect(host.querySelector('[role=alert]')?.textContent).toContain(
    'uncommitted',
  );
});

it('lists archived sessions in the rail with Restore and Delete', () => {
  const onRestore = vi.fn();
  const onDelete = vi.fn();
  act(() =>
    root.render(
      createElement(WorkspaceRail, {
        graphs: [],
        sessions: [],
        archived: [session],
        onRestore,
        onDelete,
        graphId: null,
        sessionId: null,
        collapsed: false,
        onToggle: vi.fn(),
        onGraph: vi.fn(),
        onSession: vi.fn(),
        onNewSession: vi.fn(),
      }),
    ),
  );
  expect(host.querySelector('.rail-archived summary')?.textContent).toContain(
    'Archived',
  );
  act(() =>
    host
      .querySelector<HTMLButtonElement>(
        '[aria-label="Restore Issue triage today"]',
      )!
      .click(),
  );
  act(() =>
    host
      .querySelector<HTMLButtonElement>(
        '[aria-label="Delete Issue triage today"]',
      )!
      .click(),
  );
  expect(onRestore).toHaveBeenCalledWith(session);
  expect(onDelete).toHaveBeenCalledWith(session);
  // Right-click an archived row; Escape returns focus to its Restore button.
  act(() => {
    host.querySelector('.rail-archived-item')!.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 9,
        clientY: 9,
      }),
    );
  });
  expect(
    [...document.querySelectorAll('[role=menuitem]')].map(
      (b) => b.firstChild?.textContent,
    ),
  ).toEqual(['Restore', 'Delete…']);
  act(() => {
    document
      .querySelector('[role=menu]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
  });
  expect(document.activeElement?.getAttribute('aria-label')).toBe(
    'Restore Issue triage today',
  );
});

it('opens a right-click menu on a rail session with Open, Archive and Delete', () => {
  const onSession = vi.fn();
  const onArchive = vi.fn();
  const onDelete = vi.fn();
  const live = { ...session, archivedAt: undefined, state: 'live' as const };
  const ended = {
    ...live,
    id: 'session-2',
    title: 'Ended',
    state: 'exited' as const,
  };
  act(() =>
    root.render(
      createElement(WorkspaceRail, {
        graphs: [],
        sessions: [live, ended],
        onArchive,
        onDelete,
        graphId: null,
        sessionId: null,
        collapsed: false,
        onToggle: vi.fn(),
        onGraph: vi.fn(),
        onSession,
        onNewSession: vi.fn(),
      }),
    ),
  );
  const rows = host.querySelectorAll<HTMLButtonElement>('.rail-session');
  const rightClick = (row: Element) =>
    act(() => {
      row.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 60,
        }),
      );
    });
  rightClick(rows[0]);
  const items = () => [
    ...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]'),
  ];
  expect(items().map((b) => b.firstChild?.textContent)).toEqual([
    'Open terminal',
    'Archive',
    'Delete…',
  ]);
  // A running session cannot be deleted from here.
  expect(items()[2].disabled).toBe(true);
  expect(document.activeElement).toBe(items()[0]);
  act(() => items()[1].click());
  expect(onArchive).toHaveBeenCalledWith(live);
  expect(document.querySelector('[role=menu]')).toBeNull();

  rightClick(rows[1]);
  expect(items()[2].disabled).toBe(false);
  act(() => items()[2].click());
  expect(onDelete).toHaveBeenCalledWith(ended);

  rightClick(rows[1]);
  act(() => {
    document
      .querySelector('[role=menu]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
  });
  expect(document.querySelector('[role=menu]')).toBeNull();
  // Escape hands focus back to the row that opened the menu.
  expect(document.activeElement).toBe(rows[1]);
  rightClick(rows[0]);
  act(() => {
    document
      .querySelector('[role=menu]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }),
      );
  });
  expect(document.querySelector('[role=menu]')).toBeNull();
  expect(document.activeElement).toBe(rows[0]);
});
