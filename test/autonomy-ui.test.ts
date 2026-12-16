// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Autonomy, Graph } from '../src/core/types.js';
import type { WorkView } from '../src/server/api.js';
import { AutonomySwitch, AutonomyChip } from '../src/web/inspector/Autonomy.js';
import { GraphHeading } from '../src/web/graph/GraphHeading.js';
import { WorkspaceRail } from '../src/web/rail/WorkspaceRail.js';
import { Inspector } from '../src/web/Inspector.js';
import { request } from '../src/web/api.js';
vi.mock('../src/web/api.js', () => ({
  request: vi.fn(),
  errorText: (e: Error) => e.message,
}));
const ts = '2026-12-01T12:00:00Z';
const autonomy = (patch: Partial<Autonomy> = {}): Autonomy => ({
  on: false,
  budget: { parallel: 3, workerMinutes: 30, runMinutes: 120, tokens: 2000000 },
  used: { minutes: 34, tokens: 0, tokensUnknownRuns: 0, workers: 0 },
  stoppedReason: null,
  ...patch,
});
const graph: Graph = {
  id: 'task',
  title: 'Task',
  description: '',
  kind: 'work',
  updatedAt: ts,
  mermaid: 'flowchart TB\nwork[Work]',
  labels: { work: 'Work' },
  phases: [],
  events: [],
  nodes: {
    work: { owner: 'agent', status: 'running', updatedAt: ts },
    gate: { owner: 'human', status: 'waiting_human', updatedAt: ts },
  },
};
function row(
  patch: Partial<WorkView['work'][number]> = {},
): WorkView['work'][number] {
  return {
    id: 'w-12345678',
    node: 'work',
    item: 'one',
    round: 1,
    kind: 'implement',
    harness: 'fake',
    sandboxed: true,
    result: 'running',
    createdAt: ts,
    startedAt: ts,
    tokens: null,
    minutes: null,
    reason: undefined,
    finishedAt: undefined,
    stuckAt: undefined,
    stopRequested: undefined,
    ...patch,
  };
}
const graphPath = '/products/demo/graphs/task';
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(request).mockReset();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
async function render(element: ReactElement) {
  await act(async () => root.render(element));
}
it('shows editable defaults off and disables fields on', async () => {
  for (const on of [false, true]) {
    await render(
      createElement(AutonomySwitch, {
        autonomy: autonomy({ on }),
        graphPath,
        onRefresh: vi.fn(),
      }),
    );
    const fields = [
      ...container.querySelectorAll<HTMLInputElement>('input[type=number]'),
    ];
    expect(fields.map((f) => f.value)).toEqual(['3', '30', '120', '2000000']);
    expect(fields.every((f) => f.disabled === on)).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('[role=switch]')!.checked,
    ).toBe(on);
  }
});
it('posts the budget on toggle and shows server errors inline', async () => {
  vi.mocked(request).mockRejectedValue(
    new Error('Budget parallel must be a positive integer no greater than 100'),
  );
  await render(
    createElement(AutonomySwitch, {
      autonomy: autonomy(),
      graphPath,
      onRefresh: vi.fn(),
    }),
  );
  await act(async () =>
    container.querySelector<HTMLInputElement>('[role=switch]')!.click(),
  );
  expect(request).toHaveBeenCalledWith(graphPath + '/autonomy', {
    on: true,
    budget: autonomy().budget,
  });
  expect(container.querySelector('[role=alert]')!.textContent).toContain(
    'Budget parallel',
  );
});
it('posts off without stopping running workers', async () => {
  vi.mocked(request).mockResolvedValue(autonomy());
  const onRefresh = vi.fn();
  await render(
    createElement(AutonomySwitch, {
      autonomy: autonomy({ on: true }),
      graphPath,
      onRefresh,
    }),
  );
  await act(async () =>
    container.querySelector<HTMLInputElement>('[role=switch]')!.click(),
  );
  expect(request).toHaveBeenCalledWith(graphPath + '/autonomy', { on: false });
  expect(onRefresh).toHaveBeenCalled();
});
it.each([
  [412000, 0, '412k of 2M tokens'],
  [412000, 1, '≥ 412k tokens · +1 run unknown'],
  [0, 1, 'tokens unknown (1 run)'],
  [0, 2, 'tokens unknown (2 runs)'],
])(
  'shows honest token usage (%i, %i)',
  async (tokens, tokensUnknownRuns, text) => {
    await render(
      createElement(AutonomyChip, {
        autonomy: autonomy({
          on: true,
          since: ts,
          used: { minutes: 34, tokens, tokensUnknownRuns, workers: 2 },
        }),
        work: [row({ tokens: 100 }), row({ id: 'w-87654321', tokens: 100 })],
        graphPath,
        onRefresh: vi.fn(),
      }),
    );
    expect(container.textContent).toContain(
      'Autonomous · 34 of 120 min · 2 of 3 agents',
    );
    expect(container.textContent).toContain(text);
    if (!tokens) expect(container.textContent).not.toContain('0 tokens');
    expect(container.querySelector('button')!.textContent).toBe('Stop');
  },
);
it('omits unreported usage while running rows await token accounting', async () => {
  await render(
    createElement(AutonomyChip, {
      autonomy: autonomy({ on: true, since: ts }),
      work: [row()],
      graphPath,
      onRefresh: vi.fn(),
    }),
  );
  expect(container.textContent).toContain('1 of 3 agents');
  expect(container.textContent).not.toContain('tokens');
});
it('posts Stop, disables it while pending, and shows a failure', async () => {
  let reject!: (e: Error) => void;
  vi.mocked(request).mockImplementation(
    () =>
      new Promise((_, no) => {
        reject = no;
      }),
  );
  await render(
    createElement(AutonomyChip, {
      autonomy: autonomy({ on: true }),
      work: [],
      graphPath,
      onRefresh: vi.fn(),
    }),
  );
  await act(async () => container.querySelector('button')!.click());
  expect(request).toHaveBeenCalledWith(graphPath + '/autonomy/stop', {});
  expect(container.querySelector('button')!.disabled).toBe(true);
  await act(async () => reject(new Error('Could not stop')));
  expect(container.querySelector('[role=alert]')!.textContent).toBe(
    'Could not stop',
  );
  expect(container.querySelector('button')!.disabled).toBe(false);
});
it.each([
  [
    'tokens budget exhausted',
    'Stopped: 2.0M of 2M tokens measured · +1 run unknown',
  ],
  ['runMinutes budget exhausted', 'Stopped: 120 of 120 min used'],
  ['Stopped in the app', 'Stopped in the app'],
  ['sToPpEd in the app', 'sToPpEd in the app'],
  ['Manual cancellation', 'Stopped: Manual cancellation'],
])('shows stopped reason %s', async (stoppedReason, text) => {
  await render(
    createElement(AutonomyChip, {
      autonomy: autonomy({
        since: ts,
        stoppedReason,
        used: {
          minutes: 120,
          tokens: 2000000,
          tokensUnknownRuns: 1,
          workers: 2,
        },
      }),
      work: [],
      graphPath,
      onRefresh: vi.fn(),
    }),
  );
  expect(container.textContent).toBe(text);
  expect(container.querySelector('button')).toBeNull();
});
it('keeps Stop available after a budget stop with running and queued workers', async () => {
  const onRefresh = vi.fn();
  vi.mocked(request).mockResolvedValue(autonomy());
  await render(
    createElement(AutonomyChip, {
      autonomy: autonomy({
        since: ts,
        stoppedReason: 'runMinutes budget exhausted',
        used: { minutes: 120, tokens: 0, tokensUnknownRuns: 0, workers: 2 },
      }),
      work: [
        row(),
        row({ id: 'w-2' }),
        row({ id: 'w-3', result: 'queued' }),
        row({ result: 'delivered' }),
      ],
      graphPath,
      onRefresh,
    }),
  );
  expect(container.querySelector('.autonomy-chip > span')!.textContent).toBe(
    'Stopped: 120 of 120 min used · 2 agents still running · 1 queued',
  );
  const stop = container.querySelector('button');
  expect(stop?.textContent).toBe('Stop');
  await act(async () => stop!.click());
  expect(request).toHaveBeenCalledWith(graphPath + '/autonomy/stop', {});
  expect(onRefresh).toHaveBeenCalledOnce();
});
it.each([
  ['queued', '1 queued'],
  ['running', '1 agent still running'],
] as const)(
  'shows Stop for a %s row without a stopped reason or prior autonomy run',
  async (result, text) => {
    await render(
      createElement(AutonomyChip, {
        autonomy: autonomy(),
        work: [row({ result }), row({ result: 'stopped' })],
        graphPath,
        onRefresh: vi.fn(),
      }),
    );
    expect(container.querySelector('.autonomy-chip > span')?.textContent).toBe(
      text,
    );
    expect(container.querySelector('button')?.textContent).toBe('Stop');
    expect(container.querySelector('button')?.disabled).toBe(false);
    if (result === 'queued') {
      expect(container.textContent).not.toContain('running');
    }
  },
);
it('shows the heading chip with Stop instead of the working pill for queued work when autonomy was never on', async () => {
  await render(
    createElement(GraphHeading, {
      graph,
      sessions: [
        {
          id: 'session-1',
          graphId: graph.id,
          title: 'Working session',
          harness: 'fake',
          createdAt: ts,
          lastActiveAt: ts,
          state: 'live',
          activity: { ts, type: 'mark', status: 'running', by: 'mg' },
        },
      ],
      workView: {
        autonomy: autonomy(),
        work: [row({ result: 'queued', startedAt: undefined })],
      },
      graphPath,
      onWorkChange: vi.fn(),
    }),
  );
  expect(container.querySelector('.autonomy-chip button')?.textContent).toBe(
    'Stop',
  );
  expect(
    container.querySelector('.working-pill:not(.autonomy-chip)'),
  ).toBeNull();
});
it('hides the chip when never on', async () => {
  await render(
    createElement(AutonomyChip, {
      autonomy: autonomy(),
      work: [],
      graphPath,
      onRefresh: vi.fn(),
    }),
  );
  expect(container.textContent).toBe('');
});
const rail = {
  graphs: [graph],
  sessions: [],
  graphId: graph.id,
  sessionId: null,
  collapsed: false,
  onToggle: vi.fn(),
  onGraph: vi.fn(),
  onSession: vi.fn(),
  onNewSession: vi.fn(),
};
it('shows running agents and stuck navigation, ignoring finished stuck rows', async () => {
  const onSelectNode = vi.fn();
  await render(
    createElement(WorkspaceRail, {
      ...rail,
      workView: {
        autonomy: autonomy(),
        work: [
          row({ stuckAt: ts }),
          row({ id: 'w-87654321' }),
          row({ result: 'delivered', stuckAt: ts }),
        ],
      },
      onSelectNode,
    }),
  );
  expect(container.querySelector('.rail-summary')!.textContent).toBe(
    '2 agents running · 1 stuck · 1 decision needs you',
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('.rail-summary button')!.click(),
  );
  expect(onSelectNode).toHaveBeenCalledWith('work');
});
it('keeps the existing rail line with no work and pluralizes one agent', async () => {
  await render(
    createElement(WorkspaceRail, {
      ...rail,
      workView: { autonomy: autonomy(), work: [] },
    }),
  );
  expect(container.querySelector('.rail-summary')!.textContent).toBe(
    '1 running · 1 decision needs you',
  );
  await render(
    createElement(WorkspaceRail, {
      ...rail,
      workView: { autonomy: autonomy({ on: true }), work: [row()] },
    }),
  );
  expect(container.querySelector('.rail-summary')!.textContent).toBe(
    '1 agent running · 1 decision needs you',
  );
  expect(container.querySelector('.rail-summary button')).toBeNull();
});
it('shows the switch only in the active work graph Overview', async () => {
  for (const [kind, archivedAt, selected, shown] of [
    ['work', undefined, null, true],
    ['architecture', undefined, null, false],
    ['work', ts, null, false],
    ['work', undefined, 'work', false],
  ] as const) {
    await render(
      createElement(Inspector, {
        graph: { ...graph, kind, archivedAt },
        selected,
        onOpen: vi.fn(),
        onDecide: vi.fn(),
        workView: { autonomy: autonomy(), work: [] },
        graphPath,
        onWorkChange: vi.fn(),
      }),
    );
    expect(!!container.querySelector('[role=switch]')).toBe(shown);
  }
});

it('counts only server-accounted unknown runs, excluding running rows with null tokens', async () => {
  await render(
    createElement(AutonomyChip, {
      autonomy: autonomy({
        on: true,
        since: ts,
        used: { minutes: 34, tokens: 412000, tokensUnknownRuns: 1, workers: 2 },
      }),
      work: [
        row(),
        row({ id: 'w-2' }),
        row({ id: 'w-3' }),
        row({ result: 'delivered', finishedAt: ts }),
        row({ result: 'delivered', finishedAt: '2026-11-01T12:00:00Z' }),
      ],
      graphPath,
      onRefresh: vi.fn(),
    }),
  );
  expect(container.textContent).toContain('3 of 3 agents');
  expect(container.textContent).toContain('≥ 412k tokens · +1 run unknown');
});
it('does not present a canceled queued row as a run with unknown usage', async () => {
  await render(
    createElement(AutonomyChip, {
      autonomy: autonomy({ on: true, since: ts }),
      work: [row({ result: 'stopped', startedAt: undefined, finishedAt: ts })],
      graphPath,
      onRefresh: vi.fn(),
    }),
  );
  expect(container.textContent).not.toContain('tokens');
});
