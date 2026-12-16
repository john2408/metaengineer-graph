import { createContext, useContext } from 'react';
import { useMemo } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { Repo } from '../../core/types.js';
import { noteParts, resolveFileLink } from './links.js';
import { renderMarkdown, sanitizeHtml } from './markdown.js';
export const FileNavigation = createContext<{
  repos: Repo[];
  open: (paths: string[]) => void;
} | null>(null);
export function PathLink({
  path,
  children,
}: {
  path: string;
  children?: ReactNode;
}) {
  const navigation = useContext(FileNavigation);
  const target = resolveFileLink(path, navigation?.repos);
  if (target?.kind === 'external')
    return (
      <a href={target.href} target="_blank" rel="noreferrer">
        {children ?? path}
      </a>
    );
  if (target?.kind === 'file' && navigation)
    return (
      <button
        type="button"
        className="path-link"
        onClick={() => navigation.open(target.paths)}
      >
        {children ?? path}
      </button>
    );
  return <code className="evidence-path">{children ?? path}</code>;
}
export function NoteText({ text }: { text: string }) {
  return (
    <>
      {noteParts(text).map((part, index) =>
        part.link ? <PathLink key={index} path={part.text} /> : part.text,
      )}
    </>
  );
}

/** A multi-line note is Markdown (bullets, tables, bold); one line stays
 * prose with clickable paths. */
export function NoteBody({ text }: { text: string }) {
  const navigation = useContext(FileNavigation);
  const multiline = text.includes('\n');
  const html = useMemo(
    () => (multiline ? sanitizeHtml(linkPaths(renderMarkdown(text))) : ''),
    [multiline, text],
  );
  if (!multiline)
    return (
      <p>
        <NoteText text={text} />
      </p>
    );
  function follow(event: MouseEvent<HTMLElement>) {
    const link = (event.target as Element).closest('a');
    const href = link?.getAttribute('href');
    if (!href) return;
    event.preventDefault();
    const target = resolveFileLink(href, navigation?.repos);
    if (target?.kind === 'external')
      window.open(target.href, '_blank', 'noopener,noreferrer');
    else if (target?.kind === 'file') navigation?.open(target.paths);
  }
  return (
    <div
      className="note-markdown"
      onClick={follow}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** Make file paths in rendered Markdown clickable, as in one-line notes:
 * prose paths and whole backticked paths, but not text already in a link or
 * a code block. */
export function linkPaths(html: string): string {
  if (typeof document === 'undefined') return html;
  const template = document.createElement('template');
  template.innerHTML = html;
  // Only a path or http(s) URL becomes a link; anything else stays text.
  const linkable = (path: string) => {
    const target = resolveFileLink(path);
    return target?.kind === 'file' || target?.kind === 'external';
  };
  const anchor = (path: string, child: Node) => {
    const a = document.createElement('a');
    a.setAttribute('href', path);
    a.append(child);
    return a;
  };
  const walker = document.createTreeWalker(
    template.content,
    NodeFilter.SHOW_TEXT,
  );
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  for (const node of texts) {
    if (node.parentElement?.closest('a, pre')) continue;
    const code = node.parentElement?.closest('code');
    if (code) {
      const parts = noteParts('`' + (code.textContent ?? '') + '`');
      if (parts.length === 1 && parts[0].link && linkable(parts[0].text))
        code.replaceWith(anchor(parts[0].text, code.cloneNode(true)));
      continue;
    }
    const parts = noteParts(node.data);
    if (!parts.some((part) => part.link && linkable(part.text))) continue;
    node.replaceWith(
      ...parts.map((part) =>
        part.link && linkable(part.text)
          ? anchor(part.text, document.createTextNode(part.text))
          : document.createTextNode(part.text),
      ),
    );
  }
  return template.innerHTML;
}
