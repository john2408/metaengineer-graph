export interface View {
  x: number;
  y: number;
  scale: number;
}
interface Size {
  width: number;
  height: number;
}

export function panToNode(
  canvas: Size,
  node: Size & { x: number; y: number },
  view: View,
): View {
  function shift(center: number, extent: number, offset: number, size: number) {
    const start = (center - extent / 2) * view.scale + offset;
    const end = start + extent * view.scale;
    if (start >= 0 && end <= size) return 0;
    if (end - start > size - 96) return size / 2 - (start + end) / 2;
    return start < 0 ? 48 - start : size - 48 - end;
  }
  return {
    ...view,
    x: view.x + shift(node.x, node.width, view.x, canvas.width),
    y: view.y + shift(node.y, node.height, view.y, canvas.height),
  };
}

export function fitView(
  canvas: Size,
  graph: Size,
  mode: 'width' | 'all' = 'width',
  savedScale?: number,
  minimumScale = 0.8,
): View {
  const scale =
    savedScale ??
    (mode === 'width'
      ? Math.max(
          minimumScale,
          Math.min(1, (canvas.width - 96) / (graph.width || 1)),
        )
      : Math.max(
          0.15,
          Math.min(
            1.4,
            (canvas.width - 64) / (graph.width || 1),
            (canvas.height - 64) / (graph.height || 1),
          ),
        ));
  return {
    x: (canvas.width - graph.width * scale) / 2,
    y:
      mode === 'width' && graph.height * scale > canvas.height - 96
        ? 48
        : (canvas.height - graph.height * scale) / 2,
    scale,
  };
}

export function fitVisibleView(
  canvas: Size,
  graph: Size,
  mode: 'width' | 'all' = 'width',
  savedScale?: number,
): View {
  const view = fitView(canvas, graph, mode, savedScale);
  if (mode === 'width' && graph.width * view.scale > canvas.width) view.x = 48;
  return view;
}
