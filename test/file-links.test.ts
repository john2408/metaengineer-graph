import { expect, it } from 'vitest';
import { resolveFileLink, noteParts } from '../src/web/files/links.js';
import { clampSheetWidth, wideSheetWidth } from '../src/web/files/sheet.js';
import { fitVisibleView as fitView } from '../src/web/graph/view.js';
const repos = [{ name: 'site', path: '/work/site' }];
it('resolves repo absolute, product relative, Markdown relative and line references', () => {
  expect(resolveFileLink('/work/site/docs/PLAN.md:12', repos)).toEqual({
    kind: 'file',
    paths: ['repos/site/docs/PLAN.md'],
  });
  expect(resolveFileLink('repos/site/README.md', repos)).toEqual({
    kind: 'file',
    paths: ['repos/site/README.md'],
  });
  expect(
    resolveFileLink('../README.md#L3', repos, 'repos/site/docs/PLAN.md'),
  ).toEqual({ kind: 'file', paths: ['repos/site/README.md'] });
  expect(resolveFileLink('docs/PLAN.md', repos)).toEqual({
    kind: 'file',
    paths: ['docs/PLAN.md', 'repos/site/docs/PLAN.md'],
  });
  expect(
    resolveFileLink('folder/a%20b.md', repos, 'repos/site/README.md'),
  ).toEqual({ kind: 'file', paths: ['repos/site/folder/a b.md'] });
});
it('keeps external URLs separate, permits anchors and rejects unsafe schemes/hidden paths/traversal', () => {
  expect(resolveFileLink('https://example.com/a', repos)?.kind).toBe(
    'external',
  );
  expect(resolveFileLink('#heading', repos)?.kind).toBe('anchor');
  for (const path of [
    'javascript:alert(1)',
    'data:text/html,hi',
    '//evil.test/a',
    '../../../secret',
    'repos/site/.git/config',
    'node_modules/a',
  ])
    expect(resolveFileLink(path, repos)).toBeNull();
});
it('recognises paths in plain notes and backticks without eating punctuation', () => {
  expect(
    noteParts('Review `repos/site/docs/PLAN.md` and docs/check.txt:12.'),
  ).toEqual([
    { text: 'Review ' },
    { text: 'repos/site/docs/PLAN.md', link: true },
    { text: ' and ' },
    { text: 'docs/check.txt:12', link: true },
    { text: '.' },
  ]);
});
it('clamps/toggles sheet widths and width-fits the visible canvas with an 80% floor', () => {
  expect(clampSheetWidth(100, 1600)).toBe(360);
  expect(clampSheetWidth(1400, 1600)).toBe(1120);
  expect(wideSheetWidth(1600)).toBe(880);
  const graph = { width: 800, height: 400 };
  const narrow = fitView({ width: 1400 - 392 - 38, height: 600 }, graph);
  const wide = fitView({ width: 1400 - 880 - 38, height: 600 }, graph);
  expect(narrow).toEqual({ x: 85, y: 100, scale: 1 });
  expect(wide).toEqual({ x: 48, y: 140, scale: 0.8 });
  expect(fitView({ width: 800, height: 600 }, graph).scale).toBe(0.88);
});

it('keeps multiple prose paths separate and does not turn backticked commands into files', () => {
  expect(
    noteParts('Read docs/PLAN.md and src/web/App.tsx.')
      .filter((part) => part.link)
      .map((part) => part.text),
  ).toEqual(['docs/PLAN.md', 'src/web/App.tsx']);
  expect(noteParts('Run `npm test` now.').some((part) => part.link)).toBe(
    false,
  );
});

it('preserves absolute product-file bases when resolving relative Markdown links', () => {
  expect(
    resolveFileLink('../AGENTS.md', repos, '/products/demo/docs/PLAN.md'),
  ).toEqual({ kind: 'file', paths: ['/products/demo/AGENTS.md'] });
  expect(
    resolveFileLink('../README.md', repos, '/work/site/docs/PLAN.md'),
  ).toEqual({ kind: 'file', paths: ['repos/site/README.md'] });
});

it('does not turn prose like E/Triage, DE/Sie or 1/8 into file links', () => {
  const text =
    'Row 1/8 in E/Triage, DE/Sie reply, revenue/manual fix; see docs/PLAN.md, ./run, a/b/c and src/x:12.';
  expect(
    noteParts(text)
      .filter((part) => part.link)
      .map((part) => part.text),
  ).toEqual(['docs/PLAN.md', './run', 'a/b/c', 'src/x:12']);
  expect(noteParts('Open `E/Triage` now.').some((part) => part.link)).toBe(
    true,
  );
});
