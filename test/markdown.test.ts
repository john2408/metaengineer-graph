// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { renderMarkdown } from '../src/web/files/markdown.js';

it('preserves GFM and relative links while stripping unsafe HTML and URLs', () => {
  const source = [
    '# Plan',
    '- [x] Tested',
    '| Check | Result |\n| --- | --- |\n| Tests | Pass |',
    '```js\nconst x = 1;\n```',
    '<script>window.pwned = true</script>',
    '<p onclick="window.pwned=true" onmouseover="window.pwned=true" style="color:red">Safe</p>',
    '<img src="https://evil.test/track" onerror="window.pwned=true">',
    '[bad](javascript:alert(1))',
    '[plan](docs/PLAN.md)',
    '<iframe src="https://evil.test"></iframe>',
    '<style>@import "https://evil.test/track";</style>',
  ].join('\n\n');

  const html = renderMarkdown(source);

  expect(html).toContain('<h1>Plan</h1>');
  expect(html).toContain('<table>');
  expect(html).toContain('<td>Pass</td>');
  expect(html).toContain('type="checkbox"');
  expect(html).toContain('checked');
  expect(html).toContain('<pre><code');
  expect(html).toContain('const x = 1;');
  expect(html).toContain('<a>bad</a>');
  expect(html).toContain('href="docs/PLAN.md"');
  expect(html).not.toMatch(
    /<script|\son\w+=|<img|<iframe|<style|style=|javascript:|src=/i,
  );
});
