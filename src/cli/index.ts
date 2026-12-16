#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import { findProduct, homeDir, productDir } from '../core/products.js';
import { exampleNames, installExample } from '../core/examples.js';
import type { GraphKind, MarkStatus, Owner } from '../core/types.js';
import { checkAutonomy, readAutonomy, turnOff } from '../core/autonomy.js';
import { parseArgs } from './args.js';
import { checkWork } from '../core/supervise.js';
import { listWork, requestStop, stopAll } from '../core/work.js';
import {
  listTemplates,
  refreshTemplates,
  saveTemplate,
} from '../core/templates.js';

const help = `MetaEngineer Graph — mg

Run inside a product, or use --product <dir>. Add --json for structured output.

mg graph list
mg graph new <id> --title "<title>" [--kind work|architecture] [--description "…"]
mg graph write <id> [--file <path> | stdin]
mg graph show <id>
mg graph use <id>
mg template list
mg template save <graph> [--id <id>] [--to product|repo:<name>]
mg node set <node> [--graph <id>] [--owner agent|human] [--agent <name>] [--role <role>] [--description "…"] [--links <graph-id,...>]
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
mg status [--graph <id>]
mg example [name] [--id <id>] [--repo <dir>]
mg example --list

Node defaults: --graph, then MG_GRAPH, then the shared current graph.
MG_SESSION attributes marks, gate opens and evidence to their terminal session.
Humans decide gates in the UI. Wait exits: 0 approved, 3 rejected, 4 timeout.
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.has('help') || !args.words.length) {
    console.log(help);
    return;
  }
  const [command, action, id] = args.words;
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
      'template save',
      'work stop',
      'work check',
      'autonomy off',
    ].includes(workerCommand)
  )
    throw new Error(
      `workers cannot run ${workerCommand}; the launcher records their results`,
    );
  const emit = (value: unknown, plain: string) =>
    console.log(args.has('json') ? JSON.stringify(value) : plain);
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
        `Installed ${product.id}: ${productDir(home, product.id)}\nOpen the app at http://127.0.0.1:4410 using the tokenised URL printed by npm start, then select ${product.name}.`,
      );
    }
    return;
  }
  // Validate the command before looking up the product, for useful help/errors.
  const key =
    command === 'graph' ||
    command === 'node' ||
    command === 'gate' ||
    command === 'template' ||
    command === 'autonomy' ||
    command === 'work'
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
      ['graph', 'owner', 'agent', 'role', 'links', 'description'],
    ],
    evidence: [3, ['graph', 'link', 'ok', 'fail']],
    mark: [3, ['graph', 'note']],
    'gate open': [3, ['graph', 'note']],
    'gate wait': [3, ['graph', 'timeout']],
    'work check': [2, ['graph']],
    'work list': [2, ['graph']],
    'work stop': [args.has('all') ? 2 : 3, ['graph', 'all']],
    'autonomy show': [2, ['graph']],
    'autonomy off': [2, ['graph', 'reason']],
    status: [1, ['graph']],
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
        ? listWork(dir, graphId)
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
  if (command === 'node') {
    const node = setNode(dir, graphId, id, {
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
