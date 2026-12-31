// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { App } from '../src/web/App.js';
import { request } from '../src/web/api.js';
import type { Graph } from '../src/core/types.js';
import type { WorkView } from '../src/server/api.js';
import type { WorkControls } from '../src/web/inspector/Autonomy.js';
vi.mock('../src/web/api.js', () => ({
  token: 'test-token',
  startGraph: null,
  request: vi.fn(),
  errorText: (e: Error) => e.message,
}));
vi.mock('../src/web/theme.js', () => ({
  useTheme: () => ({ mode: 'light', theme: 'light', changeMode: vi.fn() }),
}));
vi.mock('../src/web/Canvas.js', () => ({ Canvas: () => null }));
vi.mock('../src/web/Inspector.js', () => ({
  Inspector: (p: WorkControls) =>
    createElement(
      'output',
      null,
      p.workView ? `${p.graphPath}:${p.workView.work.length}` : 'loading',
    ),
}));
vi.mock('../src/web/Sessions.js', () => ({ Sessions: () => null }));
vi.mock('../src/web/NewSession.js', () => ({
  NewSession: () => null,
  orderedTemplates: (t: unknown) => t,
}));
vi.mock('../src/web/files/Files.js', () => ({ Files: () => null }));
const ts = '2026-12-01T12:00:00Z';
const graph: Graph = {
  id: 'one',
  title: 'One',
  description: '',
  kind: 'work',
  updatedAt: ts,
  mermaid: 'flowchart TB\nwork[Work]',
  labels: {},
  phases: [],
  events: [],
  nodes: {},
};
const idle: WorkView = {
  autonomy: {
    on: false,
    budget: {
      parallel: 3,
      workerMinutes: 30,
      runMinutes: 120,
      tokens: 2000000,
    },
    used: { minutes: 0, tokens: 0, tokensUnknownRuns: 0, workers: 0 },
    stoppedReason: null,
  },
  work: [],
};
let data: WorkView, container: HTMLDivElement, root: Root;
class FakeSocket {
  static current: FakeSocket;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor() {
    FakeSocket.current = this;
  }
  close() {}
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('WebSocket', FakeSocket);
  sessionStorage.setItem('mg-product', 'demo');
  data = structuredClone(idle);
  vi.mocked(request)
    .mockReset()
    .mockImplementation(async (path) => {
      if (path.endsWith('/work')) return structuredClone(data);
      if (path === '/products/demo')
        return {
          product: { name: 'Demo', repos: [] },
          graphs: [graph, { ...graph, id: 'two', title: 'Two' }],
          current: 'one',
        };
      if (path.endsWith('/graphs/one')) return graph;
      if (path.endsWith('/graphs/two'))
        return { ...graph, id: 'two', title: 'Two' };
      if (path.endsWith('/sessions') || path === '/products') return [];
      return {};
    });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});
const reads = () =>
  vi
    .mocked(request)
    .mock.calls.filter(([path]) => path.endsWith('/work'))
    .map(([path]) => path);
async function mount() {
  await act(async () => root.render(createElement(App)));
}
async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
}
async function changed() {
  await act(async () =>
    FakeSocket.current.onmessage?.({
      data: JSON.stringify({ type: 'changed' }),
    }),
  );
}
it('fetches on open and live revision; polls only while on or work is live', async () => {
  await mount();
  expect(reads()).toEqual(['/products/demo/graphs/one/work']);
  await tick();
  expect(reads()).toHaveLength(1);
  data.autonomy.on = true;
  await changed();
  expect(reads()).toHaveLength(2);
  await tick();
  expect(reads()).toHaveLength(3);
  data.autonomy.on = false;
  await tick();
  expect(reads()).toHaveLength(4);
  await tick();
  expect(reads()).toHaveLength(4);
  data.work = [
    {
      id: 'w-12345678',
      node: 'work',
      item: 'one',
      round: 1,
      kind: 'implement',
      harness: 'fake',
      sandboxed: true,
      result: 'queued',
      createdAt: ts,
      tokens: null,
      minutes: null,
    } as WorkView['work'][number],
  ];
  await changed();
  await tick();
  expect(reads()).toHaveLength(6);
  data.work[0].result = 'running';
  await tick();
  expect(reads()).toHaveLength(7);
  data.work[0].result = 'stopped';
  await tick();
  expect(reads()).toHaveLength(8);
  await tick();
  expect(reads()).toHaveLength(8);
});
it('discards stale graph responses, cancels old polling, and cleans up on unmount', async () => {
  data.autonomy.on = true;
  await mount();
  let finish!: (data: WorkView) => void;
  const original = vi.mocked(request).getMockImplementation()!;
  vi.mocked(request).mockImplementation((path) =>
    path === '/products/demo/graphs/one/work'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : original(path),
  );
  await tick();
  const next = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Two'),
  )!;
  await act(async () => next.click());
  expect(container.querySelector('output')!.textContent).toBe(
    '/products/demo/graphs/two:0',
  );
  await act(async () =>
    finish({ ...idle, work: [{} as WorkView['work'][number]] }),
  );
  expect(container.querySelector('output')!.textContent).toBe(
    '/products/demo/graphs/two:0',
  );
  const previous = reads().filter((p) => p.includes('/one/')).length;
  await tick();
  expect(reads().filter((p) => p.includes('/one/'))).toHaveLength(previous);
  await act(async () => root.unmount());
  const count = reads().length;
  await tick();
  expect(reads()).toHaveLength(count);
});

it('keeps polling live work after a revision fetch fails', async () => {
  data.autonomy.on = true;
  await mount();
  const original = vi.mocked(request).getMockImplementation()!;
  let fail = true;
  vi.mocked(request).mockImplementation((path) => {
    if (path.endsWith('/work') && fail) {
      fail = false;
      return Promise.reject(new Error('Temporary failure'));
    }
    return original(path);
  });
  await changed();
  const count = reads().length;
  await tick();
  expect(reads()).toHaveLength(count + 1);
});

it('retries an initial failure without a revision and stops once idle is known', async () => {
  const original = vi.mocked(request).getMockImplementation()!;
  let fail = true;
  vi.mocked(request).mockImplementation((path) => {
    if (path.endsWith('/work') && fail) {
      fail = false;
      return Promise.reject(new Error('Temporary failure'));
    }
    return original(path);
  });
  await mount();
  expect(container.querySelector('output')!.textContent).toBe('loading');
  await tick();
  expect(reads()).toHaveLength(2);
  expect(container.querySelector('output')!.textContent).toBe(
    '/products/demo/graphs/one:0',
  );
  await tick();
  expect(reads()).toHaveLength(2);
});
