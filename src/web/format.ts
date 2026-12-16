export function shortSessionId(id: string): string {
  return id.replace(/^session-/, '').slice(0, 8);
}

/** Limits omit trailing zeroes; measured totals retain one decimal at scale. */
export function compactNumber(value: number, measured = false): string {
  const scale = value >= 1_000_000 ? 1_000_000 : value >= 1_000 ? 1_000 : 1;
  if (scale === 1) return String(Math.round(value));
  const amount = (value / scale).toFixed(1);
  return `${measured ? amount : amount.replace(/\.0$/, '')}${scale === 1_000_000 ? 'M' : 'k'}`;
}

export function unknownRuns(count: number): string {
  return `+${count} ${count === 1 ? 'run' : 'runs'} unknown`;
}
export function tokenUsage(
  tokens: number,
  limit: number,
  unknown: number,
): string {
  if (unknown) {
    // Round down at the displayed precision: ≥ must remain a true lower bound.
    const step = tokens >= 1_000_000 ? 100_000 : tokens >= 1_000 ? 100 : 1;
    const lowerBound = Math.floor(tokens / step) * step;
    return tokens > 0
      ? `≥ ${compactNumber(lowerBound)} tokens · ${unknownRuns(unknown)}`
      : `tokens unknown (${unknown} ${unknown === 1 ? 'run' : 'runs'})`;
  }
  return tokens > 0
    ? `${compactNumber(tokens)} of ${compactNumber(limit)} tokens`
    : '';
}
