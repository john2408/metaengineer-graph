// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Sessions } from '../src/web/Sessions.js';
import type { Graph, TerminalSession } from '../src/core/types.js';

const { xterm, fit, writes } = vi.hoisted(() => {
  const buffer = { viewportY: 0, baseY: 200 };
  const writes: (() => void)[] = [];
  return {
    writes,
    fit: vi.fn(),
    xterm: {
      options: {},
      cols: 80,
      rows: 24,
      buffer: { active: buffer },
      loadAddon: vi.fn(),
      open: vi.fn(),
      onData: () => ({ dispose() {} }),
      onResize: () => ({ dispose() {} }),
      dispose() {},
      reset() {},
      focus() {},
      write: vi.fn((_data: string, callback?: () => void) => {
        if (callback) writes.push(callback);
      }),
      scrollToBottom: vi.fn(() => {
        buffer.viewportY = buffer.baseY;
      }),
    },
  };
});
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor() {
      return xterm;
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = fit;
  },
}));
vi.mock('../src/web/theme.js', () => ({ terminalPalette: () => ({}) }));
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(['exited', 'live'] as const)(
  'uses one status bar, flushes replay before scrolling, and refits on resize (%s)',
  async (state) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
      callback();
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    let resize = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const socket = new EventTarget() as WebSocket;
    Object.assign(socket, { readyState: WebSocket.OPEN, send: vi.fn() });
    const receive = (message: object) =>
      socket.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify(message) }),
      );
    const session: TerminalSession = {
      id: 'session-one',
      graphId: 'work',
      title: 'Work',
      harness: 'claude',
      state,
      createdAt: '',
      lastActiveAt: '',
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    const gateGraph: Graph = {
      id: 'work',
      title: 'Work',
      description: '',
      kind: 'work',
      updatedAt: '',
      mermaid: 'flowchart TB\ngate{Continue?}',
      labels: { gate: 'Continue?' },
      nodes: {
        gate: { owner: 'human', status: 'waiting_human', updatedAt: '' },
      },
      events: [],
      phases: [],
    };
    const render = (visible: boolean, graph: Graph | null = null) =>
      root.render(
        createElement(Sessions, {
          productId: 'demo',
          sessions: [session],
          graphs: [],
          graph,
          onDecide: async () => {},
          activeId: session.id,
          onSelect() {},
          onRefresh() {},
          onNew() {},
          socket,
          visible,
          theme: 'dark',
        }),
      );
    try {
      writes.length = 0;
      xterm.buffer.active.viewportY = 0;
      await act(async () => render(true));
      const host = container.querySelector<HTMLElement>('.terminal-host')!;
      Object.defineProperties(host, {
        clientWidth: { value: 500 },
        clientHeight: { value: 300, configurable: true },
      });
      expect(host.parentElement!.className).toBe('terminal-frame');
      expect(container.querySelectorAll('.terminal-tools')).toHaveLength(1);
      if (state === 'exited') {
        expect(container.textContent).toContain(
          'Saved scrollback · Exited · read only',
        );
        expect(container.textContent).toContain('Reopen');
      }
      await act(async () => {
        receive({
          type: 'output',
          session: session.id,
          data: 'saved\r\nLAST LINE',
        });
        receive({
          type: 'terminal-ready',
          session: session.id,
          exited: state === 'exited',
        });
      });
      expect(xterm.write).toHaveBeenCalledWith('saved\r\nLAST LINE');
      expect(xterm.scrollToBottom).not.toHaveBeenCalled();
      expect(writes).toHaveLength(1);
      await act(async () => writes.shift()!());
      expect(xterm.buffer.active.viewportY).toBe(200);
      fit.mockClear();
      xterm.scrollToBottom.mockClear();
      await act(async () => resize());
      expect(fit).toHaveBeenCalledOnce();
      expect(xterm.scrollToBottom).toHaveBeenCalledOnce();
      // jsdom does not lay out flex boxes. Model the host heights delivered by
      // ResizeObserver as the bar appears, expands, collapses and disappears.
      for (const [phase, height] of [
        ['appears', 240],
        ['expands', 140],
        ['collapses', 240],
        ['disappears', 300],
      ] as const) {
        await act(async () => {
          if (phase === 'appears') render(true, gateGraph);
          else if (phase === 'disappears') render(true);
          else
            container
              .querySelector<HTMLButtonElement>('[aria-controls$="-details"]')!
              .click();
        });
        expect(container.querySelector('.terminal-needs-you') !== null).toBe(
          phase !== 'disappears',
        );
        if (phase === 'expands' || phase === 'collapses')
          expect(container.querySelector('input') !== null).toBe(
            phase === 'expands',
          );
        Object.defineProperty(host, 'clientHeight', {
          value: height,
          configurable: true,
        });
        fit.mockClear();
        xterm.scrollToBottom.mockClear();
        await act(async () => resize());
        expect(fit).toHaveBeenCalledOnce();
        expect(xterm.buffer.active.viewportY).toBe(200);
        expect(xterm.scrollToBottom).toHaveBeenCalledOnce();
      }
      xterm.buffer.active.viewportY = 50;
      xterm.scrollToBottom.mockClear();
      await act(async () => resize());
      expect(xterm.scrollToBottom).not.toHaveBeenCalled();
      await act(async () => render(false));
      xterm.buffer.active.viewportY = 200;
      await act(async () => render(true));
      expect(xterm.buffer.active.viewportY).toBe(200);
      if (state === 'live') {
        await act(async () =>
          receive({ type: 'terminal-exit', session: session.id }),
        );
        expect(container.querySelectorAll('.terminal-tools')).toHaveLength(1);
        expect(container.textContent).toContain('Reopen');
      }
    } finally {
      await act(async () => root.unmount());
    }
  },
);
