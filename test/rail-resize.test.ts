// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  RAIL_DEFAULT,
  RAIL_MAX,
  RAIL_MIN,
  WorkspaceRail,
  clampRail,
} from '../src/web/rail/WorkspaceRail.js';

let root: Root, container: HTMLDivElement;
const resize = vi.fn();
function render(props: { collapsed?: boolean; width?: number } = {}) {
  return act(async () =>
    root.render(
      createElement(WorkspaceRail, {
        graphs: [],
        sessions: [],
        graphId: null,
        sessionId: null,
        collapsed: props.collapsed ?? false,
        onToggle() {},
        onGraph() {},
        onSession() {},
        onNewSession() {},
        width: props.width ?? 240,
        onResize: resize,
      }),
    ),
  );
}
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await render();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
const handle = () => container.querySelector<HTMLElement>('[role=separator]')!;
it('clamps widths to the allowed range', () => {
  expect(clampRail(10)).toBe(RAIL_MIN);
  expect(clampRail(9999)).toBe(RAIL_MAX);
  expect(clampRail(250.6)).toBe(251);
});
it('applies the width and resizes with arrow keys and double-click', async () => {
  expect(
    container.querySelector<HTMLElement>('.workspace-rail')!.style.width,
  ).toBe('240px');
  await act(async () => {
    handle().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
  });
  expect(resize).toHaveBeenLastCalledWith(250);
  await act(async () => {
    handle().dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        shiftKey: true,
        bubbles: true,
      }),
    );
  });
  expect(resize).toHaveBeenLastCalledWith(200);
  await act(async () => {
    handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
  expect(resize).toHaveBeenLastCalledWith(RAIL_DEFAULT);
});
it('follows a pointer drag until release, then stops', async () => {
  Object.defineProperty(
    container.querySelector('.workspace-rail')!,
    'offsetWidth',
    { value: 240 },
  );
  await act(async () => {
    handle().dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, clientX: 240, button: 0 }),
    );
  });
  expect(document.body.classList.contains('resizing-rail')).toBe(true);
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 300 }));
  expect(resize).toHaveBeenLastCalledWith(300);
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 2000 }));
  expect(resize).toHaveBeenLastCalledWith(RAIL_MAX);
  window.dispatchEvent(new MouseEvent('pointerup'));
  expect(document.body.classList.contains('resizing-rail')).toBe(false);
  resize.mockClear();
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 260 }));
  expect(resize).not.toHaveBeenCalled();
});
it('hides the handle and fixed width while collapsed', async () => {
  await render({ collapsed: true });
  expect(container.querySelector('[role=separator]')).toBeNull();
  expect(
    container.querySelector<HTMLElement>('.workspace-rail')!.style.width,
  ).toBe('');
});
