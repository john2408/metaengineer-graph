import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createProduct,
  listProducts,
  productDir,
  readProduct,
} from '../core/products.js';
import {
  createGraph,
  currentGraph,
  decideGate,
  listGraphs,
  readGraph,
  useGraph,
} from '../core/graphs.js';
import type {
  AutonomyBudget,
  Decision,
  GraphInput,
  HostInfo,
  ProductInput,
} from '../core/types.js';
import type { SessionRegistry } from './terminal.js';
import type { SessionInput } from '../core/types.js';
import { listDirectories } from './directories.js';
import { harnessStatus } from './harnessStatus.js';
import { installExample } from '../core/examples.js';
import {
  listTemplates,
  loadTemplates,
  refreshTemplates,
  saveTemplate,
} from '../core/templates.js';
import {
  FileAccessError,
  listProductFiles,
  readProductFile,
} from './productFiles.js';
import { readAutonomy, turnOn, turnOff } from '../core/autonomy.js';

import { requestStop, stopAll, type WorkRow } from '../core/work.js';
import { workList, type AgentView, type LedgerFields } from '../core/views.js';
import type { LedgerMirror } from '../core/mirror.js';
import { addLessonWith, searchLessonsWith } from '../core/lessons.js';

// An explicit allowlist: new registry internals must never leak to the browser.
function safeWork(row: WorkRow & Partial<LedgerFields>) {
  const {
    id,
    node,
    item,
    round,
    kind,
    harness,
    sandboxed,
    result,
    reason,
    createdAt,
    startedAt,
    finishedAt,
    stuckAt,
    minutes,
    tokens,
    stopRequested,
    role,
    parentId,
    claimedDoneAt,
    verifiedDoneAt,
  } = row;
  return {
    id,
    node,
    item,
    round,
    kind,
    harness,
    sandboxed,
    result,
    reason,
    createdAt,
    startedAt,
    finishedAt,
    stuckAt,
    minutes,
    tokens,
    stopRequested,
    role,
    parentId,
    claimedDoneAt,
    verifiedDoneAt,
  };
}
export interface WorkView {
  autonomy: ReturnType<typeof readAutonomy>;
  /** Worker rows; the ledger fields are absent on older servers. */
  work: (Omit<ReturnType<typeof safeWork>, keyof LedgerFields> &
    Partial<LedgerFields>)[];
  /** Agents that exist only in the ledger (not workers). */
  agents?: AgentView[];
  /** `files` when the ledger was missing or empty for this graph. */
  source?: 'ledger' | 'files';
  note?: string;
}
// Opens the ledger read-only (work files for worker fields); never writes it.
function workView(dir: string, graph: string): WorkView {
  const { source, note, work, agents } = workList(dir, graph);
  return {
    autonomy: readAutonomy(dir, graph),
    work: work.map(safeWork),
    agents,
    source,
    ...(note ? { note } : {}),
  };
}

