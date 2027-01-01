import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { HarnessStatus } from '../server/harnessStatus.js';
import type {
  GraphMeta,
  GraphTemplate,
  Repo,
  TerminalSession,
} from '../core/types.js';
import { errorText, request } from './api.js';
import { Icon } from './Icon.js';

/** Start choice for an empty graph the agent plans; also a valid preset. */
export const PLAN = ':plan';
const EXISTING = ':existing';
const ARCHITECTURE = ':architecture';
const HARNESSES = ['claude', 'codex', 'opencode', 'shell'] as const;
type Harness = (typeof HARNESSES)[number];
const HARNESS_KEY = 'mg-session-harness';
// Built-ins that most sessions start from come first, in this order.
const FIRST = ['quick-task', 'bug-fix', 'feature'];

function storedHarness(): Harness {
  try {
    const value = localStorage.getItem(HARNESS_KEY);
    if (HARNESSES.includes(value as Harness)) return value as Harness;
  } catch {
    /* Storage is optional. */
  }
  return 'claude';
}
/** "2.1.351" or "not found"; empty while unknown, so nothing flickers. */
export function harnessNote(status?: HarnessStatus) {
  if (!status) return '';
  if (!status.found) return 'not found';
  return status.version ?? 'installed';
}
/** One line for harnesses that only run as swarm workers, e.g. Antigravity. */
export function workerOnlyNote(status: HarnessStatus) {
  const name = status.id === 'antigravity' ? 'Antigravity' : status.id;
  const state = status.found
    ? `${name} ${status.version ?? 'installed'}`
    : `${name} not found`;
  const role = status.reviewerOnly
    ? 'swarm reviewer only'
    : status.sandboxed
      ? 'swarm worker'
      : status.readOnlyEnforced
        ? 'swarm reviewer; implementing needs allowUnsandboxed in product.json'
        : 'swarm worker only with allowUnsandboxed in product.json';
  return `${state} · ${role}`;
}
/** Mirrors the server's worktree slug so the preview names the real folder. */
export function previewSlug(title: string) {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 48)
      .replace(/^-+|-+$/g, '') || 'work'
  );
}
/** Repo templates first (the team's own graphs), then product, then built-in. */
export function orderedTemplates(templates: GraphTemplate[]) {
  const group = (t: GraphTemplate) =>
    t.source.startsWith('Repo: ') ? 0 : t.source === 'Product' ? 1 : 2;
  const rank = (t: GraphTemplate) => {
    const i = FIRST.indexOf(t.id);
    return i === -1 ? FIRST.length : i;
  };
  return [...templates].sort(
    (a, b) =>
      group(a) - group(b) ||
      rank(a) - rank(b) ||
      a.title.localeCompare(b.title),
  );
}
/** "acme-tools · origin/main" for repo templates, else the source name. */
export function templateOrigin(t: GraphTemplate) {
  const name = t.source.startsWith('Repo: ') ? t.source.slice(6) : t.source;
  return t.revision ? `${name} · ${t.revision}` : name;
}

