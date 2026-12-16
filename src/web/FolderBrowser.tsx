import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { DirectoryListing } from '../core/types.js';
import { errorText, request } from './api.js';
import { Icon } from './Icon.js';

export type FolderChoice = { name: string; path: string; isGitRepo: boolean };

export function FolderBrowser({
  initialPath,
  parentOnly,
  onChoose,
  onClose,
}: {
  initialPath?: string;
  parentOnly: boolean;
  onChoose: (folder: FolderChoice) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const filterInput = useRef<HTMLInputElement>(null);
  const [location, setLocation] = useState({ path: initialPath });
  const [listing, setListing] = useState<DirectoryListing>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [highlighted, setHighlighted] = useState(-1);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    filterInput.current?.focus();
    return () => element.close();
  }, []);
  useEffect(() => {
    let active = true;
    request<DirectoryListing>(
      `/fs/dirs${location.path === undefined ? '' : `?path=${encodeURIComponent(location.path)}`}`,
    ).then(
      (value) => {
        if (active) {
          setListing(value);
          setLoading(false);
        }
      },
      (error) => {
        if (active) {
          setError(errorText(error));
          setLoading(false);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [location]);
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [highlighted]);

  const entries = (listing?.entries ?? []).filter((entry) =>
    entry.name.toLowerCase().includes(filter.toLowerCase()),
  );
  const selected =
    entries[highlighted] ??
    (listing && {
      name: listing.path.split(/[/\\]/).filter(Boolean).at(-1) ?? '',
      path: listing.path,
      isGitRepo: listing.isGitRepo,
    });
  function navigate(path?: string) {
    filterInput.current?.focus();
    setLoading(true);
    setError('');
    setFilter('');
    setHighlighted(-1);
    setLocation({ path });
  }
  function keyboard(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    const target = event.target as HTMLElement;
    const browsing =
      target.tagName === 'INPUT' || list.current?.contains(target);
    if (browsing && event.key === 'Enter') {
      event.preventDefault();
      if (!loading && !error && entries[highlighted])
        navigate(entries[highlighted].path);
      return;
    }
    if (loading || error) return;
    if (event.key === 'Backspace' && !filter && listing?.parent) {
      event.preventDefault();
      navigate(listing.parent);
    } else if (
      browsing &&
      entries.length &&
      (event.key === 'ArrowDown' || event.key === 'ArrowUp')
    ) {
      event.preventDefault();
      const next = Math.max(
        0,
        Math.min(
          entries.length - 1,
          highlighted + (event.key === 'ArrowDown' ? 1 : -1),
        ),
      );
      setHighlighted(next);
      if (list.current?.contains(target)) {
        const options =
          list.current.querySelectorAll<HTMLButtonElement>('[role="option"]');
        options[next]?.focus();
      }
    }
  }
  // Preserve the filesystem root in each breadcrumb, including Windows drives.
  const path = listing?.path ?? '';
  const root =
    /^[A-Za-z]:[/\\]|^\\\\[^\\]+\\[^\\]+\\?|^\//.exec(path)?.[0] ?? '';
  const separator = path.includes('\\') ? '\\' : '/';
  const segments = path.slice(root.length).split(/[/\\]/).filter(Boolean);
  const breadcrumbs = [
    { name: root, path: root },
    ...segments.map((name, index) => ({
      name,
      path: `${root}${segments.slice(0, index + 1).join(separator)}`,
    })),
  ];

  return (
    <dialog
      ref={dialog}
      className="modal folder-browser"
      aria-labelledby="folder-browser-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={keyboard}
    >
      <div className="folder-browser-heading">
        <h2 id="folder-browser-title">
          {parentOnly ? 'Choose a parent folder' : 'Choose a repository'}
        </h2>
        <button
          type="button"
          aria-label="Close folder browser"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="folder-browser-tools">
        <button type="button" onClick={() => navigate(listing?.home)}>
          Home
        </button>
        <button
          type="button"
          disabled={!listing?.parent || loading}
          onClick={() => navigate(listing!.parent!)}
        >
          Up
        </button>
      </div>
      <nav className="folder-breadcrumbs" aria-label="Folder path">
        {path &&
          breadcrumbs.map((crumb, index) => (
            <button
              type="button"
              key={crumb.path}
              onClick={() => navigate(crumb.path)}
              aria-current={
                index === breadcrumbs.length - 1 ? 'location' : undefined
              }
            >
              {crumb.name}
            </button>
          ))}
      </nav>
      <label className="sr-only" htmlFor="folder-filter">
        Filter folders
      </label>
      <input
        ref={filterInput}
        id="folder-filter"
        autoFocus
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls="folder-options"
        aria-activedescendant={
          !loading && !error && entries[highlighted]
            ? `folder-option-${highlighted}`
            : undefined
        }
        placeholder="Filter folders…"
        value={filter}
        onChange={(event) => {
          setFilter(event.target.value);
          setHighlighted(0);
        }}
      />
      <p className="hint" id="folder-browser-help">
        Select a folder to choose it. Double-click or press Enter to open it.
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div
        ref={list}
        id="folder-options"
        className="folder-list"
        role="listbox"
        aria-label="Folders"
        aria-describedby="folder-browser-help"
        aria-busy={loading}
      >
        {loading ? (
          <p role="status" className="muted">
            Loading folders…
          </p>
        ) : (
          !error &&
          (entries.length ? (
            entries.map((entry, index) => (
              <button
                id={`folder-option-${index}`}
                type="button"
                role="option"
                aria-selected={index === highlighted}
                tabIndex={index === Math.max(0, highlighted) ? 0 : -1}
                key={entry.name}
                onFocus={() => setHighlighted(index)}
                onClick={() => setHighlighted(index)}
                onDoubleClick={() => navigate(entry.path)}
              >
                <Icon name="folder" />
                <span className="folder-name">{entry.name}</span>
                {entry.isSymlink && (
                  <span className="muted" title={`Resolves to ${entry.path}`}>
                    symlink
                  </span>
                )}
                {entry.isGitRepo && <span className="git-badge">git</span>}
              </button>
            ))
          ) : (
            <p className="muted">
              {filter ? 'No matching folders.' : 'No folders here.'}
            </p>
          ))
        )}
      </div>
      {listing?.truncated && (
        <p className="hint">
          Showing the first 500 folders. More folders exist in this directory.
        </p>
      )}
      <div className="folder-browser-footer">
        <span className="folder-selected" title={selected?.path}>
          {selected?.path ?? location.path ?? 'Home'}
        </span>
        <button
          type="button"
          className="primary"
          disabled={loading || !!error || !selected}
          onClick={() => selected && onChoose(selected)}
        >
          Choose this folder
        </button>
      </div>
    </dialog>
  );
}
