import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import type {
  DirectoryListing,
  ProductInput,
  ProductSummary,
} from '../core/types.js';
import { errorText, request, RequestError, slug } from './api.js';
import { Icon } from './Icon.js';
import { LogoMark } from './LogoMark.js';
import { FolderBrowser, type FolderChoice } from './FolderBrowser.js';
import { newRepositoryPath } from './repositoryPath.js';

type RepositoryDraft = ProductInput['repos'][number] & {
  parent?: string;
  check?: {
    path: string;
    mode: 'existing' | 'new';
    isGitRepo: boolean;
    exists: boolean;
    error?: string;
  };
};
type UpdateRepository = (
  index: number,
  patch: Partial<RepositoryDraft>,
) => void;

function RepositoryPathField({
  value,
  index,
  update,
}: {
  value: RepositoryDraft;
  index: number;
  update: UpdateRepository;
}) {
  const [browsing, setBrowsing] = useState(false);
  const { path, mode } = value;
  useEffect(() => {
    if (!path) return;
    let active = true;
    const timer = setTimeout(() => {
      request<DirectoryListing>(
        `/fs/dirs?path=${encodeURIComponent(path)}`,
      ).then(
        (listing) => {
          if (active)
            update(index, {
              check: { path, mode, isGitRepo: listing.isGitRepo, exists: true },
            });
        },
        (error) => {
          if (active)
            update(index, {
              check: {
                path,
                mode,
                isGitRepo: false,
                exists: false,
                error:
                  mode === 'new' &&
                  error instanceof RequestError &&
                  error.status === 404
                    ? undefined
                    : errorText(error),
              },
            });
        },
      );
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [path, mode, index, update]);
  function choose(folder: FolderChoice) {
    if (mode === 'new') {
      update(index, {
        parent: folder.path,
        path: newRepositoryPath(folder.path, value.name),
      });
    } else {
      update(index, {
        path: folder.path,
        name: value.name || slug(folder.name),
        check: {
          path: folder.path,
          mode,
          exists: true,
          isGitRepo: folder.isGitRepo,
        },
      });
    }
    setBrowsing(false);
  }
  const check =
    value.check?.path === path && value.check.mode === mode
      ? value.check
      : undefined;
  const warning =
    mode === 'existing' && check && !check.isGitRepo
      ? (check.error ??
        'This folder is not a git repository. Choose a repository root to continue.')
      : mode === 'new' && check?.error
        ? `Cannot use this folder: ${check.error}`
        : mode === 'new' && check?.exists && (!value.parent || value.name)
          ? 'This folder already exists. Creating a new repository requires an absent or empty folder.'
          : '';
  return (
    <>
      <label htmlFor={`repo-path-${index}`}>Absolute local path</label>
      <div className="repository-path-input">
        <input
          id={`repo-path-${index}`}
          required
          value={path}
          placeholder="/path/to/repository"
          aria-describedby={`repo-path-hint-${index}`}
          onChange={(event) =>
            update(index, { path: event.target.value, parent: undefined })
          }
        />
        <button type="button" onClick={() => setBrowsing(true)}>
          <Icon name="folder" /> Browse…
        </button>
      </div>
      <div id={`repo-path-hint-${index}`}>
        {mode === 'new' && (
          <p className="hint">
            Browse to choose the parent folder. The short name sets the new
            folder name until you edit the path.
          </p>
        )}
        {mode === 'existing' && path && !check && (
          <p className="hint" role="status">
            Checking folder…
          </p>
        )}
        {warning && (
          <p className="repository-warning" role="status">
            {warning}
          </p>
        )}
      </div>
      {browsing && (
        <FolderBrowser
          initialPath={mode === 'new' ? value.parent : path || undefined}
          parentOnly={mode === 'new'}
          onChoose={choose}
          onClose={() => setBrowsing(false)}
        />
      )}
    </>
  );
}

const rulesTemplate =
  '# Product rules\n\n- Keep changes small and focused.\n- A different agent reviews each change.\n- Ask for human approval before irreversible actions.\n';
export function Wizard({
  onCreate,
  onCancel,
  themeControl,
}: {
  themeControl: ReactNode;
  onCreate: (id: string) => void;
  onCancel: () => void;
}) {
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [pattern, setPattern] = useState<ProductInput['pattern']>('monorepo');
  const [repos, setRepos] = useState<RepositoryDraft[]>([
    { name: '', path: '', mode: 'existing' },
  ]);
  const [rules, setRules] = useState(rulesTemplate);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const id = slug(name);
  const repo = useCallback<UpdateRepository>((index, patch) => {
    setRepos((current) =>
      current.map((value, i) => {
        if (i !== index) return value;
        const next = { ...value, ...patch };
        if (patch.mode !== undefined && patch.mode !== value.mode)
          next.parent = undefined;
        if (patch.name !== undefined && next.mode === 'new' && next.parent)
          next.path = newRepositoryPath(next.parent, next.name);
        return next;
      }),
    );
  }, []);
  const invalidRepos = repos.some(
    (value) =>
      value.mode === 'existing' &&
      (value.check?.path !== value.path ||
        value.check.mode !== value.mode ||
        !value.check.isGitRepo),
  );
  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (step === 0 && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) {
      setError('Use a name that gives a folder id starting with a letter.');
      return;
    }
    if (step < 2) {
      if (step === 1 && invalidRepos) return;
      setStep(step + 1);
      return;
    }
    setBusy(true);
    try {
      const product = await request<ProductSummary>('/products', {
        id,
        name,
        pattern,
        repos: repos.map(({ name, path, mode }) => ({ name, path, mode })),
        rules,
      });
      onCreate(product.id);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="entry narrow wizard">
      <div className="entry-topbar">
        <span className="entry-brand">
          <span className="brand-mark">
            <LogoMark size={22} />
          </span>
          MetaEngineer Graph
        </span>
        {themeControl}
      </div>
      <button className="quiet" onClick={onCancel}>
        <Icon name="back" /> Products
      </button>
      <p className="eyebrow">New product · {step + 1} of 3</p>
      <h1>
        {
          [
            'Give your product a home',
            'Connect your repositories',
            'Set the ground rules',
          ][step]
        }
      </h1>
      <ol className="wizard-steps" aria-label="Product setup progress">
        {['Product', 'Repositories', 'Rules'].map((label, index) => (
          <li key={label} aria-current={step === index ? 'step' : undefined}>
            <span>
              {index < step ? <Icon name="check" size={14} /> : index + 1}
            </span>
            {label}
          </li>
        ))}
      </ol>
      <form onSubmit={submit}>
        {step === 0 && (
          <>
            <label>
              Name
              <input
                autoFocus
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="My product"
              />
            </label>
            <p className="hint">Folder: {id || 'my-product'}</p>
            <label>
              Pattern
              <select
                value={pattern}
                onChange={(e) => {
                  const p = e.target.value as ProductInput['pattern'];
                  setPattern(p);
                  if (p === 'monorepo') setRepos(repos.slice(0, 1));
                }}
              >
                <option value="monorepo">Monorepo · one repository</option>
                <option value="multirepo">
                  Multirepo · one or more repositories
                </option>
              </select>
            </label>
          </>
        )}
        {step === 1 && (
          <>
            <p className="muted">
              Link an existing git repository or initialize a new one.
            </p>
            {repos.map((r, i) => (
              <fieldset key={i}>
                <legend>Repository {i + 1}</legend>
                <label>
                  Short name
                  <input
                    autoFocus={i === 0}
                    required
                    pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
                    value={r.name}
                    placeholder="web"
                    onChange={(e) => repo(i, { name: e.target.value })}
                  />
                </label>
                <label>
                  Source
                  <select
                    value={r.mode}
                    onChange={(e) =>
                      repo(i, { mode: e.target.value as 'new' | 'existing' })
                    }
                  >
                    <option value="existing">
                      Add existing git repository
                    </option>
                    <option value="new">Create new · git init</option>
                  </select>
                </label>
                <RepositoryPathField value={r} index={i} update={repo} />
                {pattern === 'multirepo' && repos.length > 1 && (
                  <button
                    type="button"
                    className="quiet"
                    onClick={() =>
                      setRepos(repos.filter((_, index) => index !== i))
                    }
                  >
                    Remove repository
                  </button>
                )}
              </fieldset>
            ))}
            {pattern === 'multirepo' && (
              <button
                type="button"
                onClick={() =>
                  setRepos([...repos, { name: '', path: '', mode: 'existing' }])
                }
              >
                <Icon name="plus" /> Add repository
              </button>
            )}
          </>
        )}
        {step === 2 && (
          <>
            <p className="muted">
              Conventions, constraints, and review policy. Agents read these
              rules in AGENTS.md.
            </p>
            <label>
              Rules (Markdown)
              <textarea
                autoFocus
                rows={10}
                value={rules}
                onChange={(e) => setRules(e.target.value)}
              />
            </label>
          </>
        )}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div className="form-actions">
          {step > 0 && (
            <button
              type="button"
              onClick={() => {
                setError('');
                setStep(step - 1);
              }}
            >
              Back
            </button>
          )}
          <button
            className="primary"
            disabled={busy || (step === 1 && invalidRepos)}
            type="submit"
          >
            {busy ? 'Creating…' : step === 2 ? 'Create product' : 'Continue'}
          </button>
        </div>
      </form>
    </main>
  );
}
