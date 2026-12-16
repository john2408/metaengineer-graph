import { marked } from 'marked';
import DOMPurify from 'dompurify';
export function renderMarkdown(source: string): string {
  return sanitizeHtml(marked.parse(source, { gfm: true, async: false }));
}
/** The sanitizer renderMarkdown uses, for HTML changed after rendering. */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      'img',
      'picture',
      'source',
      'style',
      'form',
      'video',
      'audio',
    ],
    FORBID_ATTR: ['style', 'src', 'srcset', 'poster', 'background'],
    ALLOW_DATA_ATTR: false,
  });
}
