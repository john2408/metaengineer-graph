// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Graph, SessionWithActivity } from '../src/core/types.js';
import { Sessions } from '../src/web/Sessions.js';
import { FileNavigation } from '../src/web/files/FileLinks.js';

// xterm needs browser layout; its fit and scroll behavior has dedicated tests.
vi.mock('../src/web/Terminal.js', () => ({ Terminal: () => null }));
vi.mock('../src/web/Canvas.js', () => ({ Canvas: () => null }));

const graph: Graph = {
  id: 'session-graph',
  title: 'Session graph',
  description: '',
  kind: 'work',
  updatedAt: '',
  mermaid:
    'flowchart TB\nreview[Review] --> first{First gate}\nsecond{Second gate}',
  labels: { review: 'Review', first: 'First gate', second: 'Second gate' },
  phases: [],
  events: [],
  nodes: {
    second: { owner: 'human', status: 'waiting_human', updatedAt: '' },
    review: {
      owner: 'agent',
      status: 'done',
      updatedAt: '',
      evidence: [
        {
          ts: '2026-11-04T12:00:00Z',
          summary: 'Checks passed',
          link: 'repos/app/check.md',
        },
      ],
    },
    first: {
      owner: 'human',
      status: 'waiting_human',
      updatedAt: '',
      description: 'Original description',
      note: 'Latest gate note',
    },
  },
};
const session: SessionWithActivity = {
  id: 'terminal-one',
  graphId: graph.id,
  title: 'Session work',
  harness: 'codex',
  state: 'live',
  createdAt: '',
  lastActiveAt: '',
  activity: null,
};
let container: HTMLDivElement;
let root: Root;
const decide = vi.fn(async (): Promise<void | { notified: string[] }> => ({
  notified: [session.id],
}));
const openFile = vi.fn();
function render(
  value: Graph | null = graph,
  activeId: string | null = session.id,
) {
  root.render(
    createElement(
      FileNavigation.Provider,
      {
        value: { repos: [], open: openFile },
      },
      createElement(Sessions, {
        productId: 'demo',
        sessions: [session],
        graphs: [graph],
        activeId,
        graph: value,
        onDecide: decide,
        onSelect() {},
        onRefresh() {},
        onNew() {},
        socket: null,
        visible: true,
        theme: 'light',
      }),
    ),
  );
}
function button(text: string) {
  const found = [...container.querySelectorAll('button')].find(
    (b) =>
      b.textContent?.trim() === text || b.getAttribute('aria-label') === text,
  );
  expect(found, `button ${text}`).toBeDefined();
  return found!;
}
async function click(text: string) {
  await act(async () => button(text).click());
}
async function comment(value: string) {
  const input = container.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  sessionStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('shows the first waiting gate in graph order and navigates both directions', async () => {
  await act(async () => render());
  expect(container.textContent).toContain('First gate');
  expect(container.textContent).toContain('1 of 2');
  expect(container.querySelector('input')).toBeNull();
  await click('Next waiting gate');
  expect(container.textContent).toContain('Second gate');
  expect(container.textContent).toContain('2 of 2');
  await click('Previous waiting gate');
  expect(container.textContent).toContain('First gate');
});

it.each(['no session', 'canvas graph', 'none waiting'])(
  'hides the bar for %s',
  async (scenario) => {
    const value =
      scenario === 'canvas graph'
        ? { ...graph, id: 'canvas-graph' }
        : scenario === 'none waiting'
          ? { ...graph, nodes: {} }
          : graph;
    await act(async () =>
      render(value, scenario === 'no session' ? null : session.id),
    );
    expect(container.textContent).not.toContain('Needs you');
  },
);

it('prompts and focuses on empty rejection, then accepts an explicit second click', async () => {
  await act(async () => render());
  await click('Reject');
  expect(decide).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(container.querySelector('input'));
  expect(container.textContent).toContain('Tell the agent what to change');
  await click('Reject');
  expect(decide).toHaveBeenCalledWith('session-graph', 'first', 'rejected', '');
  expect(container.textContent).toContain(
    'Rejected — the agent has been notified',
  );
});

it('uses the entered rejection comment immediately and resets the prompt when changing gates', async () => {
  await act(async () => render());
  await click('Reject');
  await click('Next waiting gate');
  await click('Reject');
  expect(decide).not.toHaveBeenCalled();
  await comment('Fix the failing check');
  await click('Reject');
  expect(decide).toHaveBeenCalledWith(
    'session-graph',
    'second',
    'rejected',
    'Fix the failing check',
  );
});

it('shares incoming evidence and latest note, opens Files, and remembers Details', async () => {
  await act(async () => render());
  await click('Details');
  expect(container.textContent).toContain('Latest gate note');
  expect(container.textContent).toContain('Checks passed');
  await click('repos/app/check.md');
  expect(openFile).toHaveBeenCalledWith(['repos/app/check.md']);
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => render());
  expect(button('Details').getAttribute('aria-expanded')).toBe('true');
});

it('keeps a failed decision available and displays the error', async () => {
  decide.mockRejectedValueOnce(new Error('Gate changed; retry'));
  await act(async () => render());
  await click('Approve');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'Gate changed; retry',
  );
  expect(button('Approve').disabled).toBe(false);
});

