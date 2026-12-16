import { expect, it } from 'vitest';
import { parseBatch } from '../src/core/worktrees.js';

const a = { name: 'a.mmd', sha: 'aaa', size: 3 };
const b = { name: 'b.template.json', sha: 'bbb', size: 2 };
const ok = (s: string) => parseBatch(Buffer.from(s), [a, b], 'c0ffee');
it('reads exactly the requested blobs in order', () => {
  expect([...ok('aaa blob 3\nx\ny\nbbb blob 2\n{}\n')]).toEqual([
    ['a.mmd', 'x\ny'],
    ['b.template.json', '{}'],
  ]);
});
it('rejects missing objects, wrong sizes, extra fields and broken framing', () => {
  for (const bad of [
    'aaa missing\nbbb blob 2\n{}\n',
    'aaa blob 4\nx\ny\nbbb blob 2\n{}\n',
    'aaa blob -3\nx\ny\nbbb blob 2\n{}\n',
    'aaa blob 3 extra\nx\ny\nbbb blob 2\n{}\n',
    'aaa blob 3\nx\nyZbbb blob 2\n{}\n',
    'aaa blob 3\nx\ny\nbbb blob 2\n{}',
    'aaa blob 3\nx\ny\nbbb blob 2\n{}\ntrailing',
    'aaa blob 3\nx\ny\n',
  ])
    expect(() => ok(bad), JSON.stringify(bad)).toThrow();
});
