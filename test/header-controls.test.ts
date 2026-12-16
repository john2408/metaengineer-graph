// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { HostStatus, ThemeSwitch } from '../src/web/HeaderControls.js';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('cycles and persists system → light → dark → system, including accessible actions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  const { useTheme } = await import('../src/web/theme.js');
  function Control() {
    const { mode, changeMode } = useTheme();
    return createElement(ThemeSwitch, { mode, onChange: changeMode });
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(Control)));
    for (const [action, stored, resolved] of [
      ['Switch to light theme', 'light', 'light'],
      ['Switch to dark theme', 'dark', 'dark'],
      ['Switch to system theme', 'system', 'dark'],
    ]) {
      const button = container.querySelector('button')!;
      expect(button.getAttribute('aria-label')).toBe(action);
      expect(button.title).toContain(action);
      expect(button.querySelector('svg')?.getAttribute('width')).toBe('18');
      await act(async () => button.click());
      expect(localStorage.getItem('mg-theme')).toBe(stored);
      expect(document.documentElement.dataset.theme).toBe(resolved);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it('shows the host identity and reason without conflating it with connectivity', () => {
  const host = {
    kind: 'remote' as const,
    hostname: 'build-01',
    reason: 'SSH_CONNECTION is set',
  };
  const remote = renderToStaticMarkup(
    createElement(HostStatus, { connected: true, host }),
  );
  expect(remote).toContain('Remote · build-01');
  expect(remote).toContain('title="SSH_CONNECTION is set"');
  expect(remote).toContain('data-connected="true"');
  expect(remote).toContain('<svg');
  const local = renderToStaticMarkup(
    createElement(HostStatus, {
      connected: true,
      host: { ...host, kind: 'local' },
    }),
  );
  expect(local).toContain('Local');
  expect(local).not.toContain('Remote');
  const disconnected = renderToStaticMarkup(
    createElement(HostStatus, { connected: false, host }),
  );
  expect(disconnected).toContain('Reconnecting…');
  expect(disconnected).toContain('data-connected="false"');
  expect(disconnected).not.toContain('Remote ·');
  const unknown = renderToStaticMarkup(
    createElement(HostStatus, { connected: true, host: null }),
  );
  expect(unknown).toContain('Connected');
  expect(unknown).not.toContain('Local');
});
