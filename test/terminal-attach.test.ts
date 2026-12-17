// @vitest-environment jsdom
import { StrictMode, act, createElement } from 'react';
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

function stubBrowser() {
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
}
function fakeSocket() {
  const sent: object[] = [];
  const socket = new EventTarget() as WebSocket;
  Object.assign(socket, {
    readyState: WebSocket.OPEN,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  });
  const receive = (message: object) =>
    act(async () => {
      socket.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify(message) }),
      );
    });
  return { socket, sent, receive };
}
function mount(strict = false) {
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (id: string, socket: WebSocket) =>
    act(async () => {
      const terminal = createElement(Terminal, {
        key: id,
        theme: 'light',
        session: session(id),
        socket,
        visible: true,
        onReopen() {},
      });
      root.render(
        strict ? createElement(StrictMode, null, terminal) : terminal,
      );
    });
  const click = (selector: string) =>
    act(async () =>
      container.querySelector<HTMLButtonElement>(selector)!.click(),
    );
  return { render, click, unmount: () => act(async () => root.unmount()) };
}
const ready = (id: string, exited = false) => ({
  type: 'terminal-ready',
  session: id,
  exited,
});

it.each([false, true])(
  'sends input and resize only after the server attached this session (strict %s)',
  async (strict) => {
    stubBrowser();
    const { socket, sent, receive } = fakeSocket();
    const { render, unmount } = mount(strict);
    try {
      await render('one', socket);
      // The fit on open and a keystroke arrive before `terminal-ready`. Sending
      // them made the server answer "Invalid terminal message" at the top.
      handlers.resize({ cols: 100, rows: 30 });
      handlers.data('l');
      handlers.data('s');
      expect(
        sent.every((m) => (m as { type: string }).type === 'terminal'),
      ).toBe(true);
      expect(sent).toContainEqual({ type: 'terminal', session: 'one' });
      sent.length = 0;
      await receive(ready('one'));
      // Ready sends the size, then the keystrokes typed meanwhile, once.
      expect(sent).toEqual([
        { type: 'resize', cols: 80, rows: 24 },
        { type: 'input', data: 'ls' },
      ]);
      handlers.data('y');
      handlers.resize({ cols: 90, rows: 20 });
      expect(sent.slice(-2)).toEqual([
        { type: 'input', data: 'y' },
        { type: 'resize', cols: 90, rows: 20 },
      ]);
      // Switching sessions: until session two is ready, the socket is still
      // bound to session one, so nothing typed for two may be sent there.
      sent.length = 0;
      await render('two', socket);
      handlers.data('z');
      handlers.resize({ cols: 70, rows: 10 });
      expect(
        sent.every((m) => (m as { type: string }).type === 'terminal'),
      ).toBe(true);
      // A late ready for the previous session does not attach this one.
      await receive(ready('one'));
      expect(
        sent.every((m) => (m as { type: string }).type === 'terminal'),
      ).toBe(true);
      sent.length = 0;
      await receive(ready('two'));
      expect(sent).toEqual([
        { type: 'resize', cols: 80, rows: 24 },
        { type: 'input', data: 'z' },
      ]);
    } finally {
      await unmount();
    }
  },
);

it('waits for the new socket after a reconnect and drops typing into an exited session', async () => {
  stubBrowser();
  const first = fakeSocket(),
    second = fakeSocket();
  const { render, click, unmount } = mount();
  try {
    await render('one', first.socket);
    await first.receive(ready('one'));
    first.sent.length = 0;
    await click('.harness-codex');
    expect(first.sent).toEqual([
      { type: 'quick', harness: 'codex' },
      { type: 'input', data: 'codex\r' },
    ]);
    first.sent.length = 0;
    // Reconnect: the old socket is gone; the new one is not attached yet.
    await render('one', second.socket);
    handlers.data('a');
    handlers.resize({ cols: 60, rows: 10 });
    expect(first.sent).toEqual([]);
    expect(second.sent).toEqual([{ type: 'terminal', session: 'one' }]);
    // A quick button types only on the attached socket.
    await click('.harness-codex');
    expect(second.sent).toEqual([{ type: 'terminal', session: 'one' }]);
    // The server reports the session exited meanwhile: nothing is typed.
    second.sent.length = 0;
    await second.receive(ready('one', true));
    expect(second.sent).toEqual([{ type: 'resize', cols: 80, rows: 24 }]);
  } finally {
    await unmount();
  }
});
