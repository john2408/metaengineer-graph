import { expect, it } from 'vitest';
import { shortSessionId } from '../src/web/format.js';

it('shows the first eight UUID characters after the session prefix', () => {
  expect(shortSessionId('session-12345678-abcd-4321-9876-123456789abc')).toBe(
    '12345678',
  );
});

it('also shortens unprefixed IDs and preserves short IDs', () => {
  expect(shortSessionId('12345678-abcd-4321-9876-123456789abc')).toBe(
    '12345678',
  );
  expect(shortSessionId('short')).toBe('short');
});
