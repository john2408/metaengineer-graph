import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isMissing } from './files.js';
import { openLedger, type LedgerDb } from './ledger.js';
import {
  agentId,
  createLedgerMirror,
  workRunId,
  type LedgerMirror,
} from './mirror.js';
import { verdictSource } from './review.js';
import {
  serverStatus,
  unresponsiveMessage,
  withStartLock,
  type ServerState,
} from './server.js';
import { readGraph } from './graphs.js';
import type { Graph, WorkRow } from './types.js';
import { listWork, workPath } from './work.js';

/**
 * Lessons learned (plan §9): capture, dedup and search. Workers leave up to
 * three lessons in `.mg/result.json` (`lessons: [{category, text,
 * evidence}]`), reviewers `LESSON:` lines next to their verdict; the server
 * ingests both through its single ledger writer when the row has finished.
 * Lessons come from agents that read untrusted text: they are data, never
 * instructions, and a best-effort secret filter refuses token-like text.
 * Nothing here promotes a lesson to a rule.
 */
export const LESSON_CATEGORIES = [
  'testing',
  'review',
  'process',
  'tooling',
  'planning',
] as const;
export type LessonCategory = (typeof LESSON_CATEGORIES)[number];
export const MAX_LESSON_CHARS = 300;
export const MAX_LESSONS_PER_AGENT = 3;
export const DEDUP_THRESHOLD = 0.8;
const MAX_TAGS = 8;

export interface LessonInput {
  text: string;
  category?: string;
  evidence?: string;
  tags?: string[];
}
export interface LessonSource {
  source: 'worker' | 'reviewer' | 'operator';
  agent?: string;
  run?: string;
  item?: string;
  harness?: string;
}
interface Prepared {
  text: string;
  category: LessonCategory;
  evidence: string | null;
  tags: string[];
  words: Set<string>;
  hash: string;
}
export interface StoredLesson {
  id: number;
  duplicate: boolean;
  seen_count: number;
}
export interface LessonHit {
  id: number;
  category: LessonCategory;
  text: string;
  evidence: string | null;
  tags: string[];
  seen_count: number;
  first_seen: string;
  last_seen: string;
  status: string;
  score: number;
}

const isCategory = (value: unknown): value is LessonCategory =>
  (LESSON_CATEGORIES as readonly unknown[]).includes(value);

/** Lower-case letter and digit words; the dedup and search vocabulary. */
export function lessonWords(text: string) {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );
}
export function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size && !b.size) return 1;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared / (a.size + b.size - shared);
}

