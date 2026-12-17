import type { WorkControls } from './inspector/Autonomy.js';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  Graph,
  GraphTemplate,
  SessionWithActivity,
} from '../core/types.js';
import { PLAN, templateOrigin } from './NewSession.js';
import type { Theme } from './theme.js';
import { Icon } from './Icon.js';
import { parseGraph } from './graph/parse.js';
import { layoutGraph } from './graph/layout.js';
import { GraphView } from './graph/GraphView.js';
import { GraphHeading } from './graph/GraphHeading.js';
import { Legend } from './graph/Legend.js';
import {
  fitVisibleView as fitView,
  panToNode,
  type View,
} from './graph/view.js';
export function Canvas({
  graph,
  selected,
  onSelect,
  onTerminal,
  sessions = [],
  storageKey,
  templates = [],
  onStart,
  workView,
  graphPath,
  onWorkChange,
}: {
  graph: Graph | null;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onTerminal: () => void;
  theme: Theme;
  sessions?: SessionWithActivity[];
  storageKey: string;
  /** Offered on the empty start page, the repo's own graphs first. */
  templates?: GraphTemplate[];
  onStart?: (template?: string) => void;
} & WorkControls) {
  const host = useRef<HTMLElement>(null),
    pointers = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<{ x: number; y: number; view: View } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [view, renderView] = useState<View>({ x: 0, y: 0, scale: 1 });
  const currentView = useRef(view),
    animation = useRef(0);
  const setView = useCallback((next: View | ((view: View) => View)) => {
    cancelAnimationFrame(animation.current);
    currentView.current =
      typeof next === 'function' ? next(currentView.current) : next;
    renderView(currentView.current);
  }, []);
  useEffect(() => () => cancelAnimationFrame(animation.current), []);
  const [direction, setDirection] = useState<'TB' | 'LR'>('TB');
  const result = useMemo(() => {
    try {
      return {
        layout: graph
          ? layoutGraph(parseGraph(graph.mermaid), direction)
          : null,
        error: '',
      };
    } catch (error) {
      return {
        layout: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, [graph?.mermaid, direction]);
  const layout = result.layout;
  const empty = !graph || !Object.keys(graph.nodes).length;
  const runningWorkers = new Map<string, number>();
  for (const row of workView?.work ?? [])
    if (row.result === 'running')
      runningWorkers.set(row.node, (runningWorkers.get(row.node) ?? 0) + 1);
  const zoomKey = `mg-zoom:${storageKey}`;
  useEffect(() => {
    const observer = new ResizeObserver((entries) => {
      const box = entries[0].contentRect;
      setSize({ width: box.width, height: box.height });
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  const initialized = useRef('');
  const previousSize = useRef(size);
  useEffect(() => {
    if (!size.width || !layout || empty) return;
    const key = `${storageKey}:${direction}`;
    if (initialized.current === key) {
      if (
        previousSize.current.width !== size.width ||
        previousSize.current.height !== size.height
      ) {
        setView((view) => ({
          ...view,
          x:
            layout.width * view.scale > size.width
              ? 48
              : (size.width - layout.width * view.scale) / 2,
        }));
        previousSize.current = size;
      }
      return;
    }
    previousSize.current = size;
    initialized.current = key;
    let saved: number | undefined;
    try {
      const value = Number(localStorage.getItem(zoomKey));
      if (value >= 0.15 && value <= 3) saved = value;
    } catch {
      /* Storage is optional. */
    }
    setView(fitView(size, layout, 'width', saved));
  }, [size, layout, empty, storageKey, direction, zoomKey, setView]);
  const reveal = useCallback(
    (id: string) => {
      cancelAnimationFrame(animation.current);
      const node = layout?.nodes.find((node) => node.id === id);
      if (!node || !size.width || !size.height) return;
      const from = currentView.current,
        to = panToNode(size, node, from);
      if (to.x === from.x && to.y === from.y) return;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        setView(to);
        return;
      }
      const start = performance.now();
      function step(now: number) {
        const progress = Math.min(1, (now - start) / 150);
        const eased = 1 - (1 - progress) ** 3;
        setView({
          ...to,
          x: from.x + (to.x - from.x) * eased,
          y: from.y + (to.y - from.y) * eased,
        });
        if (progress < 1) animation.current = requestAnimationFrame(step);
      }
      animation.current = requestAnimationFrame(step);
    },
    [layout, size, setView],
  );
  const revealSelection = useEffectEvent(reveal);
  const hasSize = size.width > 0 && size.height > 0;
  useEffect(() => {
    if (selected && hasSize) revealSelection(selected);
    else cancelAnimationFrame(animation.current);
  }, [selected, storageKey, layout, hasSize]);
  function zoom(scale: number, x = size.width / 2, y = size.height / 2) {
    const next = Math.max(0.15, Math.min(3, scale));
    setView((v) => ({
      scale: next,
      x: x - ((x - v.x) * next) / v.scale,
      y: y - ((y - v.y) * next) / v.scale,
    }));
    try {
      localStorage.setItem(zoomKey, String(next));
    } catch {
      /* Storage is optional. */
    }
  }
  useEffect(() => {
    const element = host.current!;
    function wheel(event: WheelEvent) {
      if (empty) return;
      event.preventDefault();
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1;
      if (event.ctrlKey || event.metaKey) {
        const rect = element.getBoundingClientRect();
        zoom(
          view.scale * Math.exp(-event.deltaY * unit * 0.002),
          event.clientX - rect.left,
          event.clientY - rect.top,
        );
      } else {
        setView((v) => ({
          ...v,
          x: v.x - event.deltaX * unit,
          y: v.y - event.deltaY * unit,
        }));
      }
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  });
  function fit(mode: 'width' | 'all') {
    if (!layout) return;
    const next = fitView(size, layout, mode);
    setView(next);
    try {
      localStorage.setItem(zoomKey, String(next.scale));
    } catch {
      /* Storage is optional. */
    }
  }
  return (
    <div className="canvas-stage">
      {graph && (
        <GraphHeading
          graph={graph}
          sessions={sessions}
          workView={workView}
          graphPath={graphPath}
          onWorkChange={onWorkChange}
        />
      )}
      <section
        ref={host}
        className="canvas-viewport"
        aria-label="Graph canvas"
        onScroll={(e) => {
          // Keyboard focus can scroll even an overflow-hidden viewport.
          e.currentTarget.scrollTop = 0;
          e.currentTarget.scrollLeft = 0;
        }}
        onPointerDown={(e) => {
          if (
            empty ||
            (e.target as Element).closest('[role="button"],button,details')
          )
            return;
          pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          drag.current = { x: e.clientX, y: e.clientY, view };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!pointers.current.has(e.pointerId)) return;
          const before = [...pointers.current.values()];
          pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          const after = [...pointers.current.values()];
          if (after.length === 2) {
            const distance = (points: { x: number; y: number }[]) =>
              Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
            const old = distance(before);
            if (old > 0) zoom((view.scale * distance(after)) / old);
            drag.current = null;
          } else if (drag.current) {
            const d = drag.current;
            setView({
              ...d.view,
              x: d.view.x + e.clientX - d.x,
              y: d.view.y + e.clientY - d.y,
            });
          }
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4)
            onSelect(null);
          pointers.current.delete(e.pointerId);
          drag.current = null;
        }}
        onPointerCancel={(e) => {
          pointers.current.delete(e.pointerId);
          drag.current = null;
        }}
      >
        {empty ? (
          <div className="empty-state">
            <span className="empty-symbol" aria-hidden="true">
              <Icon name="graph" size={56} />
            </span>
            <h1>Start your first session</h1>
            {onStart && templates.length ? (
              <>
                <p>
                  Pick a graph to start from. The agent follows it and improves
                  it as the work evolves.
                </p>
                <div className="start-list">
                  {templates.slice(0, 6).map((t) => (
                    <button
                      key={t.id}
                      className="start-item"
                      onClick={() => onStart(t.id)}
                    >
                      <Icon name="graph" />
                      <span>
                        <strong>{t.title}</strong>
                        <small>{templateOrigin(t)}</small>
                      </span>
                    </button>
                  ))}
                </div>
                <button className="quiet" onClick={() => onStart(PLAN)}>
                  Or plan a new graph with the agent
                </button>
              </>
            ) : (
              <>
                <p>Ask an agent: “create a graph to design a new website”.</p>
                <button
                  className="primary"
                  onClick={() => (onStart ? onStart(PLAN) : onTerminal())}
                >
                  New session
                </button>
              </>
            )}
          </div>
        ) : layout && graph ? (
          <>
            <div
              className="graph-host"
              style={{
                transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
              }}
            >
              <GraphView
                graph={graph}
                layout={layout}
                selected={selected}
                onSelect={(id) => {
                  if (id) reveal(id);
                  onSelect(id);
                }}
                sessions={sessions}
                workers={runningWorkers}
              />
            </div>
          </>
        ) : null}
        {result.error && (
          <div className="render-error" role="alert">
            <h2>Could not parse this graph</h2>
            <pre>{result.error}</pre>
            <p>Ask your terminal agent to correct it with mg graph write.</p>
          </div>
        )}
      </section>
      {layout && graph && !empty && (
        <>
          <Legend graph={graph} sessions={sessions} canvasWidth={size.width} />
          <div className="canvas-tools">
            <button
              aria-label="Zoom out"
              onClick={() => zoom(view.scale / 1.2)}
            >
              <Icon name="minus" />
            </button>
            <button
              title="Fit width"
              aria-label="Fit width"
              onClick={() => fit('width')}
            >
              {Math.round(view.scale * 100)}%
            </button>
            <button title="Fit all" onClick={() => fit('all')}>
              <Icon name="fit" />
              Fit
            </button>
            <button aria-label="Zoom in" onClick={() => zoom(view.scale * 1.2)}>
              <Icon name="plus" />
            </button>
            <button
              aria-label={
                direction === 'TB'
                  ? 'Layout left to right'
                  : 'Layout top to bottom'
              }
              title={
                direction === 'TB'
                  ? 'Layout left to right'
                  : 'Layout top to bottom'
              }
              onClick={() => setDirection((d) => (d === 'TB' ? 'LR' : 'TB'))}
            >
              {direction === 'TB' ? '↓' : '→'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
