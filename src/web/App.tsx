import type { WorkView } from '../server/api.js';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type {
  Decision,
  Graph,
  GraphMeta,
  GraphTemplate,
  Product,
  ProductSummary,
  TerminalSession,
  SessionWithActivity,
  HostInfo,
} from '../core/types.js';
import { errorText, request, startGraph, token } from './api.js';
import { Canvas } from './Canvas.js';
import {
  RAIL_DEFAULT,
  WorkspaceRail,
  clampRail,
} from './rail/WorkspaceRail.js';
import { NewSession, orderedTemplates } from './NewSession.js';
import { Inspector } from './Inspector.js';
import {
  closedSessions,
  graphSession,
  resolveSelection,
} from './sessionSelection.js';
import { Sessions } from './Sessions.js';
import { DeleteSession } from './DeleteSession.js';
import { DeleteGraph } from './DeleteGraph.js';
import { Wizard } from './Wizard.js';
import { useTheme } from './theme.js';
import { HostStatus, ThemeSwitch } from './HeaderControls.js';
import { MasterPairing } from './MasterPairing.js';
import { Icon } from './Icon.js';
import { LogoMark } from './LogoMark.js';

import { Files, type FileRequest } from './files/Files.js';
import { FileNavigation } from './files/FileLinks.js';
import { useSheetWidth } from './files/sheet.js';