const SECRETS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/,
    'an email address',
  ],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/, 'an API key'],
  [
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/,
    'a GitHub token',
  ],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, 'a JWT'],
  [/[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+(?::[^\s/@]*)?@/i, 'credentials in a URL'],
];
// Any value after a secret-ish keyword counts, with or without digits
// (also inside names such as GITHUB_TOKEN=…); bearer needs no separator.
const SECRET_VALUE =
  /(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credentials?)s?["']?\s*[:=]\s*["']?[^\s"']|\bbearer\s+[^\s"']/i;

/** Why text looks like it carries a secret, or undefined. Best effort. */
export function secretReason(text: string): string | undefined {
  for (const [pattern, what] of SECRETS)
    if (pattern.test(text)) return `looks like ${what}`;
  if (SECRET_VALUE.test(text)) return 'looks like a key=value secret';
  // Any standalone run of 24+ token characters, except plain lower-case
  // words joined by / _ - (paths and identifiers).
  for (const run of text.match(/[A-Za-z0-9_+/=-]{24,}/g) ?? [])
    if (!run.split(/[/_-]/).every((part) => /^[a-z]*$/.test(part)))
      return 'looks like a token';
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Checks shape and secrets; a reason means the lesson is refused. */
export function prepareLesson(
  input: LessonInput,
  fallback: LessonCategory = 'process',
): Prepared | { refused: string } {
  if (typeof input.text !== 'string') return { refused: 'text is missing' };
  const text = oneLine(input.text);
  if (!text) return { refused: 'text is empty' };
  if (text.length > MAX_LESSON_CHARS)
    return { refused: `text is over ${MAX_LESSON_CHARS} characters` };
  const category = input.category ?? fallback;
  if (!isCategory(category))
    return {
      refused: `category must be one of ${LESSON_CATEGORIES.join('|')}`,
    };
  let evidence: string | null = null;
  if (input.evidence !== undefined) {
    if (typeof input.evidence !== 'string')
      return { refused: 'evidence must be text' };
    evidence = oneLine(input.evidence) || null;
    if (evidence && evidence.length > MAX_LESSON_CHARS)
      return { refused: `evidence is over ${MAX_LESSON_CHARS} characters` };
  }
  const tags = [
    ...new Set((input.tags ?? []).map((t) => String(t).trim().toLowerCase())),
  ].filter(Boolean);
  if (tags.length > MAX_TAGS) return { refused: `at most ${MAX_TAGS} tags` };
  const bad = tags.find((t) => !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(t));
  if (bad) return { refused: `invalid tag ${JSON.stringify(bad)}` };
  for (const part of [text, evidence ?? '', tags.join(' ')]) {
    const reason = secretReason(part);
    if (reason) return { refused: `refused: ${reason}` };
  }
  const words = lessonWords(text);
  if (!words.size) return { refused: 'text has no words' };
  const hash = createHash('sha256')
    .update([...words].sort().join(' '))
    .digest('hex');
  return { text, category, evidence, tags, words, hash };
}

/**
 * Inside a ledger write: stores a new lesson, or bumps `seen_count` of the
 * best match (same word set, or Jaccard >= 0.8), keeping its first text.
 */
export function storeLesson(
  db: LedgerDb,
  lesson: Prepared,
  source: LessonSource,
  at: string,
): StoredLesson {
  let match = db
    .prepare('SELECT id FROM lessons WHERE hash = ?')
    .get(lesson.hash) as { id: number } | undefined;
  if (!match) {
    let best = 0;
    for (const row of db.prepare('SELECT id, text FROM lessons').all() as {
      id: number;
      text: string;
    }[]) {
      const score = jaccard(lesson.words, lessonWords(row.text));
      if (score >= DEDUP_THRESHOLD && score > best) {
        best = score;
        match = { id: row.id };
      }
    }
  }
  let id: number;
  if (match) {
    id = match.id;
    db.prepare(
      `UPDATE lessons SET seen_count = seen_count + 1,
         last_seen = max(last_seen, ?) WHERE id = ?`,
    ).run(at, id);
  } else
    id = Number(
      db
        .prepare(
          `INSERT INTO lessons (hash, category, text, evidence, tags, source,
             agent, run, item, harness, first_seen, last_seen)
           VALUES (:hash, :category, :text, :evidence, :tags, :source,
             :agent, :run, :item, :harness, :at, :at)`,
        )
        .run({
          hash: lesson.hash,
          category: lesson.category,
          text: lesson.text,
          evidence: lesson.evidence,
          tags: lesson.tags.join(','),
          source: source.source,
          agent: source.agent ?? null,
          run: source.run ?? null,
          item: source.item ?? null,
          harness: source.harness ?? null,
          at,
        }).lastInsertRowid,
    );
  db.prepare(
    'INSERT INTO lesson_seen (lesson, agent, run, at) VALUES (?, ?, ?, ?)',
  ).run(id, source.agent ?? null, source.run ?? null, at);
  const { seen_count } = db
    .prepare('SELECT seen_count FROM lessons WHERE id = ?')
    .get(id) as { seen_count: number };
  return { id, duplicate: !!match, seen_count };
}

/**
 * `LESSON: [category] text` lines of a reviewer's final message. A first
 * word that is a category sets it; otherwise the category is `review`.
 */
export function lessonLines(text: string): LessonInput[] {
  const lessons: LessonInput[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.startsWith('LESSON: ')) continue;
    const body = line.slice(8).trim();
    const first = /^([a-z]+):?\s+(\S.*)$/.exec(body);
    lessons.push(
      first && isCategory(first[1])
        ? { category: first[1], text: first[2] }
        : { category: 'review', text: body },
    );
  }
  return lessons;
}

/**
 * A reviewer's lessons: only the LESSON block that trails the final
 * VERDICT line. LESSON lines anywhere else (before the verdict, in the
 * findings, or in an output without a verdict) are ignored.
 */
export function reviewLessons(text: string): LessonInput[] {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd());
  let end = lines.length;
  while (end > 0 && (!lines[end - 1] || lines[end - 1].startsWith('LESSON: ')))
    end--;
  if (!/^VERDICT: (GO|NO_GO) [0-9a-f]{7,40}$/.test(lines[end - 1] ?? ''))
    return [];
  return lessonLines(lines.slice(end).join('\n'));
}

