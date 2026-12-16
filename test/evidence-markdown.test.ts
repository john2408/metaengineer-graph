// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EvidenceList } from '../src/web/inspector/EvidenceList.js';
import { FileNavigation } from '../src/web/files/FileLinks.js';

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

function render(summary: string, open = vi.fn()) {
  act(() =>
    root.render(
      createElement(
        FileNavigation.Provider,
        { value: { repos: [], open } },
        createElement(EvidenceList, {
          items: [{ ts: '2026-11-09T19:00:00Z', summary, ok: true }],
        }),
      ),
    ),
  );
  return open;
}

it('renders a multi-line summary as a decision card with a table and bullets', () => {
  const open = render(
    [
      '**Spoke & Chain** · spring service offer inside 60 days',
      '',
      '| Fact | Value |',
      '| --- | --- |',
      '| Owner | John |',
      '| Priority | High |',
      '',
      '- Recommend: approve',
      '- Draft: [reply](docs/reply.md)',
      '<img src=x onerror=alert(1)>',
    ].join('\n'),
  );
  expect(host.querySelector('.note-markdown strong')?.textContent).toBe(
    'Spoke & Chain',
  );
  expect(host.querySelectorAll('.note-markdown td')).toHaveLength(4);
  expect(host.querySelectorAll('.note-markdown li')).toHaveLength(2);
  expect(host.querySelector('img')).toBeNull();
  act(() => host.querySelector<HTMLAnchorElement>('.note-markdown a')!.click());
  expect(open).toHaveBeenCalledWith(['docs/reply.md']);
});

it('keeps a one-line summary as prose with path links', () => {
  render('Read docs/PLAN.md for **context**');
  expect(host.querySelector('.note-markdown')).toBeNull();
  expect(host.querySelector('.path-link')?.textContent).toBe('docs/PLAN.md');
  expect(host.textContent).toContain('**context**');
});

it('keeps path links and evidence-row layout inside a Markdown summary', () => {
  const open = render(
    [
      'Read docs/PLAN.md and `src/web/App.tsx`, not `npm test`.',
      '',
      '- one',
      '- two',
    ].join('\n'),
  );
  const links = [...host.querySelectorAll('.note-markdown a')];
  expect(links.map((a) => a.getAttribute('href'))).toEqual([
    'docs/PLAN.md',
    'src/web/App.tsx',
  ]);
  expect(host.querySelector('.note-markdown a code')?.textContent).toBe(
    'src/web/App.tsx',
  );
  act(() => (links[1] as HTMLAnchorElement).click());
  expect(open).toHaveBeenCalledWith(['src/web/App.tsx']);
  expect(host.querySelectorAll('.evidence-list > li')).toHaveLength(1);
});

it('never turns a script URL into a link', () => {
  render(['Run `javascript:alert(document.domain)//x`', '', '- ok'].join('\n'));
  expect(host.querySelector('.note-markdown a')).toBeNull();
  expect(host.innerHTML).not.toContain('href="javascript');
});
