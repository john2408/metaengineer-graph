// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// These panes require browser layout, covered by their own tests.
vi.mock('../src/web/Terminal.js', () => ({ Terminal: () => null }));
vi.mock('../src/web/Canvas.js', () => ({ Canvas: () => null }));

const product = {
  id: 'bike-shop',
  name: 'Bike shop demo',
  pattern: 'monorepo',
  repos: [],
  createdAt: '',
};
let container: HTMLDivElement;
let root: Root;
let installed: boolean;
let failInstall: boolean;

beforeEach(() => {
  installed = false;
  failInstall = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'WebSocket',
    class {
      close() {}
    },
  );
  sessionStorage.clear();
  localStorage.clear();
  sessionStorage.setItem('mg-token', 'test-token');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    let data: unknown;
    let status = 200;
    if (url === '/api/examples/bike-shop' && init.method === 'POST') {
      if (failInstall) {
        status = 400;
        data = { error: 'Repo directory already exists' };
      } else {
        installed = true;
        status = 201;
        data = product;
      }
    } else if (url === '/api/products') data = installed ? [product] : [];
    else if (url === '/api/products/bike-shop')
      data = { product, graphs: [], current: null };
    else if (url === '/api/products/bike-shop/sessions') data = [];
    else throw new Error(`Unexpected request: ${url}`);
    return new Response(JSON.stringify(data), { status });
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render() {
  const { App } = await import('../src/web/App.js');
  await act(async () => root.render(createElement(App)));
}
function demoButton() {
  const button = [...container.querySelectorAll('button')].find(
    (b) => b.textContent === 'Open the bike-shop example',
  );
  expect(button).toBeDefined();
  return button!;
}
it('offers the demo on an empty home and opens the installed product in one click', async () => {
  await render();
  await act(async () => demoButton().click());
  expect(container.querySelector('.product-name')?.textContent).toContain(
    'Bike shop demo',
  );
  expect(sessionStorage.getItem('mg-product')).toBe('bike-shop');
});
it('shows installation errors and keeps the demo action available to retry', async () => {
  failInstall = true;
  await render();
  await act(async () => demoButton().click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'Repo directory already exists',
  );
  expect(demoButton().disabled).toBe(false);
  expect(sessionStorage.getItem('mg-product')).toBeNull();
});
