import { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { TerminalSession } from '../core/types.js';
import { terminalPalette, type Theme } from './theme.js';
import { Icon } from './Icon.js';

export function Terminal({
  socket,
  visible,
  theme,
  session,
  onReopen,
  onArchive,
  onDelete,
  onSendPrompt,
}: {
  theme: Theme;
  session: TerminalSession;
  socket: WebSocket | null;
  visible: boolean;
  onReopen: () => void;
  onArchive?: () => void;
  onDelete?: () => void;
  /** Send the session's graph instructions to the agent running now. */
  onSendPrompt?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<XTerm | null>(null);
  const fit = useRef<(() => void) | null>(null);
  const currentSocket = useRef(socket);
  // The socket is shared by every terminal and binds to one session per
  // `terminal` message. Until the server confirms this session with
  // `terminal-ready`, input and resize would reach no session ("Invalid
  // terminal message") or the previously attached one. Ready sends the size
  // and the keystrokes typed meanwhile, in order.
  const attached = useRef<WebSocket | null>(null);
  const pending = useRef('');
  const [started, setStarted] = useState(false);
  const [ready, setReady] = useState(false);
  const [exited, setExited] = useState(false);
  const readOnly = exited || session.state === 'exited';
  currentSocket.current = socket;
  useEffect(() => {
    const terminal = new XTerm({
      cursorBlink: !matchMedia('(prefers-reduced-motion: reduce)').matches,
      disableStdin: session.state === 'exited',
      fontSize: parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          '--text-md',
        ),
      ),
      fontFamily: getComputedStyle(document.documentElement)
        .getPropertyValue('--font-mono')
        .trim(),
      theme: terminalPalette(),
      scrollback: 5000,
    });
    const addon = new FitAddon();
    terminal.loadAddon(addon);
    terminal.open(host.current!);
    term.current = terminal;
    const fitTerminal = () => {
      if (!host.current?.clientWidth || !host.current.clientHeight) return;
      const buffer = terminal.buffer.active;
      const atBottom = buffer.viewportY === buffer.baseY;
      addon.fit();
      if (atBottom) terminal.scrollToBottom();
    };
    fit.current = fitTerminal;
    const input = terminal.onData((data) => {
      const ws = currentSocket.current;
      if (ws && ws === attached.current && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'input', data }));
      else pending.current = (pending.current + data).slice(-4096);
    });
    const resize = terminal.onResize(({ cols, rows }) => {
      const ws = currentSocket.current;
      if (ws && ws === attached.current && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    });
    const observer = new ResizeObserver(fitTerminal);
    observer.observe(host.current!);
    return () => {
      observer.disconnect();
      input.dispose();
      resize.dispose();
      terminal.dispose();
      term.current = null;
      fit.current = null;
    };
  }, []);
  useEffect(() => {
    if (term.current) term.current.options.theme = terminalPalette();
  }, [theme]);
  useEffect(() => {
    if (visible) {
      setStarted(true);
      const frame = requestAnimationFrame(() => {
        fit.current?.();
        term.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [visible]);
  useEffect(() => {
    setReady(false);
    setExited(false);
    attached.current = null;
    if (!socket || !started) return;
    term.current?.reset();
    const receive = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data));
      if (message.session && message.session !== session.id) return;
      if (message.type === 'output') term.current?.write(message.data);
      if (message.type === 'terminal-ready') {
        attached.current = socket;
        setReady(true);
        setExited(Boolean(message.exited));
        if (term.current)
          term.current.options.disableStdin = Boolean(message.exited);
        const t = term.current;
        if (t) {
          // Writes are asynchronous: flush all replayed output before fitting
          // and scrolling, otherwise the saved log can open above its end.
          t.write('', () => {
            if (term.current !== t) return;
            fit.current?.();
            t.scrollToBottom();
          });
          socket.send(
            JSON.stringify({ type: 'resize', cols: t.cols, rows: t.rows }),
          );
          if (pending.current && !message.exited)
            socket.send(
              JSON.stringify({ type: 'input', data: pending.current }),
            );
          pending.current = '';
        }
      }
      if (message.type === 'error')
        term.current?.write(`\r\n${message.message}\r\n`);
      if (message.type === 'terminal-exit') {
        setExited(true);
        if (term.current) term.current.options.disableStdin = true;
        term.current?.write(
          `\r\nTerminal exited${message.exitCode === undefined ? '' : ` (${message.exitCode})`}. Use Reopen to continue.\r\n`,
        );
      }
    };
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ type: 'terminal', session: session.id }));
    return () => {
      attached.current = null;
      socket.removeEventListener('message', receive);
    };
  }, [socket, started, session.id]);
  function command(name: string) {
    // `ready` can lag a socket change by one render; check the attachment.
    const ws = attached.current;
    if (!ws || ws !== socket || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'quick', harness: name }));
    ws.send(JSON.stringify({ type: 'input', data: `${name}\r` }));
    term.current?.focus();
  }
  return (
    <div className="terminal-pane">
      <div className="terminal-tools">
        <span>
          {readOnly
            ? 'Saved scrollback · Exited · read only'
            : ready
              ? session.harness
              : 'Connecting…'}
          {session.worktree && (
            <span className="worktree-badge" title={session.worktree.path}>
              <Icon name="worktree" size={14} /> {session.worktree.branch}
            </span>
          )}
        </span>
        {readOnly ? (
          <div>
            <button onClick={onReopen}>Reopen</button>
            {onArchive && (
              <button className="quiet" onClick={onArchive}>
                Archive
              </button>
            )}
            {onDelete && (
              <button className="quiet danger-text" onClick={onDelete}>
                Delete
              </button>
            )}
          </div>
        ) : (
          <div>
            {onSendPrompt &&
              session.startPrompt &&
              ['claude', 'codex', 'opencode'].includes(session.harness) && (
                <button
                  className={session.promptSent ? 'quiet' : 'primary'}
                  disabled={!ready}
                  onClick={onSendPrompt}
                  title={
                    session.promptSent
                      ? 'Send the graph instructions to the agent again'
                      : 'The agent has not received the graph instructions yet'
                  }
                >
                  <Icon name="graph" size={14} />{' '}
                  {session.promptSent
                    ? 'Resend graph'
                    : 'Send graph instructions'}
                </button>
              )}
            {onArchive && (
              <button
                className="quiet"
                onClick={onArchive}
                title="End the terminal and hide the session; restore it later from Archived"
              >
                Archive
              </button>
            )}
            {['claude', 'codex', 'opencode'].map((cli) => (
              <button
                key={cli}
                className={`harness-${cli}`}
                disabled={!ready}
                onClick={() => command(cli)}
              >
                {cli}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="terminal-frame">
        <div className="terminal-host" ref={host} />
      </div>
    </div>
  );
}
