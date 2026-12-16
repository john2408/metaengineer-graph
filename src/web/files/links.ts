import type { Repo } from '../../core/types.js';
export type FileLinkTarget =
  | { kind: 'external' | 'anchor'; href: string }
  | { kind: 'file'; paths: string[] };
function normalize(path: string) {
  const result: string[] = [];
  for (const part of path.split('/')) {
    if (part === '.git' || part === 'node_modules' || part.includes('\0'))
      return null;
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!result.length) return null;
      result.pop();
    } else result.push(part);
  }
  return result.join('/');
}
export function resolveFileLink(
  raw: string,
  repos: Repo[] = [],
  base?: string,
): FileLinkTarget | null {
  const value = raw.trim();
  if (/^https?:\/\//i.test(value)) return { kind: 'external', href: value };
  if (value.startsWith('#')) return { kind: 'anchor', href: value };
  if (
    /^[a-z][a-z\d+.-]*:/i.test(value) ||
    value.startsWith('//') ||
    value.includes('\\')
  )
    return null;
  let path: string;
  try {
    path = decodeURIComponent(value.split(/[?#]/)[0]).replace(
      /:\d+(?::\d+)?$/,
      '',
    );
  } catch {
    return null;
  }
  if (!path) return null;
  if (path.startsWith('/')) {
    for (const repo of repos) {
      if (path.startsWith(repo.path + '/')) {
        const relative = normalize(path.slice(repo.path.length + 1));
        return relative
          ? { kind: 'file', paths: [`repos/${repo.name}/${relative}`] }
          : null;
      }
    }
    if (path.split('/').some((p) => p === '.git' || p === 'node_modules'))
      return null;
    return { kind: 'file', paths: [path] }; // Server knows the product's absolute root.
  }
  const resolvedBase = base ? resolveFileLink(base, repos) : null;
  const from = resolvedBase?.kind === 'file' ? resolvedBase.paths[0] : base;
  const candidate = from
    ? `${from.slice(0, from.lastIndexOf('/') + 1)}${path}`
    : path;
  const normal = normalize(candidate);
  if (!normal) return null;
  const relative = candidate.startsWith('/') ? `/${normal}` : normal;
  const paths = [relative];
  if (!base && !relative.startsWith('repos/'))
    paths.push(...repos.map((repo) => `repos/${repo.name}/${relative}`));
  return { kind: 'file', paths };
}
function isProsePath(raw: string) {
  const value = raw.replace(/[.,;!?)]+$/, '');
  return (
    /^(?:\.{1,2}\/|\/)/.test(value) ||
    /\.[A-Za-z][\w-]*(?::\d+(?::\d+)?)?$/.test(value) ||
    /:\d+(?::\d+)?$/.test(value) ||
    (value.match(/\//g) ?? []).length >= 2
  );
}
export function noteParts(text: string): { text: string; link?: boolean }[] {
  const pattern =
    /`([^`\n]+)`|https?:\/\/[^\s<>`]+|(?:\.?\.?\/|\/)?[\w.@-]+(?:\/[\w.@%+-]+)*\/[\w.@%+-]+(?::\d+(?::\d+)?)?|\b[\w.-]+\.(?:md|txt|tsx?|jsx?|json|ya?ml|html|css|mmd|log|sh|py)(?::\d+(?::\d+)?)?/g;
  const parts: { text: string; link?: boolean }[] = [];
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index!;
    if (start > offset) parts.push({ text: text.slice(offset, start) });
    if (match[1] && !/[/.]|^https?:/i.test(match[1])) {
      parts.push({ text: match[0] });
      offset = start + match[0].length;
      continue;
    }
    // A bare a/b in prose (E/Triage, DE/Sie, 1/8) is not a file: without
    // backticks, a path needs a file extension, a line, a ./ or / start, or
    // at least two folders.
    if (!match[1] && !/^https?:/i.test(match[0]) && !isProsePath(match[0])) {
      parts.push({ text: match[0] });
      offset = start + match[0].length;
      continue;
    }
    const value = (match[1] ?? match[0]).replace(/[.,;!?)]+$/, '');
    parts.push({ text: value, link: true });
    const suffix = (match[1] ?? match[0]).slice(value.length);
    if (suffix) parts.push({ text: suffix });
    offset = start + match[0].length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}
