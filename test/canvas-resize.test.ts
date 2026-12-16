// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { Graph } from '../src/core/types.js';
import { Canvas } from '../src/web/Canvas.js';

afterEach(() => vi.unstubAllGlobals());

it.each([
  { scale: 1, selected: null },
  { scale: 1.6, selected: null },
  { scale: 0.42, selected: null },
  { scale: 1.6, selected: 'a' },
])(
  'preserves zoom $scale and vertical pan on resize with selection $selected',
  async ({ scale, selected }) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    let resize: (width: number, height: number) => void = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(
          callback: (
            entries: { contentRect: { width: number; height: number } }[],
          ) => void,
        ) {
          resize = (width, height) =>
            callback([{ contentRect: { width, height } }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    localStorage.clear();
    localStorage.setItem('mg-zoom:resize', String(scale));
    const container = document.createElement('div');
    const root = createRoot(container);
    const graph: Graph = {
      id: 'resize',
      title: 'Resize',
      description: '',
      kind: 'work',
      mermaid: 'flowchart TB\na[Work]',
      labels: { a: 'Work' },
      events: [],
      phases: [],
      updatedAt: '',
      nodes: { a: { owner: 'human', status: 'pending', updatedAt: '' } },
    };
    try {
      await act(async () =>
        root.render(
          createElement(Canvas, {
            graph,
            selected,
            onSelect: () => {},
            onTerminal: () => {},
            theme: 'dark',
            storageKey: 'resize',
          }),
        ),
      );
      await act(async () => resize(970, 600));
      const host = container.querySelector<HTMLElement>('.graph-host')!;
      const viewport = container.querySelector('.canvas-viewport')!;
      const graphWidth = Number(
        container.querySelector('svg.graph-svg')!.getAttribute('width'),
      );
      await act(async () =>
        viewport.dispatchEvent(
          new WheelEvent('wheel', { deltaY: 80, cancelable: true }),
        ),
      );
      const y = host.style.transform.match(/, ([^)]+)\) scale/)![1];
      for (const width of [160, 482, 970]) {
        await act(async () => resize(width, 600));
        const x =
          graphWidth * scale > width ? 48 : (width - graphWidth * scale) / 2;
        expect(host.style.transform).toBe(
          `translate(${x}px, ${y}) scale(${scale})`,
        );
        expect(localStorage.getItem('mg-zoom:resize')).toBe(String(scale));
      }
    } finally {
      await act(async () => root.unmount());
      localStorage.clear();
    }
  },
);
