import { expect, it } from 'vitest';
import { parseGraph } from '../src/core/mermaid.js';
import { layoutGraph } from '../src/web/graph/layout.js';
import { annotationLayout } from '../src/web/graph/annotationLayout.js';
it.each(['TB', 'LR'] as const)(
  'keeps activity annotations clear of cards and each other in %s workflows',
  (direction) => {
    const layout = layoutGraph(
      parseGraph(
        'flowchart TB\na[Start] --> b[Next]\na --> c[Parallel]\na --> d[Another]\nb --> e[Finish]\nc --> e\nd --> e',
      ),
      direction,
    );
    const boxes = [
      ...annotationLayout(
        layout,
        layout.nodes.map((n) => n.id),
      ).values(),
    ];
    expect(boxes).toHaveLength(layout.nodes.length);
    const intersects = (
      a: { left: number; top: number; width: number; height: number },
      b: { left: number; top: number; width: number; height: number },
    ) =>
      a.left < b.left + b.width &&
      a.left + a.width > b.left &&
      a.top < b.top + b.height &&
      a.top + a.height > b.top;
    for (const [index, box] of boxes.entries()) {
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.top).toBeGreaterThanOrEqual(0);
      expect(box.left + box.width).toBeLessThanOrEqual(layout.width);
      for (const node of layout.nodes)
        expect(
          intersects(box, {
            left: node.x - node.width / 2,
            top: node.y - node.height / 2,
            width: node.width,
            height: node.height,
          }),
          `annotation overlaps ${node.id}`,
        ).toBe(false);
      for (const other of boxes.slice(index + 1))
        expect(intersects(box, other)).toBe(false);
    }
  },
);
