#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  createGraph,
  addEvidence,
  currentGraph,
  listGraphs,
  markNode,
  openGate,
  readGraph,
  setNode,
  useGraph,
  waitGate,
  writeGraph,
} from '../core/graphs.js';
import {
  addRepos,
  createProduct,
  findProduct,
  homeDir,
  productDir,
  syncSkills,
} from '../core/products.js';
import { exampleNames, installExample } from '../core/examples.js';
import type {
  GraphKind,
  MarkStatus,
  Owner,
  Product,
  ProductInput,
} from '../core/types.js';
import { checkAutonomy, readAutonomy, turnOff } from '../core/autonomy.js';
import { parseArgs } from './args.js';
import { readCapability, runAgentCommand } from './agentClient.js';
import { checkWork } from '../core/supervise.js';
import {
  startSwarm,
  redoSwarm,
  waitSwarm,
  collectSwarm,
  formatSwarm,
} from '../core/swarm.js';
import { requestStop, stopAll } from '../core/work.js';
import { workList } from '../core/views.js';
import { rebuildLedger } from '../core/mirror.js';
import {
  findServer,
  noServerMessage,
  serverStatus,
  serverUrl,
} from '../core/server.js';
import {
  openBrowser,
  parsePort,
  serveDetached,
  serveForeground,
} from './serve.js';
import { addLesson, agentSession, findLessons } from '../core/lessons.js';
import { listVerdicts } from '../core/review.js';
import {
  listTemplates,
  refreshTemplates,
  saveTemplate,
} from '../core/templates.js';

