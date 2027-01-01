import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import type { ViteDevServer } from 'vite';
import { isMissing, safePath } from '../core/files.js';
import { productDir, readProduct } from '../core/products.js';
import { api, json } from './api.js';
import { watchProducts } from './watch.js';
import { terminals } from './terminal.js';
import { watchProductFile } from './productFiles.js';
import { detectHost } from './host.js';
import { checkAll } from '../core/autonomy.js';
import { createLauncher } from './launcher.js';
import { createLedgerMirror } from '../core/mirror.js';
import { AGENT_PREFIX, createAgentApi, isCapabilityToken } from './agentApi.js';
import {
  createHierarchyLauncher,
  type HierarchyOptions,
} from './hierarchyLauncher.js';

export interface AppOptions {
  home: string;
  port: number;
  dev?: boolean;
  /** Turn timing for the hierarchy launcher (tests use short values). */
  hierarchy?: Omit<HierarchyOptions, 'origin' | 'startupToken'>;
}
export async function createApp({
  home,
  port,
  dev = false,
  hierarchy: hierarchyOptions,
}: AppOptions) {
  const token = randomBytes(32).toString('hex');
  let origin = '';
  let vite: ViteDevServer | undefined;
  const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
  const ptys = terminals(home);
  // The single ledger writer, shared by the launcher and the rebuild route.
  const mirror = createLedgerMirror();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const agentApi = createAgentApi(home);
  const authorized = (candidate: string | undefined | null) => {
    if (!candidate) return false;
    const a = Buffer.from(candidate),
      b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const ownHost = (req: IncomingMessage) =>
    req.headers.host === new URL(origin).host;
  const server = createServer(async (request, response) => {
    try {
      if (!ownHost(request)) {
        json(response, 403, { error: 'Invalid Host' });
        return;
      }
      const url = new URL(request.url ?? '/', origin);
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      // Capability-only; checked before, and never by, the startup token.
      if (url.pathname.startsWith(AGENT_PREFIX)) {
        await agentApi.handle(request, response, url);
        return;
      }
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const bearer = request.headers.authorization?.replace(/^Bearer /, '');
        if (isCapabilityToken(bearer)) {
          json(response, 401, {
            error: 'A capability authorises only /api/agent routes',
            code: 'capability_not_accepted',
          });
          return;
        }
        if (!authorized(bearer)) {
          json(response, 401, { error: 'Startup token required' });
          return;
        }
        if (request.headers.origin && request.headers.origin !== origin) {
          json(response, 403, { error: 'Invalid Origin' });
          return;
        }
        await api(request, response, url, home, ptys, hostInfo, mirror);
        return;
      }
      if (dev && authorized(url.searchParams.get('token'))) {
        // Vite's HMR handshake also needs startup-token authentication. Its
        // client supplies its own token, so use a same-origin HttpOnly cookie.
        response.setHeader(
          'Set-Cookie',
          `mg-dev-token=${token}; HttpOnly; SameSite=Strict; Path=/`,
        );
      }
      if (vite) {
        vite.middlewares(request, response, () => {
          response.writeHead(404);
          response.end('Not found');
        });
        return;
      }
      if (!['GET', 'HEAD'].includes(request.method ?? '')) {
        response.writeHead(405);
        response.end();
        return;
      }
      const pathname = decodeURIComponent(url.pathname);
      const file = safePath(
        webRoot,
        pathname === '/' ? 'index.html' : `.${pathname}`,
      );
      if (!statSync(file).isFile()) {
        response.writeHead(404);
        response.end();
        return;
      }
      const types: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.woff2': 'font/woff2',
        '.woff': 'font/woff',
        '.ttf': 'font/ttf',
      };
      response.writeHead(200, {
        'Content-Type': types[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      response.end(request.method === 'HEAD' ? undefined : readFileSync(file));
    } catch (error) {
      if (!response.headersSent)
        json(response, isMissing(error) ? 404 : 400, {
          error: error instanceof Error ? error.message : 'Invalid request',
        });
      else response.end();
    }
  });
  server.on('upgrade', (request, socket, head) => {
    const reject = (status: number) => {
      delete request.headers['sec-websocket-protocol'];
      request.url = '/__rejected';
      socket.end(
        `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    };
    try {
      if (!ownHost(request) || request.headers.origin !== origin) {
        reject(403);
        return;
      }
      const url = new URL(request.url ?? '/', origin);
      if (dev && url.pathname === '/_hmr') {
        const cookie = request.headers.cookie
          ?.split(';')
          .map((c) => c.trim())
          .find((c) => c.startsWith('mg-dev-token='))
          ?.slice('mg-dev-token='.length);
        if (!authorized(cookie)) {
          reject(401);
          return;
        }
        return; // Vite's own upgrade listener handles authenticated HMR.
      }
      if (!authorized(url.searchParams.get('token'))) {
        reject(401);
        return;
      }
      if (url.pathname !== '/ws') {
        reject(403);
        return;
      }
      const id = url.searchParams.get('product');
      if (id) readProduct(productDir(home, id));
      wss.handleUpgrade(request, socket, head, (ws) => {
        let session: ReturnType<typeof ptys.attach> | undefined;
        let stopFileWatch: (() => void) | undefined;
        let watchVersion = 0;
        ws.on('error', () => ws.close());
        ws.on('close', () => {
          watchVersion++;
          stopFileWatch?.();
          ptys.detach(ws);
          subscriptions.delete(ws);
        });
        ws.on('message', async (raw) => {
          try {
            const data = JSON.parse(raw.toString()) as {
              type: string;
              path?: string | null;
              data?: string;
              session?: string;
              harness?: string;
              cols?: number;
              rows?: number;
            };
            if (!id) throw new Error('Open a product to use the terminal');
            if (data.type === 'watch-file') {
              const version = ++watchVersion;
              stopFileWatch?.();
              stopFileWatch = undefined;
              if (data.path !== null && typeof data.path !== 'string')
                throw new Error('Invalid file path');
              if (data.path !== null) {
                const path = data.path;
                const stop = await watchProductFile(
                  productDir(home, id),
                  path,
                  () => {
                    if (ws.readyState === ws.OPEN)
                      ws.send(
                        JSON.stringify({
                          type: 'file-changed',
                          product: id,
                          path,
                        }),
                      );
                  },
                );
                if (version !== watchVersion || ws.readyState !== ws.OPEN) {
                  stop();
                  return;
                }
                stopFileWatch = stop;
              }
              if (ws.readyState === ws.OPEN)
                ws.send(
                  JSON.stringify({ type: 'file-watching', path: data.path }),
                );
            } else if (
              data.type === 'terminal' &&
              typeof data.session === 'string'
            )
              session = ptys.attach(id, data.session, ws);
            else if (
              data.type === 'quick' &&
              session &&
              typeof data.harness === 'string'
            )
              ptys.quick(id, session.meta.id, data.harness);
            else if (
              data.type === 'input' &&
              session &&
              typeof data.data === 'string'
            )
              ptys.input(session, data.data);
            else if (
              data.type === 'resize' &&
              session &&
              Number.isInteger(data.cols) &&
              Number.isInteger(data.rows) &&
              data.cols! > 0 &&
              data.rows! > 0 &&
              data.cols! <= 500 &&
              data.rows! <= 300
            )
              session.process?.resize(data.cols!, data.rows!);
            else throw new Error('Invalid terminal message');
          } catch (error) {
            if (ws.readyState === ws.OPEN)
              ws.send(
                JSON.stringify({
                  type: 'error',
                  message:
                    error instanceof Error ? error.message : 'Invalid message',
                }),
              );
          }
        });
        ws.send(JSON.stringify({ type: 'connected' }));
        // Store only the subscription id on the socket, not in terminal data.
        subscriptions.set(ws, id);
      });
    } catch {
      reject(403);
    }
  });
  const subscriptions = new Map<import('ws').WebSocket, string | null>();
  const stopWatching = watchProducts(home, (id) => {
    for (const [ws, product] of subscriptions) {
      if (ws.readyState !== ws.OPEN) {
        subscriptions.delete(ws);
        continue;
      }
      if (!id || !product || id === product)
        ws.send(JSON.stringify({ type: 'changed', product: id }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Server did not bind');
  const hostInfo = detectHost({
    env: process.env,
    platform: process.platform,
    hostname,
    bindHost: address.address,
    readFile: (path) => readFileSync(path, 'utf8'),
    exec: (file, args) =>
      execFileSync(file, args, {
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
  });
  origin = `http://127.0.0.1:${address.port}`;
  try {
    if (dev) {
      const { createServer: createVite } = await import('vite');
      vite = await createVite({
        server: {
          middlewareMode: true,
          hmr: { server, path: '/_hmr' },
          host: '127.0.0.1',
        },
      });
    }
  } catch (error) {
    stopWatching();
    server.close();
    throw error;
  }
  const launcher = createLauncher(home, {
    startupToken: token,
    mirror,
    prepareSwarmNotification: (product, graph) =>
      ptys.prepareSwarmNotification(product, graph),
  });
  launcher.start();
  const hierarchy = createHierarchyLauncher(home, {
    ...hierarchyOptions,
    origin,
    startupToken: token,
  });
  hierarchy.start();
  const autonomyCheck = setInterval(() => checkAll(home), 30_000);
  autonomyCheck.unref();
  return {
    origin,
    token,
    hierarchy,
    async close() {
      // Refuse agent requests first; handles close once the server is down.
      agentApi.stop();
      // No tick may mirror after the record is cleared: wait, then close.
      await launcher.stop();
      mirror.close();
      await hierarchy.stop();
      hierarchy.close();
      clearInterval(autonomyCheck);
      stopWatching();
      ptys.close();
      for (const ws of wss.clients) ws.terminate();
      subscriptions.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await vite?.close();
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
      } finally {
        agentApi.close();
      }
    },
  };
}
