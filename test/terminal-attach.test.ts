// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Terminal } from '../src/web/Terminal.js';
import type { TerminalSession } from '../src/core/types.js';

// xterm fires onResize as soon as the host is fitted, which happens before the
// server has bound this terminal's session to the shared socket.
const { xterm, handlers } = vi.hoisted(() => {
  const handlers: {
    data: (data: string) => void;
    resize: (size: { cols: number; rows: number }) => void;
  } = { data() {}, resize() {} };
  return {
    handlers,
    xterm: {
      options: {},
      cols: 80,
      rows: 24,
      buffer: { active: { viewportY: 0, baseY: 0 } },
      loadAddon() {},
      open() {},
      onData(callback: (data: string) => void) {
        handlers.data = callback;
        return { dispose() {} };
      },
      onResize(callback: (size: { cols: number; rows: number }) => void) {
        handlers.resize = callback;
        return { dispose() {} };
      },
      dispose() {},
      reset() {},
      focus() {},
      write(_data: string, callback?: () => void) {
        callback?.();
      },
      scrollToBottom() {},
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
    fit() {}
  },
}));
vi.mock('../src/web/theme.js', () => ({ terminalPalette: () => ({}) }));
afterEach(() => vi.unstubAllGlobals());

const session = (id: string): TerminalSession => ({
  id,
  graphId: 'work',
  title: id,
  harness: 'shell',
  state: 'live',
  createdAt: '',
  lastActiveAt: '',
});

it('sends input and resize only after the server attached this session', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    callback();
    return 1;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const sent: { type: string; session?: string }[] = [];
  const socket = new EventTarget() as WebSocket;
  Object.assign(socket, {
    readyState: WebSocket.OPEN,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  });
  const receive = (message: object) =>
    socket.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify(message) }),
    );
  const root = createRoot(document.createElement('div'));
  const render = (id: string) =>
    root.render(
      createElement(Terminal, {
        key: id,
        theme: 'light',
        session: session(id),
        socket,
        visible: true,
        onReopen() {},
      }),
    );
  try {
    await act(async () => render('one'));
    // The fit on open and a keystroke arrive before `terminal-ready`. Sending
    // them made the server answer "Invalid terminal message" at the top.
    handlers.resize({ cols: 100, rows: 30 });
    handlers.data('x');
    expect(sent).toEqual([{ type: 'terminal', session: 'one' }]);
    await act(async () =>
      receive({ type: 'terminal-ready', session: 'one', exited: false }),
    );
    expect(sent.at(-1)).toEqual({ type: 'resize', cols: 80, rows: 24 });
    handlers.data('y');
    handlers.resize({ cols: 90, rows: 20 });
    expect(sent.slice(-2)).toEqual([
      { type: 'input', data: 'y' },
      { type: 'resize', cols: 90, rows: 20 },
    ]);
    // Switching sessions: until session two is ready, the socket is still
    // bound to session one, so a keystroke must not be sent there.
    sent.length = 0;
    await act(async () => render('two'));
    handlers.data('z');
    handlers.resize({ cols: 70, rows: 10 });
    expect(sent).toEqual([{ type: 'terminal', session: 'two' }]);
    // A late ready for the previous session does not attach this one.
    await act(async () =>
      receive({ type: 'terminal-ready', session: 'one', exited: false }),
    );
    handlers.data('z');
    expect(sent).toEqual([{ type: 'terminal', session: 'two' }]);
    await act(async () =>
      receive({ type: 'terminal-ready', session: 'two', exited: false }),
    );
    handlers.data('z');
    expect(sent.at(-1)).toEqual({ type: 'input', data: 'z' });
  } finally {
    await act(async () => root.unmount());
  }
});