export function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}
async function body(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw new Error('Content-Type must be application/json');
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 1024 * 1024) throw new Error('Request body exceeds 1 MiB');
    chunks.push(Buffer.from(chunk));
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a JSON object');
  return value as Record<string, unknown>;
}
export async function api(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  home: string,
  sessions: SessionRegistry,
  hostInfo: HostInfo,
  mirror?: LedgerMirror,
) {
  const parts = url.pathname.split('/').slice(2).map(decodeURIComponent);
  const method = request.method;
  if (parts[0] === 'examples' && parts.length === 2) {
    if (method !== 'POST') {
      json(response, 405, { error: 'Method not allowed' });
      return;
    }
    const input = await body(request);
    json(
      response,
      201,
      // The browser picks only the id; the repo stays under the app home.
      installExample(home, parts[1], { id: input.id as string | undefined }),
    );
    return;
  }
  if (url.pathname === '/api/info') {
    if (method !== 'GET') json(response, 405, { error: 'Method not allowed' });
    else json(response, 200, hostInfo);
    return;
  }
  if (url.pathname === '/api/harnesses') {
    if (method !== 'GET') json(response, 405, { error: 'Method not allowed' });
    else json(response, 200, await harnessStatus());
    return;
  }
  if (url.pathname === '/api/fs/dirs') {
    if (method !== 'GET') {
      json(response, 405, { error: 'Method not allowed' });
      return;
    }
    try {
      json(
        response,
        200,
        await listDirectories(
          url.searchParams.get('path') ?? undefined,
          url.searchParams.get('hidden') === '1',
        ),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const status =
        code === 'ENOENT'
          ? 404
          : code === 'EACCES' || code === 'EPERM'
            ? 403
            : 400;
      const message =
        status === 404
          ? 'Folder not found'
          : status === 403
            ? 'Cannot read folder: permission denied'
            : code === 'ENOTDIR'
              ? 'Path must point to a directory'
              : error instanceof Error
                ? error.message
                : 'Invalid path';
      json(response, status, { error: message });
    }
    return;
  }
  if (parts[0] !== 'products') {
    json(response, 404, { error: 'Unknown API route' });
    return;
  }
  if (parts.length === 1) {
    if (method === 'GET') json(response, 200, listProducts(home));
    else if (method === 'POST')
      json(
        response,
        201,
        createProduct(home, (await body(request)) as unknown as ProductInput),
      );
    else json(response, 405, { error: 'Method not allowed' });
    return;
  }
  const dir = productDir(home, parts[1]);
  const product = readProduct(dir);
  if (parts[2] === 'templates' && parts.length === 3) {
    if (method !== 'GET') {
      json(response, 405, { error: 'Method not allowed' });
      return;
    }
    // Give a background fetch up to 1.5 s so newly merged templates show up;
    // it keeps running (and the next listing sees it) if it is slower.
    await refreshTemplates(dir, undefined, 1500);
    json(response, 200, listTemplates(dir));
    return;
  }
  if (
    parts[2] === 'files' &&
    (parts.length === 3 || (parts.length === 4 && parts[3] === 'content'))
  ) {
    if (method !== 'GET') {
      json(response, 405, { error: 'Method not allowed' });
      return;
    }
    try {
      const path = url.searchParams.get('path') ?? '';
      json(
        response,
        200,
        parts.length === 3
          ? await listProductFiles(dir, path)
          : await readProductFile(dir, path),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const status =
        error instanceof FileAccessError
          ? error.status
          : code === 'ENOENT'
            ? 404
            : ['EACCES', 'EPERM', 'ELOOP'].includes(code ?? '')
              ? 403
              : 400;
      json(response, status, {
        error:
          status === 404
            ? 'File not found'
            : error instanceof Error
              ? error.message
              : 'Cannot read file',
      });
    }
    return;
  }
  if (parts.length === 2 && method === 'GET') {
    const graphs = listGraphs(dir);
    const active = graphs.filter((g) => !g.archivedAt);
    let current: string | null = null;
    if (graphs.length) current = currentGraph(dir);
    // An archived graph is never current in the workspace.
    if (!active.some((g) => g.id === current)) current = active[0]?.id ?? null;
    json(response, 200, { product, graphs, current });
    return;
  }
  if (parts[2] === 'ledger' && parts[3] === 'rebuild' && parts.length === 4) {
    if (method !== 'POST') json(response, 405, { error: 'Method not allowed' });
    else if (!mirror)
      json(response, 503, { error: 'No ledger writer in this server' });
    else {
      if (Object.keys(await body(request)).length)
        throw new Error('Expected an empty JSON object');
      // The launcher's mirror is the server's only ledger writer.
      json(response, 200, mirror.rebuild(dir));
    }
    return;
  }
  if (
    parts[2] === 'lessons' &&
    (parts.length === 3 || (parts.length === 4 && parts[3] === 'search'))
  ) {
    if (method !== 'POST') json(response, 405, { error: 'Method not allowed' });
    else if (!mirror)
      json(response, 503, { error: 'No ledger writer in this server' });
    else {
      const input = await body(request);
      // The launcher's mirror is the server's only ledger writer.
      json(
        response,
        200,
        parts.length === 3
          ? addLessonWith(mirror, dir, input)
          : searchLessonsWith(mirror, dir, input),
      );
    }
    return;
  }
  if (parts[2] === 'current' && parts.length === 3 && method === 'POST') {
    const input = await body(request);
    useGraph(dir, input.id as string);
    json(response, 200, { current: input.id });
    return;
  }
  if (parts[2] === 'sessions') {
    if (parts.length === 5 && parts[4] === 'remove-worktree') {
      if (method !== 'POST')
        json(response, 405, { error: 'Method not allowed' });
      else {
        const input = await body(request);
        if (input.force !== undefined && typeof input.force !== 'boolean')
          throw new Error('Force must be boolean');
        json(
          response,
          200,
          sessions.removeWorktree(parts[1], parts[3], input.force === true),
        );
      }
      return;
    }
    if (parts.length === 3 && method === 'GET') {
      json(response, 200, sessions.list(parts[1]));
      return;
    }
    if (parts.length === 3 && method === 'POST') {
      const input = (await body(request)) as SessionInput;
      // Read repo templates off the event loop before the session uses one.
      if (input?.templateId !== undefined) await loadTemplates(dir);
      json(response, 201, sessions.create(parts[1], input));
      return;
    }
    if (parts.length === 4 && method === 'GET') {
      json(response, 200, sessions.inspect(parts[1], parts[3]));
      return;
    }
    if (parts.length === 5 && parts[4] === 'prompt') {
      if (method !== 'POST')
        json(response, 405, { error: 'Method not allowed' });
      else json(response, 200, await sessions.sendPrompt(parts[1], parts[3]));
      return;
    }
    if (
      parts.length === 5 &&
      method === 'POST' &&
      ['archive', 'restore', 'delete'].includes(parts[4])
    ) {
      if (parts[4] === 'delete') {
        const input = await body(request);
        if (input.force !== undefined && typeof input.force !== 'boolean')
          throw new Error('Force must be boolean');
        json(
          response,
          200,
          sessions.deleteSession(parts[1], parts[3], input.force === true),
        );
      } else
        json(
          response,
          200,
          parts[4] === 'archive'
            ? sessions.archive(parts[1], parts[3])
            : sessions.restore(parts[1], parts[3]),
        );
      return;
    }
    if (
      parts.length === 5 &&
      method === 'POST' &&
      ['reopen', 'close'].includes(parts[4])
    ) {
      json(
        response,
        parts[4] === 'reopen' ? 201 : 200,
        parts[4] === 'reopen'
          ? sessions.reopen(parts[1], parts[3])
          : sessions.closeSession(parts[1], parts[3]),
      );
      return;
    }
  }
  if (parts[2] === 'graphs') {
    if (
      parts.length === 5 &&
      method === 'POST' &&
      ['archive', 'restore', 'delete'].includes(parts[4])
    ) {
      if (parts[4] === 'delete') {
        const input = await body(request);
        if (input.force !== undefined && typeof input.force !== 'boolean')
          throw new Error('Force must be boolean');
        json(
          response,
          200,
          sessions.deleteGraph(parts[1], parts[3], input.force === true),
        );
      } else
        json(
          response,
          200,
          parts[4] === 'archive'
            ? sessions.archiveGraph(parts[1], parts[3])
            : sessions.restoreGraph(parts[1], parts[3]),
        );
      return;
    }
    if (parts.length === 5 && parts[4] === 'template') {
      if (method !== 'POST')
        json(response, 405, { error: 'Method not allowed' });
      else {
        const input = await body(request);
        json(
          response,
          201,
          saveTemplate(dir, parts[3], {
            id: input.id as string | undefined,
            to: input.to as string | undefined,
          }),
        );
      }
      return;
    }
    if (parts.length === 3) {
      if (method === 'GET') {
        json(response, 200, listGraphs(dir));
        return;
      }
      if (method === 'POST') {
        const input = await body(request);
        json(
          response,
          201,
          createGraph(dir, input.id as string, input as unknown as GraphInput),
        );
        return;
      }
    }
    if (parts.length === 4 && method === 'GET') {
      json(response, 200, readGraph(dir, parts[3]));
      return;
    }
    if (parts.length === 5 && parts[4] === 'work') {
      if (method !== 'GET')
        json(response, 405, { error: 'Method not allowed' });
      else json(response, 200, workView(dir, parts[3]));
      return;
    }
    const stopWorker =
      parts.length === 7 && parts[4] === 'work' && parts[6] === 'stop';
    const stopAutonomy =
      parts.length === 6 && parts[4] === 'autonomy' && parts[5] === 'stop';
    if (stopWorker || stopAutonomy) {
      if (method !== 'POST')
        json(response, 405, { error: 'Method not allowed' });
      else {
        if (Object.keys(await body(request)).length)
          throw new Error('Expected an empty JSON object');
        if (stopWorker)
          json(response, 200, safeWork(requestStop(dir, parts[3], parts[5])));
        else {
          turnOff(dir, parts[3], 'Stopped in the app', 'ui');
          stopAll(dir, parts[3]);
          json(response, 200, workView(dir, parts[3]));
        }
      }
      return;
    }
    if (parts.length === 5 && parts[4] === 'autonomy') {
      if (method !== 'POST')
        json(response, 405, { error: 'Method not allowed' });
      else {
        const input = await body(request);
        const allowed = input.on === true ? ['on', 'budget'] : ['on', 'reason'];
        if (
          typeof input.on !== 'boolean' ||
          Object.keys(input).some((key) => !allowed.includes(key))
        )
          throw new Error(
            'Expected on: true with optional budget, or on: false with optional reason',
          );
        if (input.reason !== undefined && typeof input.reason !== 'string')
          throw new Error('Reason must be text');
        json(
          response,
          200,
          input.on
            ? turnOn(
                dir,
                parts[3],
                input.budget as Partial<AutonomyBudget> | undefined,
              )
            : turnOff(
                dir,
                parts[3],
                (input.reason as string | undefined) ?? 'Stopped in the app',
                'ui',
              ),
        );
      }
      return;
    }
    if (
      parts.length === 7 &&
      parts[4] === 'nodes' &&
      parts[6] === 'decision' &&
      method === 'POST'
    ) {
      const input = await body(request);
      const node = decideGate(
        dir,
        parts[3],
        parts[5],
        input.decision as Decision['decision'],
        input.comment as string | undefined,
      );
      // Only agents in the foreground are told; shells and other tools never are.
      const notified = sessions.notifyGate(
        parts[1],
        parts[3],
        parts[5],
        node.decision!,
      );
      json(response, 200, { ...node, notified });
      return;
    }
  }
  json(response, 404, { error: 'Unknown API route' });
}
