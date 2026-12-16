import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import type { FileContent, FileEntry, FileListing } from '../../core/types.js';
import { errorText, request, RequestError } from '../api.js';
import { Icon } from '../Icon.js';
import { FileNavigation } from './FileLinks.js';
import { resolveFileLink } from './links.js';
import { renderMarkdown } from './markdown.js';

export interface FileRequest {
  paths: string[];
  serial: number;
}
export function SourceView({ source }: { source: string }) {
  return (
    <pre className="file-source" aria-label="File source">
      <code>
        {source.split('\n').map((line, index) => (
          <span className="source-line" key={index}>
            <span className="line-number" aria-hidden="true">
              {index + 1}
            </span>
            <span>{line || '\u200b'}</span>
          </span>
        ))}
      </code>
    </pre>
  );
}
const ZOOM_KEY = 'mg-file-zoom';
const ZOOM_MIN = 0.8;
const ZOOM_MAX = 2;
export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value)) * 10) / 10;
}
function storedZoom(): number {
  try {
    return clampZoom(Number(localStorage.getItem(ZOOM_KEY) ?? 1));
  } catch {
    return 1;
  }
}
function useFileZoom() {
  const [zoom, setZoomState] = useState(storedZoom);
  function setZoom(next: number) {
    const value = clampZoom(next);
    setZoomState(value);
    try {
      localStorage.setItem(ZOOM_KEY, String(value));
    } catch {
      // Zoom is a per-viewer convenience; it still works without storage.
    }
  }
  return [zoom, setZoom] as const;
}
export function FileViewer({
  file,
  onLink,
}: {
  file: FileContent;
  onLink: (href: string) => void;
}) {
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered');
  const [zoom, setZoom] = useFileZoom();
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    // Ctrl/Cmd + wheel (and trackpad pinch) zooms the file, not the page.
    function onWheel(event: WheelEvent) {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom(zoomRef.current + (event.deltaY < 0 ? 0.1 : -0.1));
    }
    body.addEventListener('wheel', onWheel, { passive: false });
    return () => body.removeEventListener('wheel', onWheel);
  });
  const markdown = /\.(md|markdown)$/i.test(file.path) && file.kind === 'text';
  const html = useMemo(
    () => (markdown ? renderMarkdown(file.content ?? '') : ''),
    [markdown, file.content],
  );
  function followLink(event: MouseEvent<HTMLElement>) {
    const link = (event.target as Element).closest('a');
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute('href');
    if (href?.startsWith('#')) {
      // Scroll within this sheet, rather than navigating the application.
      let id: string;
      try {
        id = decodeURIComponent(href.slice(1));
      } catch {
        return;
      }
      const heading = [
        ...event.currentTarget.querySelectorAll('h1,h2,h3,h4,h5,h6'),
      ].find(
        (node) =>
          (node.textContent ?? '')
            .toLowerCase()
            .replace(/[^\w\s-]/g, '')
            .replace(/\s+/g, '-') === id,
      );
      heading?.scrollIntoView({ block: 'nearest' });
    } else if (href) onLink(href);
  }
  return (
    <>
      <header className="file-header">
        <div className="file-path" title={file.path}>
          {file.path}
        </div>
        <div className="file-meta">
          <span>{file.size.toLocaleString()} bytes</span>
          <time dateTime={file.modifiedAt}>
            {new Date(file.modifiedAt).toLocaleString()}
          </time>
          <span className="file-live">
            <i /> Live
          </span>
        </div>
        <div className="file-tools">
          {markdown && (
            <div className="file-mode" role="group" aria-label="Markdown view">
              <button
                aria-pressed={mode === 'rendered'}
                onClick={() => setMode('rendered')}
              >
                Rendered
              </button>
              <button
                aria-pressed={mode === 'source'}
                onClick={() => setMode('source')}
              >
                Source
              </button>
            </div>
          )}
          {file.kind === 'text' && (
            <div className="file-zoom" role="group" aria-label="Text size">
              <button
                aria-label="Smaller text"
                title="Smaller text (Ctrl/⌘ + scroll)"
                disabled={zoom <= ZOOM_MIN}
                onClick={() => setZoom(zoom - 0.1)}
              >
                −
              </button>
              <button
                className="file-zoom-value"
                aria-label="Reset text size"
                title="Reset to 100%"
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                aria-label="Larger text"
                title="Larger text (Ctrl/⌘ + scroll)"
                disabled={zoom >= ZOOM_MAX}
                onClick={() => setZoom(zoom + 0.1)}
              >
                +
              </button>
            </div>
          )}
        </div>
      </header>
      <div className="file-body" ref={bodyRef}>
        <div className="file-zoomed" style={{ zoom }}>
          {file.kind === 'binary' ? (
            <p className="file-notice" role="status">
              Binary file — preview unavailable.
            </p>
          ) : file.kind === 'too_large' ? (
            <p className="file-notice" role="status">
              This file exceeds the 1 MB preview limit.
            </p>
          ) : markdown && mode === 'rendered' ? (
            <article
              className="file-markdown"
              onClick={followLink}
              onAuxClick={(event) => {
                if (event.button === 1) followLink(event);
              }}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : (
            <SourceView source={file.content ?? ''} />
          )}
        </div>
      </div>
    </>
  );
}
export function Files({
  productId,
  visible,
  socket,
  opening,
  onOpened,
}: {
  productId: string;
  visible: boolean;
  socket: WebSocket | null;
  opening: FileRequest | null;
  onOpened: () => void;
}) {
  const navigation = useContext(FileNavigation);
  const [directories, setDirectories] = useState<Record<string, FileEntry[]>>(
    {},
  );
  const [expanded, setExpanded] = useState(new Set(['']));
  const [filter, setFilter] = useState('');
  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);
  const base = `/products/${productId}/files`;
  async function directory(path: string) {
    try {
      const listing = await request<FileListing>(
        `${base}?path=${encodeURIComponent(path)}`,
      );
      setDirectories((current) => ({ ...current, [path]: listing.entries }));
    } catch (error) {
      setError(errorText(error));
    }
  }
  useEffect(() => {
    if (visible && !directories['']) void directory('');
  }, [visible]);
  useEffect(() => {
    if (!opening) return;
    const current = ++sequence.current;
    setLoading(true);
    setError('');
    setFile(null);
    void (async () => {
      let lastError: unknown;
      for (const path of opening.paths) {
        try {
          const next = await request<FileContent>(
            `${base}/content?path=${encodeURIComponent(path)}`,
          );
          if (current !== sequence.current) return;
          setFile(next);
          onOpened();
          if (!path.startsWith('/')) {
            const pieces = path.split('/');
            pieces.pop();
            const ancestors = [
              '',
              ...pieces.map((_, index) => pieces.slice(0, index + 1).join('/')),
            ];
            setExpanded((current) => new Set([...current, ...ancestors]));
            for (const ancestor of ancestors) void directory(ancestor);
          }
          return;
        } catch (error) {
          lastError = error;
          if (!(error instanceof RequestError) || error.status !== 404) break;
        }
      }
      if (current === sequence.current) setError(errorText(lastError));
    })().finally(() => {
      if (current === sequence.current) setLoading(false);
    });
    return () => {
      sequence.current++;
    };
  }, [opening]);
  useEffect(() => {
    if (!socket || socket.readyState !== WebSocket.OPEN || !visible || !file)
      return;
    let active = true,
      revision = 0;
    const path = file.path;
    const refresh = () => {
      const current = ++revision;
      void request<FileContent>(
        `${base}/content?path=${encodeURIComponent(path)}`,
      )
        .then((next) => {
          if (active && current === revision) {
            setFile(next);
            setError('');
          }
        })
        .catch((error) => {
          if (active && current === revision) {
            setError(errorText(error));
            setFile((current) =>
              current ? { ...current, content: undefined } : null,
            );
          }
        });
    };
    const listener = (event: MessageEvent) => {
      const data = JSON.parse(String(event.data));
      if (
        data.type === 'file-changed' &&
        data.product === productId &&
        data.path === path
      )
        refresh();
      if (data.type === 'file-watching' && data.path === path) refresh(); // Closes the fetch/subscribe race, also on reconnect.
    };
    socket.addEventListener('message', listener);
    socket.send(JSON.stringify({ type: 'watch-file', path }));
    return () => {
      active = false;
      socket.removeEventListener('message', listener);
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: 'watch-file', path: null }));
    };
  }, [socket, visible, file?.path, productId]);
  const query = filter.trim().toLowerCase();
  function tree(path: string, depth = 0) {
    return (directories[path] ?? [])
      .filter(
        (entry) =>
          entry.kind === 'directory' ||
          !query ||
          entry.path.toLowerCase().includes(query),
      )
      .map((entry) => (
        <div key={entry.path}>
          <button
            className={`file-tree-row ${file?.path === entry.path ? 'selected' : ''}`}
            style={{ paddingLeft: 12 + depth * 14 }}
            aria-expanded={
              entry.kind === 'directory' ? expanded.has(entry.path) : undefined
            }
            aria-current={file?.path === entry.path ? 'true' : undefined}
            title={entry.path}
            onClick={() => {
              if (entry.kind === 'file') navigation?.open([entry.path]);
              else {
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(entry.path)) next.delete(entry.path);
                  else next.add(entry.path);
                  return next;
                });
                if (!directories[entry.path]) void directory(entry.path);
              }
            }}
          >
            <span className="tree-chevron">
              {entry.kind === 'directory'
                ? expanded.has(entry.path)
                  ? '⌄'
                  : '›'
                : ''}
            </span>
            <Icon
              name={entry.kind === 'directory' ? 'folder' : 'file'}
              size={14}
            />
            <span>{entry.name}</span>
          </button>
          {entry.kind === 'directory' &&
            expanded.has(entry.path) &&
            tree(entry.path, depth + 1)}
        </div>
      ));
  }
  return (
    <div className="files-workspace">
      <section className="file-browser" aria-label="Product files">
        <div className="file-browser-heading">
          <span className="eyebrow">Product files</span>
          <button
            title="Refresh file tree"
            aria-label="Refresh file tree"
            onClick={() => {
              for (const path of expanded) void directory(path);
            }}
          >
            ↻
          </button>
        </div>
        <input
          aria-label="Filter files"
          placeholder="Filter files…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <nav className="file-tree" aria-label="File tree">
          {tree('')}
          {!directories[''] && <p className="hint">Loading files…</p>}
        </nav>
        {query && (
          <p className="tree-hint">
            Filtering loaded files. Expand folders to explore.
          </p>
        )}
      </section>
      <section
        className="file-viewer"
        aria-label="File viewer"
        aria-busy={loading}
      >
        {error && (
          <p className="error file-notice" role="alert">
            {error}
          </p>
        )}
        {loading ? (
          <p className="file-notice" role="status">
            Loading file…
          </p>
        ) : file ? (
          <FileViewer
            file={file}
            onLink={(href) => {
              const target = resolveFileLink(
                href,
                navigation?.repos,
                file.path,
              );
              if (target?.kind === 'external')
                window.open(target.href, '_blank', 'noopener,noreferrer');
              else if (target?.kind === 'file') navigation?.open(target.paths);
            }}
          />
        ) : (
          !error && (
            <div className="file-empty">
              <Icon name="file" size={32} />
              <h3>A closer look at the work</h3>
              <p>Choose a file, or open a path from a step’s evidence.</p>
              <small>Read-only · Live updates</small>
            </div>
          )
        )}
      </section>
    </div>
  );
}
