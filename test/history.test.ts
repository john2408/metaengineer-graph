// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { History } from '../src/web/inspector/History.js';

it('credits supervisor and launcher events to App and shows their stop reason', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(History, {
          sessions: [],
          events: [
            {
              ts: '2026-12-16T00:00:00Z',
              type: 'stop',
              by: 'supervisor',
              reason: 'Unexpected change: autonomy',
            },
            {
              ts: '2026-12-16T00:00:01Z',
              type: 'budget',
              by: 'launcher',
              session: 'worker',
            },
          ],
        }),
      ),
    );
    expect(container.querySelectorAll('li')).toHaveLength(2);
    for (const author of container.querySelectorAll('small')) {
      expect(author.textContent).toContain('App');
      expect(author.textContent).not.toContain('Agent');
    }
    expect(container.textContent).toContain('Unexpected change: autonomy');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
