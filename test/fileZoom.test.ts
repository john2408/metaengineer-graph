// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { clampZoom } from '../src/web/files/Files.js';

describe('clampZoom', () => {
  it('keeps text size between 80% and 200% in 10% steps', () => {
    expect(clampZoom(1.1)).toBe(1.1);
    expect(clampZoom(0.7 + 0.1 + 0.1)).toBe(0.9);
    expect(clampZoom(0.5)).toBe(0.8);
    expect(clampZoom(3)).toBe(2);
    expect(clampZoom(Number.NaN)).toBe(1);
  });
});
