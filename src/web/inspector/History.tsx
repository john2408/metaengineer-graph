import { NoteText } from '../files/FileLinks.js';
import type { GraphEvent, TerminalSession } from '../../core/types.js';
import { shortSessionId } from '../format.js';
export function History({
  events,
  sessions,
}: {
  events: GraphEvent[];
  sessions: TerminalSession[];
}) {
  return (
    <section className="history">
      <h3>History</h3>
      {events.length ? (
        <ol className="node-history">
          {[...events].reverse().map((event, index) => (
            <li key={`${event.ts}-${index}`}>
              <p>
                <NoteText
                  text={
                    event.reason ||
                    event.note ||
                    event.summary ||
                    `${event.type.replace('_', ' ')}${event.status ? ` · ${event.status.replace('_', ' ')}` : ''}`
                  }
                />
              </p>
              <small>
                <time dateTime={event.ts}>
                  {new Date(event.ts).toLocaleString()}
                </time>{' '}
                · {event.type.replace('_', ' ')} ·{' '}
                {event.by === 'supervisor' || event.by === 'launcher' ? (
                  'App'
                ) : event.session ? (
                  <>
                    {sessions.find((s) => s.id === event.session)?.harness ??
                      'Session'}{' '}
                    ·{' '}
                    <span title={event.session}>
                      {shortSessionId(event.session)}
                    </span>
                  </>
                ) : event.by === 'ui' ? (
                  'You'
                ) : (
                  'Agent'
                )}
              </small>
            </li>
          ))}
        </ol>
      ) : (
        <p className="hint">No activity recorded yet.</p>
      )}
    </section>
  );
}
