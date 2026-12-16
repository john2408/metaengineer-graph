import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  atomicWrite,
  isMissing,
  safePath,
  text,
  validateId,
  writeJson,
} from './files.js';
import { createGraph, readGraph, writeGraph } from './graphs.js';
import { parseGraph } from './mermaid.js';
import { readProduct } from './products.js';
import {
  commitOf,
  defaultBranch,
  linkedRepo,
  readTreeFiles,
  refTarget,
  MAX_TEMPLATE_BYTES,
  refreshRemote,
  sessionSlug,
} from './worktrees.js';
import type { GraphTemplate } from './types.js';

interface Source {
  source: string;
  /** Where repo templates were read from, e.g. origin/main. */
  revision?: string;
  names(): string[];
  read(name: string): string;
}
function folder(source: string, path: string): Source {
  return {
    source,
    names() {
      try {
        return readdirSync(path);
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
    },
    read(name) {
      const file = safePath(path, name);
      const stat = statSync(file);
      // Never block on a FIFO or device, or read something huge.
      if (!stat.isFile())
        throw new Error(`Template file is not a regular file: ${name}`);
      if (stat.size > MAX_TEMPLATE_BYTES)
        throw new Error(`Template file is too large: ${name}`);
      return readFileSync(file, 'utf8');
    },
  };
}
const REPO_DIR = 'graph-templates';
// Fetch a repo's default branch in the background at most this often.
const TEMPLATE_FETCH_MAX_AGE = 120_000;
// Template files per repo, read from one commit of its default branch.
interface Snapshot {
  commit: string;
  revision: string;
  files: Map<string, string>;
  refused: Set<string>;
}
const snapshots = new Map<string, Snapshot>();
const loading = new Map<string, Promise<void>>();
// Repos whose committed templates could not be read (and have no snapshot).
const unreadable = new Map<string, string>();
/**
 * Load (or keep) the snapshot of a repo's default branch. The ref lookups
 * are quick local reads; listing and reading the tree run without blocking.
 * A failed read keeps the previous snapshot and is retried next time.
 */
// The commit each repo was last read at (successfully or not).
const attempted = new Map<string, string>();
function currentRef(path: string) {
  const branch = defaultBranch(path);
  if (!branch) return undefined;
  const ref = branch.remote
    ? `refs/remotes/origin/${branch.name}`
    : `refs/heads/${branch.name}`;
  return { branch, ref, commit: commitOf(path, ref) };
}
async function loadSnapshot(path: string): Promise<void> {
  // Join a running load, sharing its outcome (errors included). Load again
  // only if the commit moved meanwhile, e.g. a fetch finished.
  while (loading.has(path)) {
    await loading.get(path);
    // Another caller may already have started the next load: wait for it.
    if (loading.has(path)) continue;
    const now = currentRef(path)?.commit;
    if (!now || attempted.get(path) === now) return;
    break;
  }
  const job = (async () => {
    const current = currentRef(path);
    if (!current) {
      unreadable.delete(path);
      return;
    }
    const { branch, ref, commit } = current;
    if (!commit) {
      // A ref that exists but does not resolve (or a remote default) is a
      // failure; only a branch without commits falls back to the worktree.
      if (branch.remote || refTarget(path, ref)) {
        if (!snapshots.has(path)) unreadable.set(path, `Cannot resolve ${ref}`);
      } else unreadable.delete(path);
      return;
    }
    if (snapshots.get(path)?.commit === commit) return;
    attempted.set(path, commit);
    try {
      const tree = await readTreeFiles(path, commit, REPO_DIR);
      snapshots.set(path, {
        commit,
        revision: branch.remote ? `origin/${branch.name}` : branch.name,
        ...tree,
      });
      unreadable.delete(path);
    } catch (error) {
      // Oversized or invalid template files must be visible, not hidden.
      if (error instanceof Error && /Template file/.test(error.message))
        throw error;
      // A transient git failure is retried by the next request (not by
      // callers that joined this one). Without an earlier snapshot, offer no
      // repo templates rather than the possibly stale working tree.
      if (!snapshots.has(path))
        unreadable.set(
          path,
          error instanceof Error ? error.message : String(error),
        );
    }
  })().finally(() => loading.delete(path));
  loading.set(path, job);
  return job;
}
/**
 * A linked repo's templates come from its default branch (origin/<default>
 * when origin has it), so a stale or dirty local checkout cannot hide or
 * override what is merged. Templates that exist only in the working tree
 * (not committed yet) are still offered. Each listing reads one immutable
 * commit; the files are cached until that commit changes.
 */
function repoSources(name: string, path: string): Source[] {
  const source = `Repo: ${name}`;
  const local = folder(source, safePath(path, REPO_DIR));
  // Loaded asynchronously by refreshTemplates/loadTemplates beforehand.
  const snap = snapshots.get(path);
  if (!snap && unreadable.has(path)) return [];
  if (!snap || (!snap.files.size && !snap.refused.size)) return [local];
  const { files, refused, revision } = snap;
  const committed = (n: string) => files.has(n) || refused.has(n);
  return [
    {
      source,
      revision,
      names: () => [...files.keys(), ...refused],
      read(file) {
        const content = files.get(file);
        if (content === undefined)
          throw new Error(
            refused.has(file)
              ? `Template file is not a regular file: ${file}`
              : `Template file is missing: ${file}`,
          );
        return content;
      },
    },
    {
      ...local,
      // Uncommitted additions only; committed ids keep the branch version.
      names: () =>
        local
          .names()
          .filter(
            (n) =>
              n.endsWith('.template.json') &&
              !committed(n) &&
              !committed(`${n.slice(0, -14)}.mmd`),
          ),
    },
  ];
}
function linkedPaths(dir: string) {
  try {
    return readProduct(dir).repos.map((r) => linkedRepo(dir, r.name).path);
  } catch {
    return [];
  }
}
/** Read each linked repo's current default-branch templates, without blocking. */
export async function loadTemplates(dir: string) {
  await Promise.all(linkedPaths(dir).map(loadSnapshot));
}
/**
 * Fetch every linked repo's default branch (throttled, in the background),
 * waiting at most `wait` ms for it, then load the templates. Newly merged
 * templates show up as soon as the fetch has finished.
 */
export async function refreshTemplates(
  dir: string,
  maxAge = TEMPLATE_FETCH_MAX_AGE,
  wait = Infinity,
) {
  const fetched = Promise.all(
    linkedPaths(dir).map((p) => refreshRemote(p, maxAge)),
  );
  await (wait === Infinity
    ? fetched
    : Promise.race([fetched, new Promise((done) => setTimeout(done, wait))]));
  await loadTemplates(dir);
}
function sources(dir: string): Source[] {
  return [
    folder(
      'Built-in',
      fileURLToPath(new URL('../../templates/', import.meta.url)),
    ),
    folder('Product', safePath(dir, 'templates')),
    ...readProduct(dir).repos.flatMap((repo) =>
      repoSources(repo.name, linkedRepo(dir, repo.name).path),
    ),
  ];
}
function readTemplate(from: Source, id: string): GraphTemplate {
  validateId(id);
  const meta = JSON.parse(
    from.read(`${id}.template.json`),
  ) as Partial<GraphTemplate>;
  text(meta.title, 'Template title', true);
  text(meta.description, 'Template description');
  if (meta.worktree !== undefined && typeof meta.worktree !== 'boolean')
    throw new Error('Template worktree must be boolean');
  if (meta.branchPrefix !== undefined) {
    text(meta.branchPrefix, 'Branch prefix');
    if (
      !/^[a-z0-9/_-]*$/i.test(meta.branchPrefix) ||
      meta.branchPrefix.startsWith('-') ||
      meta.branchPrefix.startsWith('/') ||
      meta.branchPrefix.includes('//')
    )
      throw new Error('Invalid branch prefix');
  }
  if (meta.prompt !== undefined) {
    text(meta.prompt, 'Template prompt');
    if (
      [...meta.prompt].some(
        (c) =>
          (c.charCodeAt(0) < 32 && c !== '\n' && c !== '\t') ||
          c.charCodeAt(0) === 127,
      )
    )
      throw new Error('Template prompt contains terminal control characters');
  }
  parseGraph(from.read(`${id}.mmd`));
  return {
    id,
    source: from.source,
    ...(from.revision ? { revision: from.revision } : {}),
    title: meta.title!,
    description: meta.description!,
    worktree: meta.worktree ?? true,
    branchPrefix: meta.branchPrefix,
    prompt: meta.prompt,
  };
}
function templates(dir: string) {
  const merged = new Map<string, { template: GraphTemplate; from: Source }>();
  for (const from of sources(dir)) {
    for (const name of from
      .names()
      .sort()
      .filter((name) => name.endsWith('.template.json'))) {
      const id = name.slice(0, -14);
      merged.set(id, { template: readTemplate(from, id), from });
    }
  }
  return merged;
}
export function listTemplates(dir: string) {
  return [...templates(dir).values()].map((entry) => entry.template);
}
export function getTemplate(dir: string, id: string) {
  validateId(id);
  const entry = templates(dir).get(id);
  if (!entry) throw new Error(`Unknown template: ${id}`);
  return entry;
}
export function instantiateTemplate(
  dir: string,
  id: string,
  title: string,
  // Pass the entry the caller already resolved, so the graph and the prompt
  // come from the same template revision.
  entry = getTemplate(dir, id),
) {
  const { template, from } = entry;
  const slug = sessionSlug(title);
  function instanceId(suffix = '') {
    const room = 100 - id.length - 1 - suffix.length;
    if (room < 1)
      throw new Error('Template id is too long for a graph instance');
    return `${id}-${slug.slice(0, room).replace(/-+$/, '')}${suffix}`;
  }
  let graphId = instanceId(),
    suffix = 2;
  while (
    ['mmd', 'json'].some((ext) =>
      existsSync(safePath(dir, 'graphs', `${graphId}.${ext}`)),
    )
  )
    graphId = instanceId(`-${suffix++}`);
  createGraph(dir, graphId, { title, description: template.description });
  const mermaid = from.read(`${id}.mmd`);
  writeGraph(dir, graphId, mermaid);
  const {
    mermaid: _m,
    labels: _l,
    events: _e,
    phases: _p,
    ...meta
  } = readGraph(dir, graphId);
  void _m;
  void _l;
  void _e;
  void _p;
  for (const node of parseGraph(mermaid).nodes)
    if (node.shape === 'diamond') meta.nodes[node.id].owner = 'human';
  writeJson(safePath(dir, 'graphs', `${graphId}.json`), meta);
  return readGraph(dir, graphId);
}
export function saveTemplate(
  dir: string,
  graphId: string,
  input: { id?: string; to?: string } = {},
) {
  const id = input.id ?? graphId;
  validateId(id);
  const graph = readGraph(dir, graphId);
  const to = input.to ?? 'product';
  if (to !== 'product' && !to.startsWith('repo:'))
    throw new Error('Template destination must be product or repo:<name>');
  const source = to === 'product' ? 'Product' : `Repo: ${to.slice(5)}`;
  const path =
    to === 'product'
      ? safePath(dir, 'templates')
      : safePath(linkedRepo(dir, to.slice(5)).path, 'graph-templates');
  const metadata = {
    title: graph.title,
    description: graph.description,
    worktree: true,
  };
  // Check both paths before writing either file.
  const mmd = safePath(path, `${id}.mmd`),
    json = safePath(path, `${id}.template.json`);
  atomicWrite(mmd, graph.mermaid);
  writeJson(json, metadata);
  return { id, source, ...metadata };
}
type PromptValues = Record<
  'graph' | 'product' | 'worktree' | 'branch' | 'title' | 'goal',
  string
>;
export function templatePrompt(prompt: string, values: PromptValues) {
  const used = prompt.includes('{{goal}}');
  const filled = prompt.replace(
    /\{\{(graph|product|worktree|branch|title|goal)\}\}/g,
    (_, key: keyof PromptValues) => values[key],
  );
  return !used && values.goal ? `${filled} Goal: ${values.goal}` : filled;
}
/**
 * Text typed into an agent terminal must stay one plain line: newlines would
 * submit early, and control characters (ESC, Ctrl-C, Ctrl-D, DEL, C1) could
 * interrupt the agent or drive the terminal.
 */
export function terminalSafe(value: string) {
  return (
    value
      .replace(/\s+/g, ' ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
      .trim()
  );
}
/**
 * The standing rule for every agent in a session terminal (Claude gets it as
 * an appended system prompt, Codex as developer instructions): each request
 * is handled through the session's graph.
 */
export function graphRule(values: Pick<PromptValues, 'graph' | 'product'>) {
  return terminalSafe(
    `You are working in a MetaEngineer Graph session on graph ${values.graph} (product ${values.product}). The graph is the basis for every request in this session: before acting on any request, relate it to the graph's steps, and add or change steps with mg when the request is new or the plan changes. Mark steps running and done with mg as you work and attach evidence with mg evidence. When a step needs a human decision, open the gate with mg gate open and wait with mg gate wait; the human decides in the MetaEngineer Graph UI, never in this terminal. Read ${values.product}/skills/graph-run/SKILL.md for the mg commands. Delegated one-off runs (claude -p, codex exec) only do the task they were given.`,
  );
}
/** What the agent is asked when the chosen start has no prompt of its own. */
export function defaultPrompt(
  start: 'plan' | 'architecture' | 'template' | 'existing',
  values: PromptValues,
) {
  const skills = `${values.product}/skills`;
  const where = values.branch
    ? ` Work in ${values.worktree} on branch ${values.branch}.`
    : '';
  const intro =
    start === 'plan'
      ? `Plan "${values.title}" as a graph: read ${skills}/graph-create/SKILL.md and build graph ${values.graph} with mg (it starts empty), with a human gate to approve the plan. Then run it following ${skills}/graph-run/SKILL.md.`
      : start === 'architecture'
        ? `Build the architecture graph ${values.graph} ("${values.title}"): read ${skills}/graph-architecture/SKILL.md and connect the product's existing graphs with mg.`
        : start === 'template'
          ? `Work on "${values.title}" with graph ${values.graph}. Read ${skills}/graph-run/SKILL.md, then follow and evolve the graph with mg.`
          : `Continue graph ${values.graph} ("${values.title}"). Read ${skills}/graph-run/SKILL.md and follow the graph with mg.`;
  return `${intro}${where} Humans decide gates in the UI only.${values.goal ? ` Goal: ${values.goal}` : ''}`;
}
