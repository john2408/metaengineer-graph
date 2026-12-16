// @vitest-environment jsdom
import type { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { expect, it, vi } from 'vitest';
import terminalCss from '../src/web/style.css?raw';

it('fits real xterm rows inside the unpadded host at initial and resized dimensions', () => {
  const style = document.createElement('style');
  // Resolve the spacing token as a browser would; jsdom does not lay out flex
  // boxes, so supply the host dimensions after the bars/frame consume space.
  style.textContent = terminalCss.replaceAll('var(--space-4)', '16px');
  const frame = document.createElement('div');
  frame.className = 'terminal-frame';
  const host = document.createElement('div');
  host.className = 'terminal-host';
  const element = document.createElement('div');
  element.style.padding = '0px';
  host.append(element);
  frame.append(host);
  document.head.append(style);
  document.body.append(frame);
  const resize = vi.fn();
  const terminal = {
    element,
    cols: 80,
    rows: 24,
    options: { scrollback: 5000 },
    resize,
    _core: {
      _renderService: {
        dimensions: { css: { cell: { width: 8, height: 17 } } },
        clear() {},
      },
      viewport: { scrollBarWidth: 15 },
    },
  };
  const addon = new FitAddon();
  addon.activate(terminal as unknown as Terminal);
  try {
    for (const [width, height] of [
      [484, 300],
      // Gate bar appears, expands, collapses, then disappears.
      [484, 240],
      [484, 140],
      [484, 240],
      [484, 300],
      [324, 120],
      [784, 470],
    ]) {
      host.style.width = `${width}px`;
      host.style.height = `${height}px`;
      addon.fit();
      const computed = getComputedStyle(host);
      const verticalPadding =
        (parseFloat(computed.paddingTop) || 0) +
        (parseFloat(computed.paddingBottom) || 0);
      const horizontalPadding =
        (parseFloat(computed.paddingLeft) || 0) +
        (parseFloat(computed.paddingRight) || 0);
      const rows = Math.floor((height - verticalPadding) / 17);
      const cols = Math.floor((width - horizontalPadding - 15) / 8);
      expect(resize).toHaveBeenLastCalledWith(cols, rows);
      expect(rows * 17).toBeLessThanOrEqual(height - verticalPadding);
      expect(height - verticalPadding - rows * 17).toBeLessThan(17);
    }
  } finally {
    frame.remove();
    style.remove();
    addon.dispose();
  }
});
