import type { Point, LayoutNode } from './layout.js';
// Search a rectilinear visibility grid with 16 px node clearance. Back-edge
// entry/exit legs use this too, so unrelated nodes cannot be crossed en route
// to the outside lane. Rounded corners consume at most 8 px of the clearance.
export function route(start: Point, end: Point, nodes: LayoutNode[]): Point[] {
  const boxes = nodes.map((n) => ({
    left: n.x - n.width / 2 - 16,
    right: n.x + n.width / 2 + 16,
    top: n.y - n.height / 2 - 16,
    bottom: n.y + n.height / 2 + 16,
  }));
  const xs = [
    ...new Set([start.x, end.x, ...boxes.flatMap((b) => [b.left, b.right])]),
  ].sort((a, b) => a - b);
  const ys = [
    ...new Set([start.y, end.y, ...boxes.flatMap((b) => [b.top, b.bottom])]),
  ].sort((a, b) => a - b);
  const startX = xs.indexOf(start.x),
    startY = ys.indexOf(start.y),
    target = ys.indexOf(end.y) * xs.length + xs.indexOf(end.x);
  const initial = startY * xs.length + startX;
  const at = (id: number): Point => ({
    x: xs[id % xs.length],
    y: ys[Math.floor(id / xs.length)],
  });
  const clear = (a: Point, b: Point) =>
    !boxes.some((box) =>
      a.y === b.y
        ? a.y > box.top &&
          a.y < box.bottom &&
          Math.max(a.x, b.x) > box.left &&
          Math.min(a.x, b.x) < box.right
        : a.x > box.left &&
          a.x < box.right &&
          Math.max(a.y, b.y) > box.top &&
          Math.min(a.y, b.y) < box.bottom,
    );
  const distance = (a: Point, b: Point) =>
    Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const cost = new Map([[initial, 0]]),
    previous = new Map<number, number>();
  const pending = [{ id: initial, score: distance(start, end) }],
    visited = new Set<number>();
  while (pending.length) {
    pending.sort((a, b) => b.score - a.score);
    const current = pending.pop()!.id;
    if (visited.has(current)) continue;
    if (current === target) {
      const path: Point[] = [];
      let id: number | undefined = current;
      while (id !== undefined) {
        path.push(at(id));
        id = previous.get(id);
      }
      return path.reverse();
    }
    visited.add(current);
    const x = current % xs.length,
      y = Math.floor(current / xs.length),
      a = at(current);
    const neighbours = [
      ...(x > 0 ? [current - 1] : []),
      ...(x + 1 < xs.length ? [current + 1] : []),
      ...(y > 0 ? [current - xs.length] : []),
      ...(y + 1 < ys.length ? [current + xs.length] : []),
    ];
    for (const next of neighbours) {
      const b = at(next),
        value = cost.get(current)! + distance(a, b);
      if (!clear(a, b) || value >= (cost.get(next) ?? Infinity)) continue;
      cost.set(next, value);
      previous.set(next, current);
      pending.push({ id: next, score: value + distance(b, end) });
    }
  }
  throw new Error('Cannot route a graph loop around its nodes');
}
