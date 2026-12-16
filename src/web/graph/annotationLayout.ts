import type { Layout } from './layout.js';
export interface AnnotationBox {
  left: number;
  top: number;
  width: number;
  height: number;
}
function overlaps(a: AnnotationBox, b: AnnotationBox) {
  return (
    a.left < b.left + b.width &&
    a.left + a.width > b.left &&
    a.top < b.top + b.height &&
    a.top + a.height > b.top
  );
}
export function annotationLayout(layout: Layout, ids: string[]) {
  const obstacles: AnnotationBox[] = [
    ...layout.nodes.map((n) => ({
      left: n.x - n.width / 2 - 4,
      top: n.y - n.height / 2 - 4,
      width: n.width + 8,
      height: n.height + 8,
    })),
    ...layout.subgraphs.map((g) => ({
      left: g.x,
      top: g.y,
      width: 160,
      height: 34,
    })),
  ];
  const placements = new Map<string, AnnotationBox>();
  const width = 180,
    height = 36;
  for (const id of ids) {
    const node = layout.nodes.find((n) => n.id === id);
    if (!node) continue;
    const candidates = [
      { left: node.x - node.width / 2 - width - 22, top: node.y - height / 2 },
      { left: node.x - width / 2, top: node.y - node.height / 2 - height - 8 },
      { left: node.x + node.width / 2 + 22, top: node.y - height / 2 },
      { left: node.x - width / 2, top: node.y + node.height / 2 + 8 },
    ];
    // The renderer reserves a 200px left margin. Use its nearest free row
    // when a branch leaves no room next to a card.
    for (let offset = 0; offset <= layout.height; offset += height + 4) {
      candidates.push({
        left: 0,
        top: Math.max(0, node.y - height / 2 + offset),
      });
      if (offset)
        candidates.push({
          left: 0,
          top: Math.max(0, node.y - height / 2 - offset),
        });
    }
    const box = candidates
      .map((c) => ({ ...c, width, height }))
      .find(
        (candidate) =>
          candidate.left >= 0 &&
          candidate.top >= 0 &&
          candidate.left + width <= layout.width &&
          candidate.top + height <= layout.height &&
          !obstacles.some((o) => overlaps(candidate, o)),
      );
    if (box) {
      placements.set(id, box);
      obstacles.push(box);
    }
  }
  return placements;
}