export function NewSession({
  productId,
  graphs,
  repos = [],
  start,
  template: initialTemplate,
  onCancel,
  onCreate,
}: {
  productId: string;
  graphs: GraphMeta[];
  repos?: Repo[];
  /** Opened from "Create architecture graph": offer and preselect it. */
  start?: 'architecture';
  /** Preselect this template, e.g. from the start page. */
  template?: string;
  onCancel: () => void;
  onCreate: (session: TerminalSession) => void;
}) {
  const [templates, setTemplates] = useState<GraphTemplate[]>([]);
  const architecture = start === 'architecture';
  const planning = initialTemplate === PLAN;
  const [choice, setChoice] = useState(
    architecture ? ARCHITECTURE : (initialTemplate ?? ''),
  );
  // Set once a start is picked (or preset to planning); loading templates must
  // not override it.
  const touched = useRef(architecture || planning);
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [graphId, setGraphId] = useState(graphs[0]?.id ?? '');
  const [repo, setRepo] = useState(repos[0]?.name ?? '');
  const [worktree, setWorktree] = useState(!architecture);
  const [loaded, setLoaded] = useState(false);
  const [harness, setHarness] = useState<Harness>(storedHarness);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [detected, setDetected] = useState<HarnessStatus[]>([]);
  const statusOf = (id: string) => detected.find((s) => s.id === id);
  const workerOnly = detected.filter((s) => !s.interactive && s.id !== 'fake');
  function choose(id: string, list = templates) {
    setChoice(id);
    const template = list.find((t) => t.id === id);
    setWorktree(
      template ? template.worktree : id !== EXISTING && id !== ARCHITECTURE,
    );
  }
  function pick(id: string) {
    touched.current = true;
    choose(id);
  }
  useEffect(() => {
    let cancelled = false;
    void request<GraphTemplate[]>(`/products/${productId}/templates`)
      .then((values) => {
        if (cancelled) return;
        const list = orderedTemplates(values);
        setTemplates(list);
        setLoaded(true);
        if (!touched.current)
          choose(
            list.some((t) => t.id === initialTemplate)
              ? initialTemplate!
              : (list[0]?.id ?? PLAN),
            list,
          );
      })
      .catch((error) => {
        if (!cancelled) {
          setLoaded(true);
          setError(errorText(error));
          if (!touched.current) choose(PLAN, []);
        }
      });
    return () => {
      cancelled = true;
    };
    // Load once per product; choose() only reads the fetched list.
  }, [productId]);
  // After the templates request, so that one is always issued first.
  useEffect(() => {
    let cancelled = false;
    // Advisory only: the session shell's PATH can differ from the server's.
    void request<HarnessStatus[]>('/harnesses')
      .then((values) => !cancelled && setDetected(values))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const template = templates.find((t) => t.id === choice);
  // A template choice must resolve before submitting, or it would silently
  // start a blank graph.
  const unresolved =
    ![PLAN, EXISTING, ARCHITECTURE].includes(choice) && !template;
  const repoName = repo || repos[0]?.name || 'repo';
  const slug = previewSlug(title.trim());
  const branch = `${template?.branchPrefix ?? 'work/'}${slug}`;
  const options = [
    ...(architecture
      ? [
          {
            id: ARCHITECTURE,
            title: 'Architecture graph',
            description:
              'The agent connects the existing work graphs into one product overview.',
            meta: ['graph-architecture skill'],
            icon: 'layers' as const,
            disabled: false,
          },
        ]
      : []),
    ...templates.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      meta: [
        templateOrigin(t),
        t.worktree ? `worktree · ${t.branchPrefix ?? 'work/'}` : 'no worktree',
      ],
      icon: 'graph' as const,
      disabled: false,
    })),
    {
      id: PLAN,
      title: 'Plan with the agent',
      description:
        'Start empty; the agent drafts the graph with you using the graph-create skill.',
      meta: ['New graph'],
      icon: 'agent' as const,
      disabled: false,
    },
    {
      id: EXISTING,
      title: 'Continue a graph',
      description: graphs.length
        ? 'Open a new terminal on a graph that already exists.'
        : 'No graphs yet in this product.',
      meta: [`${graphs.length} ${graphs.length === 1 ? 'graph' : 'graphs'}`],
      icon: 'link' as const,
      disabled: !graphs.length,
    },
  ];
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || busy || !choice || unresolved) return;
    setBusy(true);
    setError('');
    try {
      localStorage.setItem(HARNESS_KEY, harness);
    } catch {
      /* Storage is optional. */
    }
    try {
      onCreate(
        await request<TerminalSession>(`/products/${productId}/sessions`, {
          title: title.trim(),
          ...(goal.trim() ? { goal: goal.trim() } : {}),
          ...(choice === EXISTING
            ? { graphId }
            : choice === ARCHITECTURE
              ? { kind: 'architecture' }
              : template
                ? { templateId: template.id }
                : {}),
          ...(repo ? { repo } : {}),
          worktree,
          ...(harness === 'shell' ? {} : { harness }),
        }),
      );
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="modal-backdrop">
      <section
        className="modal session-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-session-title"
      >
        <header className="session-modal-head">
          <h2 id="new-session-title">New session</h2>
          <button
            type="button"
            className="quiet"
            aria-label="Close"
            onClick={onCancel}
            disabled={busy}
          >
            <Icon name="close" />
          </button>
        </header>
        <form onSubmit={(e) => void submit(e)}>
          <label className="session-field">
            What are you working on?
            <input
              name="title"
              autoFocus
              required
              placeholder="e.g. Login button crashes on Safari"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="session-field">
            <span>
              Details <small>optional · passed to the agent</small>
            </span>
            <textarea
              name="goal"
              rows={2}
              placeholder="Links, ticket, expected result…"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
            />
          </label>
          <fieldset className="session-starts">
            <legend>Start from</legend>
            {options.map((o) => (
              <label
                key={o.id}
                className={`start-card ${choice === o.id ? 'selected' : ''}`}
                aria-disabled={o.disabled || undefined}
              >
                <input
                  type="radio"
                  name="start"
                  value={o.id}
                  checked={choice === o.id}
                  disabled={o.disabled}
                  onChange={() => pick(o.id)}
                />
                <Icon name={o.icon} />
                <span className="start-copy">
                  <strong>{o.title}</strong>
                  <span>{o.description}</span>
                  <small>{o.meta.join(' · ')}</small>
                </span>
              </label>
            ))}
          </fieldset>
          {choice === EXISTING && (
            <label className="session-field">
              Graph
              <select
                name="graph"
                value={graphId}
                onChange={(e) => setGraphId(e.target.value)}
              >
                {graphs.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <fieldset className="session-workspace">
            <legend>Workspace</legend>
            {repos.length > 1 && (
              <label className="session-field">
                Repository
                <select
                  name="repo"
                  value={repo}
                  onChange={(e) => setRepo(e.target.value)}
                >
                  {repos.map((r) => (
                    <option key={r.name} value={r.name}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="session-switch">
              <label>
                <input
                  type="checkbox"
                  role="switch"
                  name="worktree"
                  aria-describedby="worktree-preview"
                  checked={worktree}
                  onChange={(e) => setWorktree(e.target.checked)}
                />
                <span className="switch-track" aria-hidden="true" />
                <strong>Create worktree</strong>
              </label>
              <small id="worktree-preview">
                {worktree ? (
                  <>
                    <Icon name="worktree" size={12} /> New branch{' '}
                    <code>{branch}</code> in{' '}
                    <code>
                      {repoName}/.worktrees/{slug}
                    </code>
                    {' (numbered -2, -3… if that name is taken)'}
                  </>
                ) : (
                  'Runs in the product folder, no new branch.'
                )}
              </small>
            </div>
          </fieldset>
          <fieldset className="session-agents">
            <legend>Agent</legend>
            <div className="segmented">
              {HARNESSES.map((h) => {
                const note = h === 'shell' ? '' : harnessNote(statusOf(h));
                const missing = statusOf(h)?.found === false;
                return (
                  <label
                    key={h}
                    className={`segment harness-${h} ${harness === h ? 'selected' : ''} ${missing ? 'missing' : ''}`}
                    title={
                      missing
                        ? `${h} was not found on the server's PATH; it may still start if your shell finds it.`
                        : undefined
                    }
                  >
                    <input
                      type="radio"
                      name="harness"
                      value={h}
                      checked={harness === h}
                      onChange={() => setHarness(h)}
                    />
                    {h === 'shell' ? 'Shell only' : h}
                    {note && <small className="segment-note">{note}</small>}
                  </label>
                );
              })}
            </div>
            {workerOnly.map((s) => (
              <small key={s.id} className="session-agent-note">
                {workerOnlyNote(s)}
              </small>
            ))}
          </fieldset>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions session-actions">
            <span className="hint" role="status">
              {busy
                ? 'Starting session…'
                : !loaded
                  ? 'Loading graphs…'
                  : harness === 'shell'
                    ? 'Opens a terminal; the graph instructions are sent when you start an agent there.'
                    : `Starts ${harness} with the graph ready.`}
            </span>
            <button type="button" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            <button
              type="submit"
              className="primary"
              disabled={busy || !title.trim() || !choice || unresolved}
            >
              Start session
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
