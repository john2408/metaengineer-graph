export function shortSessionId(id: string): string {
  return id.replace(/^session-/, '').slice(0, 8);
}
