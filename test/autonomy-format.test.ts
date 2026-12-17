import { expect, it } from 'vitest';
import { compactNumber, tokenUsage } from '../src/web/format.js';
it('formats limits and measured usage compactly', () => {
  expect(compactNumber(2000000)).toBe('2M');
  expect(compactNumber(2000000, true)).toBe('2.0M');
  expect(compactNumber(412000)).toBe('412k');
  expect(compactNumber(120)).toBe('120');
});

it('formats unknown tokens as unknown or a lower bound, never zero', () => {
  expect(tokenUsage(0, 2000000, 1)).toBe('tokens unknown (1 run)');
  expect(tokenUsage(0, 2000000, 3)).toBe('tokens unknown (3 runs)');
  expect(tokenUsage(412000, 2000000, 1)).toBe('≥ 412k tokens · +1 run unknown');
  expect(tokenUsage(412000, 2000000, 2)).toBe(
    '≥ 412k tokens · +2 runs unknown',
  );
  expect(tokenUsage(412000, 2000000, 0)).toBe('412k of 2M tokens');
  expect(tokenUsage(0, 2000000, 0)).toBe('');
});

it('never rounds a token lower bound above measured usage', () => {
  expect(tokenUsage(1499, 2000000, 1)).toBe('≥ 1.4k tokens · +1 run unknown');
  expect(tokenUsage(999999, 2000000, 1)).toBe(
    '≥ 999.9k tokens · +1 run unknown',
  );
  expect(tokenUsage(1999999, 2000000, 1)).toBe(
    '≥ 1.9M tokens · +1 run unknown',
  );
});