type ProductView = {
  product: Product;
  graphs: GraphMeta[];
  current: string | null;
};
export function App() {
  const { mode, theme, changeMode } = useTheme();
  const themeControl = <ThemeSwitch mode={mode} onChange={changeMode} />;
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [products, setProducts] = useState<ProductSummary[]>([]);
  const [productId, setProductId] = useState<string | null>(
    sessionStorage.getItem('mg-product'),
  );
  const [wizard, setWizard] = useState(false);
  const [product, setProduct] = useState<Product | null>(null);
  const [graphs, setGraphs] = useState<GraphMeta[]>([]);
  const [graph, setGraph] = useState<Graph | null>(null);
  const [graphId, setGraphId] = useState<string | null>(startGraph);
  const [sessions, setSessions] = useState<SessionWithActivity[]>([]);
  const [deleting, setDeleting] = useState<TerminalSession | null>(null);
  const [deletingGraph, setDeletingGraph] = useState<GraphMeta | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [terminalGraph, setTerminalGraph] = useState<Graph | null>(null);
  const terminalGraphId = sessions.find((s) => s.id === sessionId)?.graphId;
  const activeSession = useRef(sessionId);
  activeSession.current = sessionId;
  const [selected, setSelected] = useState<string | null>(null);
  const [pane, setPane] = useState<'graph' | 'terminal' | 'files'>('graph');
  const sheet = useSheetWidth();
  const resizeStart = useRef({ x: 0, width: 0 });
  const [fileRequest, setFileRequest] = useState<FileRequest | null>(null);
  const [newTerminal, setNewTerminal] = useState<
    false | 'work' | 'architecture'
  >(false);
  // Template preselected when a session is started from the start page.
  const [presetTemplate, setPresetTemplate] = useState<string | undefined>();
  const [startTemplates, setStartTemplates] = useState<GraphTemplate[]>([]);
  const noGraphs = product !== null && graphs.length === 0;
  useEffect(() => {
    // Never show another product's templates, even if this request fails.
    setStartTemplates([]);
    if (!productId || !noGraphs) return;
    let cancelled = false;
    void request<GraphTemplate[]>(`/products/${productId}/templates`)
      .then((list) => {
        if (!cancelled) setStartTemplates(orderedTemplates(list));
      })
      .catch(() => {
        /* The start page falls back to a single New session button. */
      });
    return () => {
      cancelled = true;
    };
  }, [productId, noGraphs]);
  function startSession(template?: string) {
    setPresetTemplate(template);
    setPane('terminal');
    setNewTerminal('work');
  }
  const [railWidth, setRailWidth] = useState(() => {
    try {
      const stored = Number(localStorage.getItem('mg-rail-width'));
      return stored ? clampRail(stored) : RAIL_DEFAULT;
    } catch {
      return RAIL_DEFAULT;
    }
  });
  function resizeRail(width: number) {
    setRailWidth(width);
    try {
      localStorage.setItem('mg-rail-width', String(width));
    } catch {
      /* Storage is optional. */
    }
  }
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try {
      return localStorage.getItem('mg-rail-collapsed') === 'true';
    } catch {
      return false;
    }
  });
  const [revision, setRevision] = useState(0);
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const graphPath =
    productId && graphId
      ? `/products/${productId}/graphs/${graphId}`
      : undefined;
  const [workState, setWorkState] = useState<{
    path: string;
    data: WorkView;
  }>();
  const workView =
    workState && workState.path === graphPath ? workState.data : undefined;

  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [installingExample, setInstallingExample] = useState(false);
  useEffect(() => {
    if (!token || !graphPath) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    // A failed revision refresh must not cancel polling of known live work.
    let live =
      !!workView &&
      (workView.autonomy.on ||
        workView.work.some(
          (row) => row.result === 'queued' || row.result === 'running',
        ));
    async function refreshWork() {
      try {
        const data = await request<WorkView>(`${graphPath}/work`);
        if (cancelled) return;
        failures = 0;
        setWorkState({ path: graphPath!, data });
        live =
          data.autonomy.on ||
          data.work.some(
            (row) => row.result === 'queued' || row.result === 'running',
          );
      } catch (error) {
        failures++;
        if (!cancelled) setError(errorText(error));
      }
      // Retry transient failures even before the first live/idle state is known.
      if (!cancelled && (live || (failures > 0 && failures <= 3)))
        timer = setTimeout(() => void refreshWork(), 3000);
    }
    void refreshWork();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [graphPath, revision]);
  const workControls = {
    workView: graph?.id === graphId ? workView : undefined,
    graphPath,
    onWorkChange: () => setRevision((r) => r + 1),
  };

  async function openExample() {
    setInstallingExample(true);
    setError('');
    try {
      const installed = await request<ProductSummary>(
        '/examples/bike-shop',
        {},
      );
      openProduct(installed.id);
      setRevision((r) => r + 1);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setInstallingExample(false);
    }
  }
  useEffect(() => {
    if (!socket) return;
    let cancelled = false;
    void request<HostInfo>('/info')
      .then((info) => {
        if (!cancelled) setHostInfo(info);
      })
      .catch(() => {
        /* Retry when the socket reconnects. */
      });
    return () => {
      cancelled = true;
    };
  }, [socket]);
  function openProduct(id: string | null) {
    setProductId(id);
    setSelected(null);
    setGraph(null);
    setTerminalGraph(null);
    setGraphId(null);
    setSessionId(null);
    setSessions([]);
    setProduct(null);
    setPane('graph');
    setFileRequest(null);
    setNewTerminal(false);
    if (id) sessionStorage.setItem('mg-product', id);
    else sessionStorage.removeItem('mg-product');
  }
  useEffect(() => {
    if (!token) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let ws: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    function connect() {
      const url = new URL('/ws', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('token', token);
      if (productId) url.searchParams.set('product', productId);
      ws = new WebSocket(url);
      ws.onopen = () => {
        if (!cancelled) {
          setSocket(ws);
          setRevision((r) => r + 1);
        }
      };
      ws.onmessage = (event) => {
        const message = JSON.parse(String(event.data));
        if (message.type === 'changed') setRevision((r) => r + 1);
      };
      ws.onclose = () => {
        if (!cancelled) {
          setSocket(null);
          retry = setTimeout(connect, 1000);
        }
      };
      ws.onerror = () => ws.close();
    }
    connect();
    return () => {
      cancelled = true;
      clearTimeout(retry);
      ws.close();
      setSocket(null);
    };
  }, [productId]);
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    void request<ProductSummary[]>('/products')
      .then((list) => {
        if (!cancelled) {
          setProducts(list);
          setLoading(false);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setError(errorText(error));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [revision]);
  useEffect(() => {
    if (!productId || !token) return;
    let cancelled = false;
    void (async () => {
      const view = await request<ProductView>(`/products/${productId}`);
      // Another tab may have archived the selected graph.
      const active = view.graphs.filter((g) => !g.archivedAt);
      const nextId =
        graphId && active.some((g) => g.id === graphId)
          ? graphId
          : view.current;
      const [nextGraph, nextSessions] = await Promise.all([
        nextId
          ? request<Graph>(`/products/${productId}/graphs/${nextId}`)
          : Promise.resolve(null),
        request<SessionWithActivity[]>(`/products/${productId}/sessions`),
      ]);
      if (cancelled) return;
      setProduct(view.product);
      setGraphs(view.graphs);
      setGraph(nextGraph);
      setSessions(nextSessions);
      const selection = resolveSelection(
        active,
        view.current,
        graphId,
        activeSession.current,
        nextSessions,
        closedSessions(productId),
      );
      setGraphId(selection.graphId);
      setSessionId(selection.sessionId);
      setError('');
    })().catch((error) => {
      if (!cancelled) setError(errorText(error));
    });
    return () => {
      cancelled = true;
    };
  }, [productId, revision, graphId]);
  useEffect(() => {
    setSelected(null);
  }, [graph?.id]);
  useEffect(() => {
    if (!productId || !terminalGraphId || !token) return;
    let cancelled = false;
    void request<Graph>(`/products/${productId}/graphs/${terminalGraphId}`)
      .then((next) => {
        if (!cancelled) setTerminalGraph(next);
      })
      .catch((error) => {
        if (!cancelled) {
          setTerminalGraph(null);
          setError(errorText(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [productId, terminalGraphId, revision]);
  async function openGraph(id: string) {
    try {
      await request(`/products/${productId}/current`, { id });
      setGraphId(id);
      setSessionId(
        graphSession(sessions, id, closedSessions(productId!))?.id ?? null,
      );
      setSelected(null);
      setRevision((r) => r + 1);
    } catch (error) {
      setError(errorText(error));
    }
  }
  function selectSession(session: TerminalSession) {
    setSessionId(session.id);
    setGraphId(session.graphId);
    setSelected(null);
    setPane('terminal');
  }
  async function decide(
    decisionGraphId: string,
    node: string,
    decision: Decision['decision'],
    comment: string,
  ) {
    const result = await request<{ notified?: string[] }>(
      `/products/${productId}/graphs/${decisionGraphId}/nodes/${node}/decision`,
      { decision, ...(comment ? { comment } : {}) },
    );
    setRevision((r) => r + 1);
    return { notified: result.notified ?? [] };
  }
  const hiddenSessions = productId ? closedSessions(productId) : [];
  const visibleSessions = sessions.filter(
    (s) => !hiddenSessions.includes(s.id) && !s.archivedAt,
  );
  const archivedSessions = sessions.filter((s) => s.archivedAt);
  async function archiveSession(session: TerminalSession) {
    if (
      session.state === 'live' &&
      !confirm(
        `Archive “${session.title}”? This ends its running terminal. Restore it later from Archived and use Reopen to continue.`,
      )
    )
      return;
    try {
      await request(
        `/products/${productId}/sessions/${session.id}/archive`,
        {},
      );
      if (sessionId === session.id) setSessionId(null);
      setRevision((r) => r + 1);
    } catch (error) {
      setError(errorText(error));
    }
  }
  async function restoreSession(session: TerminalSession) {
    try {
      const restored = await request<TerminalSession>(
        `/products/${productId}/sessions/${session.id}/restore`,
        {},
      );
      selectSession(restored);
      setRevision((r) => r + 1);
    } catch (error) {
      setError(errorText(error));
    }
  }
  async function archiveGraph(target: GraphMeta) {
    const live = sessions.filter(
      (s) => s.graphId === target.id && s.state === 'live' && !s.archivedAt,
    );
    if (
      live.length &&
      !confirm(
        `Archive “${target.title}”? This ends its running terminal. Restore it later from Archived and use Reopen to continue.`,
      )
    )
      return;
    try {
      await request(`/products/${productId}/graphs/${target.id}/archive`, {});
      if (graphId === target.id) setGraphId(null);
      if (sessions.some((s) => s.id === sessionId && s.graphId === target.id))
        setSessionId(null);
      setRevision((r) => r + 1);
    } catch (error) {
      setError(errorText(error));
    }
  }
  async function restoreGraph(target: GraphMeta) {
    try {
      await request(`/products/${productId}/graphs/${target.id}/restore`, {});
      setRevision((r) => r + 1);
    } catch (error) {
      setError(errorText(error));
    }
  }
  async function deleteGraph(force: boolean) {
    const target = deletingGraph!;
    await request(`/products/${productId}/graphs/${target.id}/delete`, {
      force,
    });
    setDeletingGraph(null);
    if (graphId === target.id) setGraphId(null);
    if (sessions.some((s) => s.id === sessionId && s.graphId === target.id))
      setSessionId(null);
    setRevision((r) => r + 1);
  }
  async function deleteSession(force: boolean) {
    const session = deleting!;
    await request(`/products/${productId}/sessions/${session.id}/delete`, {
      force,
    });
    setDeleting(null);
    if (sessionId === session.id) setSessionId(null);
    setRevision((r) => r + 1);
  }
  if (!token)
    return (
      <main className="entry narrow">
        <div className="entry-topbar">
          <span className="entry-brand">
            <span className="brand-mark">
              <LogoMark size={22} />
            </span>
            MetaEngineer Graph
          </span>
          {themeControl}
        </div>
        <h1>MetaEngineer Graph</h1>
        <p>
          Open the URL printed by the server to connect with its startup token.
        </p>
      </main>
    );
  if (wizard)
    return (
      <Wizard
        themeControl={themeControl}
        onCancel={() => setWizard(false)}
        onCreate={(id) => {
          setWizard(false);
          openProduct(id);
          setRevision((r) => r + 1);
        }}
      />
    );
  if (!productId)
    return (
      <main className="entry">
        <div className="entry-topbar">
          <span className="entry-brand">
            <span className="brand-mark">
              <LogoMark size={22} />
            </span>
            MetaEngineer Graph
          </span>
          {themeControl}
        </div>
        <section className="entry-hero">
          <p className="eyebrow">Your workspace</p>
          <h1>A clear view of the work ahead.</h1>
          <p className="entry-intro">
            Plan with agents. See the steps. Decide what happens next.
          </p>
          <div className="entry-actions">
            <button className="primary" onClick={() => setWizard(true)}>
              <Icon name="plus" /> New product
            </button>
            {!loading && !products.some((p) => p.id === 'bike-shop') && (
              <button
                onClick={() => void openExample()}
                disabled={installingExample}
              >
                {installingExample
                  ? 'Opening example…'
                  : 'Open the bike-shop example'}
              </button>
            )}
          </div>
        </section>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div className="products">
          <h2 className="products-heading">Products</h2>
          {loading ? (
            <p>Loading products…</p>
          ) : products.length ? (
            products.map((p) => (
              <button
                className="product-row"
                key={p.id}
                onClick={() => openProduct(p.id)}
              >
                <span className="product-icon">
                  <Icon name="folder" size={24} />
                </span>
                <span>
                  <strong>{p.name}</strong>
                  <small>
                    {p.pattern} · {p.repos.length}{' '}
                    {p.repos.length === 1 ? 'repository' : 'repositories'}
                  </small>
                </span>
                <Icon name="next" />
              </button>
            ))
          ) : (
            <p className="muted">Your products will appear here.</p>
          )}
        </div>
      </main>
    );
  return (
    <FileNavigation.Provider
      value={{
        repos: product?.repos ?? [],
        open: (paths) => {
          setPane('files');
          setFileRequest((current) => ({
            paths,
            serial: (current?.serial ?? 0) + 1,
          }));
        },
      }}
    >
      <main className="workspace">
        <header className="topbar">
          <button
            className="quiet"
            onClick={() => openProduct(null)}
            aria-label="Back to products"
          >
            <LogoMark size={22} />
          </button>
          <div className="product-name">
            {product?.name ?? productId}
            <small>MetaEngineer Graph</small>
          </div>
          {themeControl}
          <HostStatus connected={Boolean(socket)} host={hostInfo} />
        </header>
        {error && (
          <div className="error error-bar" role="alert">
            {error}
            <button onClick={() => setError('')} aria-label="Dismiss error">
              <Icon name="close" />
            </button>
          </div>
        )}
        {productId && <MasterPairing productId={productId} />}
        <div className="work-area">
          <WorkspaceRail
            workView={workView}
            onSelectNode={(id) => {
              setSelected(id);
              setPane('graph');
            }}
            graphs={graphs}
            sessions={visibleSessions}
            archived={archivedSessions}
            onRestore={(session) => void restoreSession(session)}
            onDelete={setDeleting}
            onArchive={(session) => void archiveSession(session)}
            onArchiveGraph={(target) => void archiveGraph(target)}
            onRestoreGraph={(target) => void restoreGraph(target)}
            onDeleteGraph={setDeletingGraph}
            graphId={graphId}
            sessionId={sessionId}
            collapsed={railCollapsed}
            onToggle={() => {
              setRailCollapsed(!railCollapsed);
              try {
                localStorage.setItem(
                  'mg-rail-collapsed',
                  String(!railCollapsed),
                );
              } catch {
                /* Storage is optional. */
              }
            }}
            onGraph={(id) => void openGraph(id)}
            onSession={selectSession}
            onNewSession={() => startSession()}
            onNewArchitecture={() => {
              setPresetTemplate(undefined);
              setPane('terminal');
              setNewTerminal('architecture');
            }}
            width={railWidth}
            onResize={resizeRail}
          />
          <Canvas
            {...workControls}
            key={`${productId}:${graph?.id}`}
            storageKey={`${productId}:${graph?.id}`}
            sessions={sessions}
            theme={theme}
            graph={graph}
            selected={selected}
            onSelect={(id) => {
              setSelected(id);
              if (id) setPane('graph');
            }}
            onTerminal={() => setPane('terminal')}
            templates={startTemplates}
            onStart={startSession}
          />
          <aside
            className={`side-pane ${sheet.dragging ? 'resizing' : ''}`}
            style={{ '--sheet-width': `${sheet.width}px` } as CSSProperties}
            aria-label="Step details, terminals and files"
          >
            <div
              className="sheet-resize"
              role="separator"
              aria-label="Resize details sheet"
              aria-orientation="vertical"
              aria-valuemin={360}
              aria-valuemax={Math.max(360, Math.round(window.innerWidth * 0.7))}
              aria-valuenow={Math.round(sheet.width)}
              tabIndex={0}
              onDoubleClick={sheet.toggle}
              onKeyDown={(event) => {
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                  event.preventDefault();
                  sheet.resize(
                    sheet.width + (event.key === 'ArrowLeft' ? 24 : -24),
                  );
                }
                if (event.key === 'Enter') sheet.toggle();
              }}
              onPointerDown={(event) => {
                resizeStart.current = { x: event.clientX, width: sheet.width };
                sheet.setDragging(true);
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId))
                  sheet.resize(
                    resizeStart.current.width +
                      resizeStart.current.x -
                      event.clientX,
                  );
              }}
              onPointerUp={(event) => {
                sheet.setDragging(false);
                event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onPointerCancel={() => sheet.setDragging(false)}
              onLostPointerCapture={() => sheet.setDragging(false)}
            >
              <span />
            </div>
            <div className="pane-tabs" role="tablist" aria-label="Side pane">
              <button
                role="tab"
                aria-selected={pane === 'graph'}
                aria-controls="graph-pane"
                id="graph-tab"
                onClick={() => setPane('graph')}
              >
                <Icon name="graph" /> Overview
              </button>
              <button
                role="tab"
                aria-selected={pane === 'terminal'}
                aria-controls="terminal-pane"
                id="terminal-tab"
                onClick={() => setPane('terminal')}
              >
                <Icon name="terminal" /> Terminal{' '}
                <span className="tab-count">{visibleSessions.length}</span>
              </button>
              <button
                role="tab"
                aria-selected={pane === 'files'}
                aria-controls="files-pane"
                id="files-tab"
                onClick={() => setPane('files')}
              >
                <Icon name="folder" /> Files
              </button>
            </div>
            <div
              role="tabpanel"
              aria-labelledby="graph-tab"
              id="graph-pane"
              hidden={pane !== 'graph'}
              className="pane-content"
            >
              <Inspector
                {...workControls}
                graph={graph}
                selected={selected}
                onSaveTemplate={(id) =>
                  request(`/products/${productId}/graphs/${id}/template`, {})
                }
                onOpen={(id) => void openGraph(id)}
                onDecide={async (...args) => {
                  await decide(graph!.id, ...args);
                }}
                sessions={visibleSessions}
                onTerminal={(session) => {
                  if (session) selectSession(session);
                  else setPane('terminal');
                }}
              />
            </div>
            <div
              role="tabpanel"
              aria-labelledby="terminal-tab"
              id="terminal-pane"
              hidden={pane !== 'terminal'}
              className="pane-content"
            >
              <Sessions
                graph={terminalGraph}
                onDecide={decide}
                productId={productId}
                sessions={sessions}
                graphs={graphs}
                activeId={sessionId}
                onSelect={selectSession}
                onNew={() => startSession()}
                onRefresh={() => setRevision((r) => r + 1)}
                onArchive={(session) => void archiveSession(session)}
                onDelete={setDeleting}
                key={productId}
                theme={theme}
                socket={socket}
                visible={pane === 'terminal'}
              />
            </div>
            <div
              role="tabpanel"
              aria-labelledby="files-tab"
              id="files-pane"
              hidden={pane !== 'files'}
              className="pane-content files-pane"
            >
              <Files
                key={productId}
                productId={productId}
                visible={pane === 'files'}
                socket={socket}
                opening={fileRequest}
                onOpened={sheet.widen}
              />
            </div>
          </aside>
        </div>
        {newTerminal && (
          <NewSession
            start={newTerminal === 'architecture' ? 'architecture' : undefined}
            template={presetTemplate}
            productId={productId}
            repos={product?.repos ?? []}
            graphs={graphs.filter((g) => !g.archivedAt)}
            onCancel={() => setNewTerminal(false)}
            onCreate={(session) => {
              setNewTerminal(false);
              selectSession(session);
              setRevision((r) => r + 1);
            }}
          />
        )}
        {deleting && (
          <DeleteSession
            session={deleting}
            onDelete={deleteSession}
            onCancel={() => setDeleting(null)}
          />
        )}
        {deletingGraph && (
          <DeleteGraph
            graph={deletingGraph}
            sessions={sessions.filter((s) => s.graphId === deletingGraph.id)}
            onDelete={deleteGraph}
            onCancel={() => setDeletingGraph(null)}
          />
        )}
      </main>
    </FileNavigation.Provider>
  );
}
