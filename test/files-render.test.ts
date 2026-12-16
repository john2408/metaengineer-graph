import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import {
  FileNavigation,
  NoteText,
  PathLink,
} from '../src/web/files/FileLinks.js';

afterEach(() => vi.unstubAllGlobals());
async function viewer() {
  vi.stubGlobal('window', { location: { href: 'http://localhost/' } });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  return import('../src/web/files/Files.js');
}
it('renders binary and size notices alongside file metadata without source contents', async () => {
  const { FileViewer } = await viewer();
  for (const kind of ['binary', 'too_large'] as const) {
    const html = renderToStaticMarkup(
      createElement(FileViewer, {
        file: {
          path: 'repos/site/image.bin',
          size: 1048577,
          modifiedAt: '2026-11-03T12:00:00Z',
          kind,
        },
        onLink: () => {},
      }),
    );
    expect(html).toContain(
      kind === 'binary' ? 'Binary file' : '1 MB preview limit',
    );
    expect(html).toContain('repos/site/image.bin');
    expect(html).toContain('dateTime="2026-11-03T12:00:00Z"');
    expect(html).not.toContain('file-source');
  }
});
it('renders escaped, line-numbered source, preserving empty lines and indentation', async () => {
  const { SourceView } = await viewer();
  const html = renderToStaticMarkup(
    createElement(SourceView, {
      source: '<script>bad()</script>\n  indented\n\nlast',
    }),
  );
  expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;');
  expect(html).not.toContain('<script>');
  expect(html.match(/class="line-number"/g)).toHaveLength(4);
  expect(html).toContain('  indented');
});
it('renders evidence and note paths as file actions and external URLs as new-tab links', () => {
  const html = renderToStaticMarkup(
    createElement(
      FileNavigation.Provider,
      {
        value: {
          repos: [{ name: 'site', path: '/work/site' }],
          open: () => {},
        },
      },
      createElement(
        'div',
        null,
        createElement(PathLink, { path: '/work/site/PLAN.md' }),
        createElement(NoteText, {
          text: 'Review docs/PLAN.md and https://example.com/check.',
        }),
        createElement(PathLink, { path: 'javascript:alert(1)' }),
      ),
    ),
  );
  expect(html.match(/class="path-link"/g)).toHaveLength(2);
  expect(html).toContain('href="https://example.com/check" target="_blank"');
  expect(html).not.toContain('href="javascript:');
});