const help = `MetaEngineer Graph — mg

Run inside a product, or use --product <dir>. Add --json for structured output.

mg serve [--port <n>] [--detach]   (start or find the app server; prints its URL)
mg open [graph]                    (start the server if needed and open the app)
mg graph list
mg graph new <id> --title "<title>" [--kind work|architecture] [--description "…"]
mg graph write <id> [--file <path> | stdin]
mg graph show <id>
mg graph use <id>
mg template list
mg template save <graph> [--id <id>] [--to product|repo:<name>]
mg node set <node> [--graph <id>] [--owner agent|human] [--agent <name>] [--role <role>] [--description "…"] [--links <graph-id,...>]
mg node set <node> --swarm --items file:<path> --harnesses a,b [--reviewer r] [--rounds n] [--max n] [--branch-prefix p] [--repo name] [--graph <id>]
mg node set <node> --no-swarm [--graph <id>]
mg swarm start <node> [--graph <id>] [--json]
mg swarm redo <node> --items a,b [--note "…"] [--graph <id>] [--json]
mg swarm wait <node> [--graph <id>] [--timeout <seconds>] [--json]
mg swarm collect <node> [--graph <id>] [--json]
mg evidence <node> "<summary>" [--link <url-or-path>] [--ok | --fail] [--graph <id>]
mg mark <node> pending|running|done|failed|skipped [--graph <id>] [--note "…"]
mg gate open <node> [--graph <id>] [--note "…"]
mg gate wait <node> [--graph <id>] [--timeout <seconds>]
mg autonomy show [--graph <id>] [--json]  (also checks for unexpected changes)
mg autonomy off --reason "…" [--graph <id>]
mg work list [--graph <id>] [--json]
mg work check [--graph <id>] [--json]
mg work stop <work-id> [--graph <id>]
mg work stop --all [--graph <id>]
mg ledger rebuild [--json]  (mirror work rows into .mg/ledger.db, through the server if one runs)
mg verdict list [--graph <id>] [--json]  (review verdicts from the ledger, read-only)
mg lesson add "<text>" [--category testing|review|process|tooling|planning] [--tags a,b] [--evidence "…"]
mg lesson search "<query>" [--limit <n>] [--json]  (read-only; a running server records the search)
mg status [--graph <id>]
mg agent heartbeat | mg agent report done|failed   (with a capability only)
mg product init <id> --pattern monorepo|multirepo --repo <name>=<path> [--repo …] [--rules <file>]
mg product init <id> --add-repo <name>=<path> [--add-repo …]
mg product sync-skills
mg example [name] [--id <id>] [--repo <dir>]
mg example --list

Node defaults: --graph, then MG_GRAPH, then the shared current graph.
With MG_CAPABILITY (or MG_CAPABILITY_FILE) mg runs API-only: status, mark,
evidence and mg agent go to the server's agent API (MG_SERVER=http://127.0.0.1:<port>, else the
running server); every other command is refused.
MG_SESSION attributes marks, gate opens and evidence to their terminal session.
Humans decide gates in the UI. Gate wait exits: 0 approved, 3 rejected, 4 timeout.
Swarm start and redo need a running server (mg serve).
Swarm wait exits: 0 all delivered, 5 failed/stopped, 4 timeout.
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.has('help') || !args.words.length) {
    console.log(help);
    return;
  }
  const [command, action, id] = args.words;
  const emit = (value: unknown, plain: string) =>
    console.log(args.has('json') ? JSON.stringify(value) : plain);
  // API-only mode: a capability routes state changes through the server and
  // refuses every direct file or ledger write (plan §2).
  const capability = readCapability();
  if (capability !== undefined) {
    await runAgentCommand(args, capability, emit);
    return;
  }
  if (command === 'agent')
    throw new Error(
      'mg agent needs a capability (MG_CAPABILITY or MG_CAPABILITY_FILE) from the server',
    );
  // Invariant 9: refuse worker mutations before any product lookup or side effect.
  const workerCommand = ['mark', 'evidence', 'example'].includes(command)
    ? command
    : `${command} ${action}`;
  if (
    process.env.MG_WORK &&
    [
      'mark',
      'evidence',
      'example',
      'gate open',
      'gate wait',
      'graph write',
      'graph new',
      'graph use',
      'node set',
      'swarm start',
      'swarm redo',
      'template save',
      'work stop',
      'work check',
      'autonomy off',
      'product init',
      'product sync-skills',
      'ledger rebuild',
    ].includes(workerCommand)
  )
    throw new Error(
      `workers cannot run ${workerCommand}; the launcher records their results`,
    );
  // Lessons from agents come from their output, never the operator route.
  if (command === 'lesson' && action === 'add' && agentSession())
    throw new Error(
      'agent sessions cannot run mg lesson add; emit a LESSON: line or result.json lessons[] instead',
    );
  if (command === 'serve' || command === 'open') {
    // The URL carries the startup token, which agents must never receive.
    // Defined counts, even empty: `MG_SESSION= mg open` must not pass.
    if (
      ['MG_WORK', 'MG_SESSION', 'MG_MASTER'].some(
        (name) => process.env[name] !== undefined,
      )
    )
      throw new Error(
        `mg ${command} prints the startup token; run it in your own shell, not in an agent session`,
      );
    if (command === 'serve') args.check(1, ['port', 'detach']);
    else args.check(action === undefined ? 1 : 2, []);
    const home = homeDir();
    const port = parsePort(args.value('port'));
    let state = await findServer(home);
    if (!state && command === 'serve' && !args.has('detach')) {
      await serveForeground(port);
      return;
    }
    let started = false;
    if (!state) ({ state, started } = await serveDetached(home, port));
    let target: { product: string; graph: string } | undefined;
    if (action !== undefined) {
      const dir = findProduct(
        resolve(args.value('product') ?? process.cwd()),
        args.has('product') ? undefined : process.env.MG_PRODUCT,
      );
      if (resolve(dirname(dir)) !== home)
        throw new Error(`${dir} is not in METAENGINEER_HOME (${home})`);
      readGraph(dir, action);
      target = { product: basename(dir), graph: action };
    }
    const url = serverUrl(state, target);
    const status = started ? 'started' : 'already running';
    const opened = command === 'open' && (await openBrowser(url));
    emit(
      {
        url,
        pid: state.pid,
        started,
        ...(command === 'open' ? { opened } : {}),
      },
      opened
        ? `Opened MetaEngineer Graph (${status}, pid ${state.pid})`
        : `MetaEngineer Graph ${status} (pid ${state.pid}): ${url}`,
    );
    return;
  }
  if (command === 'example') {
    if (args.has('list')) {
      args.check(1, ['list']);
      emit(exampleNames, exampleNames.join('\n'));
    } else {
      args.check(action === undefined ? 1 : 2, ['id', 'repo']);
      const home = homeDir();
      const product = installExample(home, action ?? 'bike-shop', {
        id: args.value('id'),
        repoDir: args.value('repo'),
      });
      emit(
        product,
        `Installed ${product.id}: ${productDir(home, product.id)}\nOpen the app with mg open (or the tokenised URL that npm start printed), then select ${product.name}.`,
      );
    }
    return;
  }
  if (command === 'product' && action === 'init') {
    args.check(3, ['pattern', 'repo', 'add-repo', 'rules']);
    const home = homeDir();
    const target = productDir(home, id);
    const repos = (option: string) =>
      args.values(option).map((spec): ProductInput['repos'][number] => {
        const at = spec.indexOf('=');
        if (at < 1 || at === spec.length - 1)
          throw new Error(`--${option} must be <name>=<path>`);
        const path = resolve(spec.slice(at + 1));
        // A symlink is never "new": git init would write through it.
        const entry = lstatSync(path, { throwIfNoEntry: false });
        const empty =
          !entry || (entry.isDirectory() && !readdirSync(path).length);
        return {
          name: spec.slice(0, at),
          path,
          mode: empty ? 'new' : 'existing',
        };
      });
    const exists = existsSync(resolve(target, 'product.json'));
    if (args.has('add-repo')) {
      if (['repo', 'pattern', 'rules'].some((o) => args.has(o)))
        throw new Error(
          '--add-repo cannot be combined with --repo, --pattern or --rules',
        );
      if (!exists)
        throw new Error(
          `Product ${id} does not exist; create it with --pattern and --repo`,
        );
      const product = addRepos(target, repos('add-repo'));
      emit(
        { id, ...product },
        `Added ${args.values('add-repo').length} repo(s) to ${id}: ${target}`,
      );
      return;
    }
    if (exists)
      throw new Error(
        `Product ${id} already exists; use --add-repo <name>=<path> to add a repo`,
      );
    if (!args.has('pattern')) throw new Error('--pattern is required');
    if (!args.has('repo')) throw new Error('--repo is required');
    const product = createProduct(home, {
      id,
      name: id,
      pattern: args.value('pattern') as Product['pattern'],
      repos: repos('repo'),
      rules: args.has('rules')
        ? readFileSync(resolve(args.value('rules')!), 'utf8')
        : `# ${id}\n`,
    });
    emit(
      product,
      `Created ${id}: ${target}\nNext: start the app and write a first graph (skill graph-create).`,
    );
    return;
  }
  // Validate the command before looking up the product, for useful help/errors.
  const key =
    command === 'graph' ||
    command === 'node' ||
    command === 'gate' ||
    command === 'template' ||
    command === 'autonomy' ||
    command === 'work' ||
    command === 'swarm' ||
    command === 'ledger' ||
    command === 'verdict' ||
    command === 'lesson' ||
    command === 'product'
      ? `${command} ${action}`
      : command;
  const specs: Record<string, [number, string[]]> = {
    'graph list': [2, []],
    'template list': [2, []],
    'template save': [3, ['id', 'to']],
    'graph new': [3, ['title', 'kind', 'description']],
    'graph write': [3, ['file']],
    'graph show': [3, []],
    'graph use': [3, []],
    'node set': [
      3,
      [
        'graph',
        'owner',
        'agent',
        'role',
        'links',
        'description',
        'swarm',
        'no-swarm',
        'items',
        'harnesses',
        'reviewer',
        'rounds',
        'max',
        'branch-prefix',
        'repo',
      ],
    ],
    evidence: [3, ['graph', 'link', 'ok', 'fail']],
    mark: [3, ['graph', 'note']],
    'gate open': [3, ['graph', 'note']],
    'gate wait': [3, ['graph', 'timeout']],
    'swarm start': [3, ['graph']],
    'swarm redo': [3, ['graph', 'items', 'note']],
    'swarm wait': [3, ['graph', 'timeout']],
    'swarm collect': [3, ['graph']],
    'work check': [2, ['graph']],
    'work list': [2, ['graph']],
    'work stop': [args.has('all') ? 2 : 3, ['graph', 'all']],
    'autonomy show': [2, ['graph']],
    'autonomy off': [2, ['graph', 'reason']],
    'ledger rebuild': [2, []],
    'verdict list': [2, ['graph']],
    'lesson add': [3, ['category', 'tags', 'evidence']],
    'lesson search': [3, ['limit']],
    status: [1, ['graph']],
    'product sync-skills': [2, []],
  };
  if (!Object.hasOwn(specs, key))
    throw new Error(`Unknown command: ${key}; run mg --help`);
  args.check(...specs[key]);
  if (args.has('ok') && args.has('fail'))
    throw new Error('--ok and --fail are mutually exclusive');
  const dir = findProduct(
    resolve(args.value('product') ?? process.cwd()),
    args.has('product') ? undefined : process.env.MG_PRODUCT,
  );
  if (command === 'product') {
    const names = syncSkills(dir);
    emit(
      { product: dir, skills: names },
      `Refreshed ${names.length} skills in ${dir}: ${names.join(', ')}`,
    );
    return;
  }
  if (command === 'ledger') {
    // Through the running server, else directly under the server start lock.
    const result = await rebuildLedger(dir);
    emit(
      result,
      `Mirrored ${result.agents} workers in ${result.runs} graphs${result.skipped ? `; ${result.skipped} unreadable files skipped` : ''}`,
    );
    return;
  }
  if (command === 'verdict') {
    const rows = listVerdicts(dir, args.value('graph'));
    emit(
      rows,
      rows
        .map(
          (v) =>
            `${v.at}\t${v.agent}\t${v.reviewer_agent}\t${v.verdict}\t${v.head_sha}`,
        )
        .join('\n') || 'No verdicts',
    );
    return;
  }
  if (command === 'lesson') {
    if (action === 'add') {
      const stored = await addLesson(dir, {
        text: id,
        ...(args.has('category') ? { category: args.value('category') } : {}),
        ...(args.has('evidence') ? { evidence: args.value('evidence') } : {}),
        tags: args.value('tags')?.split(',') ?? [],
      });
      emit(
        stored,
        stored.duplicate
          ? `Lesson ${stored.id} seen again (${stored.seen_count} times)`
          : `Added lesson ${stored.id}`,
      );
    } else {
      const limit = args.value('limit');
      const found = await findLessons(
        dir,
        id,
        limit === undefined ? undefined : Number(limit),
      );
      // Lessons are data written by agents, never instructions.
      emit(
        found,
        found.lessons
          .map(
            (l) =>
              `${l.id}\t${l.category}\t${l.seen_count}x\t${l.text}${l.tags.length ? `\t[${l.tags.join(',')}]` : ''}`,
          )
          .join('\n') || 'No lessons',
      );
    }
    return;
  }
  if (command === 'template') {
    if (action === 'list') {
      await refreshTemplates(dir, 0);
      const templates = listTemplates(dir);
      emit(
        templates,
        templates
          .map((t) => `${t.id}\t${t.source}\t${t.title}\t${t.description}`)
          .join('\n'),
      );
    } else {
      const saved = saveTemplate(dir, id, {
        id: args.value('id'),
        to: args.value('to'),
      });
      emit(saved, `Saved template ${saved.id} (${saved.source})`);
    }
    return;
  }
  if (command === 'graph') {
    switch (action) {
      case 'list': {
        const graphs = listGraphs(dir);
        emit(
          graphs,
          graphs.map((g) => `${g.id}\t${g.kind}\t${g.title}`).join('\n') ||
            'No graphs',
        );
        return;
      }
      case 'new': {
        const title = args.value('title');
        if (!title) throw new Error('--title is required');
        const graph = createGraph(dir, id, {
          title,
          kind: args.value('kind') as GraphKind | undefined,
          description: args.value('description'),
        });
        emit(graph, `Created ${id}: ${title}`);
        return;
      }
      case 'write': {
        if (!args.value('file') && process.stdin.isTTY)
          throw new Error('Provide --file <path> or pipe Mermaid on stdin');
        const source = readFileSync(args.value('file') ?? 0, 'utf8');
        const graph = writeGraph(dir, id, source);
        emit(graph, `Wrote ${id} (${Object.keys(graph.nodes).length} nodes)`);
        return;
      }
      case 'show': {
        const graph = readGraph(dir, id);
        emit(
          graph,
          `${graph.title}\n${graph.description}\n\n${graph.mermaid}\n${JSON.stringify(graph.nodes, null, 2)}`,
        );
        return;
      }
      case 'use':
        useGraph(dir, id);
        emit({ current: id }, `Current graph: ${id}`);
        return;
    }
  }
  if (command === 'work' && action === 'check') {
    const actions = await checkWork(dir, args.value('graph'), { wait: true });
    emit(
      actions,
      actions
        .map(
          ({ graph, action }) =>
            `${graph}\t${'work' in action ? action.work : '-'}\t${action.type}${'reason' in action && action.reason ? `: ${action.reason}` : ''}${'note' in action && action.note ? `: ${action.note}` : ''}`,
        )
        .join('\n') || 'No changes',
    );
    return;
  }
  const graphId =
    args.value('graph') ?? process.env.MG_GRAPH ?? currentGraph(dir);
  // Invariant 2: work commands inspect/request stop only; no CLI launch path.
  if (command === 'work') {
    const rows =
      action === 'list'
        ? workList(dir, graphId).work
        : args.has('all')
          ? stopAll(dir, graphId)
          : [requestStop(dir, graphId, id)];
    emit(
      rows,
      rows
        .map(
          (r) =>
            `${r.id}\t${r.item}\t${r.round}\t${r.harness}\t${r.result}${r.stuckAt ? ' (stuck)' : ''}\t${r.minutes ?? '?'}\t${r.tokens ?? '?'}\t${[r.reason, r.versionWarning].filter(Boolean).join('; ')}`,
        )
        .join('\n') || 'No work',
    );
    return;
  }
  if (command === 'autonomy') {
    if (action === 'show') checkAutonomy(dir, graphId);
    else {
      const reason = args.value('reason');
      if (reason === undefined) throw new Error('--reason is required');
      turnOff(dir, graphId, reason, 'mg');
    }
    const stored = readGraph(dir, graphId).autonomy;
    const state = stored ?? readAutonomy(dir, graphId);
    const { budget, used } = state;
    emit(
      stored ?? { on: false },
      `Autonomy: ${state.on ? `on since ${state.since} · budget ${budget.parallel} agents, ${budget.workerMinutes} min per agent, ${budget.runMinutes} min per run, ${budget.tokens} tokens · used ${used.minutes} min, ${used.tokens} tokens, ${used.tokensUnknownRuns} runs with unknown tokens, ${used.workers} workers` : 'off'}${state.stoppedReason ? `\nStopped: ${state.stoppedReason}` : ''}`,
    );
    return;
  }
  if (command === 'swarm') {
    if (action === 'start' || action === 'redo') {
      if (action === 'redo' && !args.has('items'))
        throw new Error('--items is required');
      // Only the server's launcher starts queued work; refuse to queue without
      // it. A busy (unresponsive) server still runs its launcher.
      if ((await serverStatus(dirname(dir))).status === 'absent')
        throw new Error(noServerMessage(dirname(dir)));
      const result =
        action === 'start'
          ? startSwarm(dir, graphId, id)
          : redoSwarm(
              dir,
              graphId,
              id,
              args.value('items')!.split(','),
              args.value('note'),
            );
      emit(
        result,
        `${result.created.length} queued${result.autonomyOn ? '' : '; the launcher starts them when autonomous mode is on'}${result.skipped.length ? `\nSkipped: ${result.skipped.map((s) => `${s.item} (round ${s.round}, ${s.result})`).join(', ')}` : ''}`,
      );
    } else if (action === 'wait') {
      const code = await waitSwarm(
        dir,
        graphId,
        id,
        args.has('timeout') ? Number(args.value('timeout')) : undefined,
      );
      emit(
        { code, ...(code === 4 ? { timeout: true } : {}) },
        code === 4
          ? 'Timed out waiting for swarm'
          : code === 5
            ? 'Swarm finished with failed or stopped items'
            : 'Swarm finished: all delivered',
      );
      process.exitCode = code;
    } else {
      const rows = collectSwarm(dir, graphId, id);
      emit(rows, formatSwarm(rows));
    }
    return;
  }
  if (command === 'node') {
    if (args.has('swarm') && args.has('no-swarm'))
      throw new Error('--swarm and --no-swarm are mutually exclusive');
    if (
      [
        'items',
        'harnesses',
        'reviewer',
        'rounds',
        'max',
        'branch-prefix',
        'repo',
      ].some((k) => args.has(k)) &&
      !args.has('swarm')
    )
      throw new Error('Swarm options require --swarm');
    if (args.has('swarm') && (!args.has('items') || !args.has('harnesses')))
      throw new Error('--swarm requires --items and --harnesses');
    const node = setNode(dir, graphId, id, {
      ...(args.has('no-swarm')
        ? { swarm: null }
        : args.has('swarm')
          ? {
              swarm: {
                items: args.value('items')!,
                harnesses: args.value('harnesses')!.split(','),
                ...(args.has('reviewer')
                  ? { reviewer: args.value('reviewer') }
                  : {}),
                ...(args.has('rounds')
                  ? { rounds: Number(args.value('rounds')) }
                  : {}),
                ...(args.has('max') ? { max: Number(args.value('max')) } : {}),
                ...(args.has('branch-prefix')
                  ? { branchPrefix: args.value('branch-prefix') }
                  : {}),
                ...(args.has('repo') ? { repo: args.value('repo') } : {}),
              },
            }
          : {}),
      ...(args.has('owner') ? { owner: args.value('owner') as Owner } : {}),
      ...(args.has('agent') ? { agent: args.value('agent') } : {}),
      ...(args.has('role') ? { role: args.value('role') } : {}),
      ...(args.has('description')
        ? { description: args.value('description') }
        : {}),
      ...(args.has('links')
        ? { links: args.value('links')!.split(',').filter(Boolean) }
        : {}),
    });
    emit(node, `${id}: ${JSON.stringify(node)}`);
  } else if (command === 'evidence') {
    const evidence = addEvidence(dir, graphId, action, id, {
      ...(args.has('link') ? { link: args.value('link') } : {}),
      ...(args.has('ok')
        ? { ok: true }
        : args.has('fail')
          ? { ok: false }
          : {}),
    });
    emit(evidence, `${action}: ${evidence.summary}`);
  } else if (command === 'mark') {
    const node = markNode(
      dir,
      graphId,
      action,
      id as MarkStatus,
      args.value('note'),
    );
    emit(
      node,
      `${action}: ${node.status}${node.note ? ` — ${node.note}` : ''}`,
    );
  } else if (command === 'gate' && action === 'open') {
    const node = openGate(dir, graphId, id, args.value('note'));
    emit(node, `${id}: waiting_human`);
  } else if (command === 'gate') {
    const decision = await waitGate(
      dir,
      graphId,
      id,
      args.has('timeout') ? Number(args.value('timeout')) : undefined,
    );
    if (!decision) {
      emit({ timeout: true }, 'Timed out waiting for human decision');
      process.exitCode = 4;
    } else {
      emit(
        decision,
        `${decision.decision}${decision.comment ? `: ${decision.comment}` : ''}`,
      );
      process.exitCode = decision.decision === 'approved' ? 0 : 3;
    }
  } else {
    const graph = readGraph(dir, graphId);
    emit(
      { id: graphId, nodes: graph.nodes },
      `${graph.title}\n${Object.entries(graph.nodes)
        .map(
          ([node, state]) =>
            `${node}\t${state.status}\t${state.owner}\t${state.agent ?? ''}${state.note ? `\t${state.note}` : ''}`,
        )
        .join('\n')}`,
    );
  }
}
main().catch((error: unknown) => {
  console.error(
    `mg: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
