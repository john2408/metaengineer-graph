/** pid, ppid and pgid of every process, from ps. */
export function parseProcesses(out: string) {
  return out
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((row) => row.length === 3 && row.every((n) => n > 0));
}
/** The pids of root and all its descendants (cycle-safe). */
export function descendantPids(rows: number[][], root: number) {
  const children = new Map<number, number[][]>();
  for (const row of rows)
    children.set(row[1], [...(children.get(row[1]) ?? []), row]);
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length)
    for (const row of children.get(queue.shift()!) ?? [])
      if (!seen.has(row[0])) {
        seen.add(row[0]);
        queue.push(row[0]);
      }
  return seen;
}

/** The process groups of root and all its descendants. */
export function descendantGroups(rows: number[][], root: number) {
  const pids = descendantPids(rows, root);
  const byPid = new Map(rows.map((row) => [row[0], row[2]]));
  return new Set(
    [...pids].flatMap((pid) => (byPid.has(pid) ? [byPid.get(pid)!] : [])),
  );
}