it('works when localStorage is unavailable', async () => {
  vi.stubGlobal('localStorage', {
    getItem() {
      throw new Error('Storage unavailable');
    },
    setItem() {
      throw new Error('Storage unavailable');
    },
  });
  await act(async () => render());
  expect(button('Details').getAttribute('aria-expanded')).toBe('false');
  await click('Details');
  expect(container.textContent).toContain('Checks passed');
  await click('Details');
  expect(container.querySelector('input')).toBeNull();
});

it('keeps a fresh confirmation visible for four seconds after a second decision', async () => {
  vi.useFakeTimers();
  await act(async () => render());
  await click('Approve');
  await act(async () => vi.advanceTimersByTime(3000));
  await act(async () =>
    render({ ...graph, nodes: { second: graph.nodes.second } }),
  );
  await click('Approve');
  await act(async () => vi.advanceTimersByTime(3000));
  expect(container.textContent).toContain(
    'Approved — the agent has been notified',
  );
  await act(async () => vi.advanceTimersByTime(1000));
  expect(container.textContent).not.toContain('the agent has been notified');
});

it('removes a decided gate on refresh and clears the inline confirmation after four seconds', async () => {
  vi.useFakeTimers();
  await act(async () => render());
  await click('Approve');
  await act(async () => render({ ...graph, nodes: {} }));
  expect(container.textContent).not.toContain('Needs you');
  expect(container.textContent).toContain(
    'Approved — the agent has been notified',
  );
  await act(async () => vi.advanceTimersByTime(4000));
  expect(container.textContent).not.toContain('the agent has been notified');
});

it('loads and decides the session graph while the canvas still shows another graph', async () => {
  sessionStorage.setItem('mg-token', 'test-token');
  sessionStorage.setItem('mg-product', 'demo');
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'WebSocket',
    class {
      close() {}
    },
  );
  const canvasGraph: Graph = {
    ...graph,
    id: 'canvas-graph',
    title: 'Canvas graph',
  };
  const product = {
    name: 'Demo',
    pattern: 'monorepo',
    repos: [],
    createdAt: '',
  };
  let sessionGraphReads = 0;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    let body: unknown;
    // The server names the notified agents; here the shell-only case.
    if (init?.method === 'POST') body = { notified: [] };
    else if (path === '/api/products') body = [{ ...product, id: 'demo' }];
    else if (path === '/api/products/demo')
      body = { product, graphs: [canvasGraph, graph], current: canvasGraph.id };
    else if (path.endsWith('/sessions')) body = [session];
    else if (path.endsWith('/graphs/canvas-graph')) body = canvasGraph;
    // Hold the second read (the canvas refresh) so the two graphs differ.
    else if (path.endsWith('/graphs/session-graph')) {
      if (++sessionGraphReads > 1) return new Promise<Response>(() => {});
      body = graph;
    } else throw new Error(`Unexpected request ${path}`);
    return { ok: true, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', fetch);
  vi.resetModules();
  const { App } = await import('../src/web/App.js');
  await act(async () => root.render(createElement(App)));
  // The graph row carries its session: open the terminal from its menu.
  const row = [...container.querySelectorAll('button')].find((b) =>
    b.getAttribute('aria-label')?.startsWith('Session graph ·'),
  )!;
  await act(async () => {
    row.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 5,
        clientY: 5,
      }),
    );
  });
  await click('Open terminal');
  expect(container.querySelector('#graph-pane')?.textContent).toContain(
    'Canvas graph',
  );
  const terminal = container.querySelector('#terminal-pane')!;
  expect(terminal.textContent).toContain('First gate');
  await act(async () =>
    [...terminal.querySelectorAll('button')]
      .find((b) => b.textContent?.trim() === 'Approve')!
      .click(),
  );
  const decisionCalls = fetch.mock.calls.filter(([path]) =>
    path.endsWith('/decision'),
  );
  expect(decisionCalls).toHaveLength(1);
  expect(decisionCalls[0][0]).toBe(
    '/api/products/demo/graphs/session-graph/nodes/first/decision',
  );
  expect(JSON.parse(decisionCalls[0][1]!.body as string)).toEqual({
    decision: 'approved',
  });
  expect(terminal.textContent).toContain(
    'Approved — no agent was running to notify',
  );
});

it.each([
  ['an empty list', { notified: [] }],
  ['no result', undefined],
])(
  'never claims a notification for %s (shell-only session)',
  async (_, result) => {
    decide.mockResolvedValueOnce(result);
    await act(async () => render());
    await click('Approve');
    expect(container.textContent).toContain(
      'Approved — no agent was running to notify',
    );
    expect(container.textContent).not.toContain('has been notified');
  },
);

it('never approves when Enter submits the comment form', async () => {
  await act(async () => render());
  await click('Details');
  await comment('Use real bike photos');
  await act(async () => {
    container
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(decide).not.toHaveBeenCalled();
  await click('Approve');
  expect(decide).toHaveBeenCalledWith(
    'session-graph',
    'first',
    'approved',
    'Use real bike photos',
  );
});