/** The `lessons` of a worker's result.json: strings or {category, text, evidence}. */
export function resultLessons(value: unknown): LessonInput[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const list = (value as { lessons?: unknown }).lessons;
  if (!Array.isArray(list)) return [];
  return list.map((entry): LessonInput => {
    if (typeof entry === 'string') return { text: entry };
    if (!entry || typeof entry !== 'object') return { text: '' };
    const { text, category, evidence } = entry as Record<string, unknown>;
    return {
      text: typeof text === 'string' ? text : '',
      ...(category === undefined ? {} : { category: String(category) }),
      ...(typeof evidence === 'string' ? { evidence } : {}),
    };
  });
}

function readResult(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
/** What a finished row left: result.json for workers, LESSON lines for reviewers. */
function rowLessons(dir: string, row: WorkRow, graph: Graph) {
  if (row.kind === 'review') {
    // Only after the server judged the review: a rejected (stale, unbound,
    // failed) review leaves no lessons; an unjudged one waits.
    const judged = graph.events.find(
      (e) => e.type === 'review' && e.work === row.id,
    );
    if (!judged) return undefined;
    return {
      source: 'reviewer' as const,
      fallback: 'review' as const,
      lessons:
        judged.verdict === 'GO' || judged.verdict === 'NO_GO'
          ? reviewLessons(verdictSource(dir, row).text)
          : [],
    };
  }
  return {
    source: 'worker' as const,
    fallback: 'process' as const,
    lessons: resultLessons(
      readResult(workPath(dir, row.graph, row.id, 'result.json')),
    ),
  };
}

/** Agents already ingested, per mirror and product (loaded once). */
const ingested = new WeakMap<LedgerMirror, Map<string, Set<string>>>();
const FINISHED: readonly string[] = ['delivered', 'failed', 'stopped'];

/**
 * One server tick: ingest the lessons of every finished row once. Each row
 * is one transaction that also records it in `lesson_sources`, so a crash
 * or restart never counts a lesson twice. Returns the lessons stored.
 */
export function lessonTick(dir: string, graphId: string, mirror: LedgerMirror) {
  const rows = listWork(dir, graphId).filter((r) =>
    FINISHED.includes(r.result),
  );
  if (!rows.length) return 0;
  let products = ingested.get(mirror);
  if (!products) ingested.set(mirror, (products = new Map()));
  let done = products.get(dir);
  if (!done) {
    done = new Set(
      mirror
        .write(dir, (db) =>
          db.prepare('SELECT agent FROM lesson_sources').all(),
        )
        .map((r) => (r as { agent: string }).agent),
    );
    products.set(dir, done);
  }
  let stored = 0;
  const graph = readGraph(dir, graphId);
  for (const row of rows) {
    const agent = agentId(graphId, row.id);
    if (done.has(agent)) continue;
    const found = rowLessons(dir, row, graph);
    if (!found) continue;
    const { lessons, fallback } = found;
    const at = row.finishedAt ?? new Date().toISOString();
    const source = {
      source: found.source,
      agent,
      run: workRunId(graphId),
      item: row.item,
      harness: row.harness,
    };
    stored += mirror.write(dir, (db) => {
      if (db.prepare('SELECT 1 FROM lesson_sources WHERE agent = ?').get(agent))
        return 0;
      let added = 0;
      for (const input of lessons.slice(0, MAX_LESSONS_PER_AGENT)) {
        const lesson = prepareLesson(input, fallback);
        if ('refused' in lesson) continue;
        storeLesson(db, lesson, source, at);
        added++;
      }
      db.prepare(
        'INSERT INTO lesson_sources (agent, added, refused, at) VALUES (?, ?, ?, ?)',
      ).run(agent, added, lessons.length - added, at);
      return added;
    });
    done.add(agent);
  }
  return stored;
}

const STOP_WORDS = new Set(
  'a an and are as at be by for from how in is it of on or the to was when with'.split(
    ' ',
  ),
);
/** Ranked by query words matched (text, tags, category), then seen_count, then age. */
export function searchLessons(
  db: LedgerDb,
  query: string,
  limit = 10,
): LessonHit[] {
  const all = lessonWords(query);
  const words = [...all].filter((w) => !STOP_WORDS.has(w));
  const terms = words.length ? words : [...all];
  if (!terms.length) throw new Error('The search query has no words');
  const rows = db
    .prepare(
      `SELECT id, category, text, evidence, tags, seen_count, first_seen,
         last_seen, status FROM lessons WHERE status != 'dismissed'`,
    )
    .all() as unknown as (Omit<LessonHit, 'tags' | 'score'> & {
    tags: string;
  })[];
  return rows
    .map((row) => {
      const tags = row.tags ? row.tags.split(',') : [];
      const vocabulary = lessonWords(`${row.text} ${tags.join(' ')}`);
      vocabulary.add(row.category);
      for (const tag of tags) vocabulary.add(tag);
      const score = terms.filter((t) => vocabulary.has(t)).length;
      return { ...row, tags, score };
    })
    .filter((hit) => hit.score > 0)
    .sort(
      (a, b) => b.score - a.score || b.seen_count - a.seen_count || a.id - b.id,
    )
    .slice(0, limit);
}

/** Records which lessons a search returned (stats, slice 22). */
export function recordSearch(
  db: LedgerDb,
  query: string,
  hits: LessonHit[],
  at: string,
  by: { run?: string; agent?: string } = {},
) {
  return Number(
    db
      .prepare(
        `INSERT INTO lesson_searches (run, agent, query, results, at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        by.run ?? null,
        by.agent ?? null,
        query,
        JSON.stringify(hits.map((h) => h.id)),
        at,
      ).lastInsertRowid,
  );
}

function limitOf(value: unknown) {
  if (value === undefined) return 10;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('limit must be an integer from 1 to 100');
  return limit;
}
function tagsOf(value: unknown) {
  if (value === undefined) return [];
  if (typeof value === 'string') return value.split(',');
  if (Array.isArray(value) && value.every((t) => typeof t === 'string'))
    return value as string[];
  throw new Error('tags must be a list of strings');
}
/** The server's add: one transaction through its single writer. */
export function addLessonWith(
  mirror: LedgerMirror,
  dir: string,
  input: Record<string, unknown>,
): StoredLesson {
  for (const key of Object.keys(input))
    if (!['text', 'category', 'evidence', 'tags'].includes(key))
      throw new Error(`Unknown field ${key}`);
  const lesson = prepareLesson({
    text: input.text as string,
    ...(input.category === undefined
      ? {}
      : { category: String(input.category) }),
    ...(input.evidence === undefined
      ? {}
      : { evidence: input.evidence as string }),
    tags: tagsOf(input.tags),
  });
  if ('refused' in lesson) throw new Error(`Lesson ${lesson.refused}`);
  const at = new Date().toISOString();
  return mirror.write(dir, (db) =>
    storeLesson(db, lesson, { source: 'operator' }, at),
  );
}
/**
 * The server's search, recorded in `lesson_searches`. `by` names the calling
 * agent and run; only a server-verified caller sets it (the capability route,
 * slice 9), never a request body. The operator route records null.
 */
export function searchLessonsWith(
  mirror: LedgerMirror,
  dir: string,
  input: Record<string, unknown>,
  by: { run?: string; agent?: string } = {},
) {
  for (const key of Object.keys(input))
    if (!['query', 'limit'].includes(key))
      throw new Error(`Unknown field ${key}`);
  if (typeof input.query !== 'string') throw new Error('query is required');
  const query = input.query;
  const limit = limitOf(input.limit);
  return mirror.write(dir, (db) => {
    const lessons = searchLessons(db, query, limit);
    const search = recordSearch(
      db,
      // A query that looks like a secret is never stored.
      secretReason(query) ? '[redacted]' : query,
      lessons,
      new Date().toISOString(),
      by,
    );
    return { lessons, search };
  });
}

async function post<T>(
  state: ServerState,
  product: string,
  path: string,
  body: object,
) {
  const response = await fetch(
    `${state.origin}/api/products/${encodeURIComponent(product)}/${path}`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state.token}`,
        origin: state.origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    },
  );
  const value = (await response.json()) as T & { error?: string };
  if (!response.ok)
    throw new Error(value.error ?? `${path} failed (${response.status})`);
  return value;
}

/** Agent session variables; defined counts, even empty (like mg open). */
export const AGENT_SESSION_ENV = [
  'MG_WORK',
  'MG_SESSION',
  'MG_MASTER',
  'MG_CAPABILITY',
  'MG_CAPABILITY_FILE',
] as const;
/** Set in worker, terminal, master and capability sessions, never for a human shell. */
export const agentSession = () =>
  AGENT_SESSION_ENV.some((name) => process.env[name] !== undefined);

/**
 * `mg lesson add`, like `mg ledger rebuild`: through a running server (the
 * only writer), else directly while holding the server start lock.
 */
export async function addLesson(
  dir: string,
  input: LessonInput,
): Promise<StoredLesson> {
  // The operator route is for humans; agents leave lessons in their output.
  if (agentSession())
    throw new Error(
      'agent sessions cannot run mg lesson add; emit a LESSON: line or result.json lessons[] instead',
    );
  const home = dirname(dir);
  return withStartLock(home, async () => {
    const found = await serverStatus(home);
    if (found.status === 'unresponsive')
      throw new Error(unresponsiveMessage(home, found.state));
    if (found.status === 'running')
      return post<StoredLesson>(found.state, basename(dir), 'lessons', input);
    const mirror = createLedgerMirror();
    try {
      return addLessonWith(mirror, dir, { ...input });
    } finally {
      mirror.close();
    }
  });
}

/**
 * `mg lesson search`. The CLI never writes: a running server searches and
 * records the search; without one the ledger is opened read-only and the
 * search is not recorded.
 */
export async function findLessons(
  dir: string,
  query: string,
  limit?: number,
): Promise<{ lessons: LessonHit[]; recorded: boolean }> {
  const home = dirname(dir);
  // Agent sessions never use the operator token: they search read-only.
  const found = agentSession()
    ? ({ status: 'absent' } as const)
    : await serverStatus(home);
  if (found.status === 'unresponsive')
    throw new Error(unresponsiveMessage(home, found.state));
  if (found.status === 'running') {
    const { lessons } = await post<{ lessons: LessonHit[] }>(
      found.state,
      basename(dir),
      'lessons/search',
      { query, ...(limit === undefined ? {} : { limit }) },
    );
    return { lessons, recorded: true };
  }
  let ledger;
  try {
    ledger = openLedger(dir, { readOnly: true });
  } catch (error) {
    if (/^No ledger at /.test((error as Error).message)) {
      if (!lessonWords(query).size)
        throw new Error('The search query has no words');
      return { lessons: [], recorded: false };
    }
    throw error;
  }
  try {
    return {
      lessons: searchLessons(ledger.db, query, limitOf(limit)),
      recorded: false,
    };
  } finally {
    ledger.close();
  }
}
