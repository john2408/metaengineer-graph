import type { Evidence, TerminalSession } from '../../core/types.js';
import { PathLink, NoteBody } from '../files/FileLinks.js';
import { shortSessionId } from '../format.js';
export type EvidenceEntry = Evidence & { source?: string };
export function EvidenceList({
  items,
  sessions = [],
}: {
  items: EvidenceEntry[];
  sessions?: TerminalSession[];
}) {
  if (!items.length)
    return <p className="hint evidence-empty">No evidence attached yet.</p>;
  return (
    <ul className="evidence-list">
      {items.map((item, index) => {
        const session = sessions.find((s) => s.id === item.session);
        return (
          <li key={`${item.ts}-${index}`}>
            <span
              className={`evidence-result ${item.ok === true ? 'passed' : item.ok === false ? 'failed' : ''}`}
              aria-label={
                item.ok === true
                  ? 'Passed'
                  : item.ok === false
                    ? 'Failed'
                    : 'Evidence'
              }
            >
              {item.ok === true ? '✓' : item.ok === false ? '✗' : '·'}
            </span>
            <div>
              <NoteBody text={item.summary} />
              {item.link && <PathLink path={item.link} />}
              <small>
                {item.source && <span>{item.source} · </span>}
                {item.session ? (
                  <span title={item.session}>
                    {session?.harness ?? 'Session'} ·{' '}
                    {shortSessionId(item.session)}
                  </span>
                ) : (
                  'Agent'
                )}{' '}
                ·{' '}
                <time dateTime={item.ts}>
                  {new Date(item.ts).toLocaleString()}
                </time>
              </small>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
