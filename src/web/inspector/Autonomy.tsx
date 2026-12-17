import { useState } from 'react';
import type { Autonomy, AutonomyBudget } from '../../core/types.js';
import type { WorkView } from '../../server/api.js';
import { errorText, request } from '../api.js';
import { compactNumber, tokenUsage, unknownRuns } from '../format.js';

// Optional at the integration points so existing graph-only views stay unchanged.
export interface WorkControls {
  workView?: WorkView;
  graphPath?: string;
  onWorkChange?: () => void;
}
type ControlProps = {
  autonomy: Autonomy;
  graphPath: string;
  onRefresh: () => void;
};
const fields: [keyof AutonomyBudget, string][] = [
  ['parallel', 'Agents at once'],
  ['workerMinutes', 'Minutes per agent'],
  ['runMinutes', 'Minutes per run'],
  ['tokens', 'Tokens'],
];

export function AutonomySwitch({
  autonomy,
  graphPath,
  onRefresh,
}: ControlProps) {
  // Retain edits across polling; untouched fields follow the server's budget.
  const [draft, setDraft] = useState<
    Partial<Record<keyof AutonomyBudget, string>>
  >({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function toggle() {
    setPending(true);
    setError('');
    const budget = Object.fromEntries(
      fields.map(([key]) => [key, Number(draft[key] ?? autonomy.budget[key])]),
    );
    try {
      await request(
        `${graphPath}/autonomy`,
        autonomy.on ? { on: false } : { on: true, budget },
      );
      setDraft({});
      onRefresh();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="autonomy-controls">
      <div className="session-switch">
        <label>
          <input
            type="checkbox"
            role="switch"
            checked={autonomy.on}
            disabled={pending}
            onChange={() => void toggle()}
          />
          <span className="switch-track" aria-hidden="true" />
          <strong>Autonomous mode</strong>
        </label>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="autonomy-budget">
        {fields.map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              min="1"
              step="1"
              value={
                autonomy.on
                  ? autonomy.budget[key]
                  : (draft[key] ?? autonomy.budget[key])
              }
              disabled={autonomy.on || pending}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  [key]: event.target.value,
                }))
              }
            />
          </label>
        ))}
      </div>
      <p className="hint">
        Agents start swarm work within these limits. Gates still wait for you.
      </p>
    </div>
  );
}

export function showAutonomyChip({ autonomy, work }: WorkView): boolean {
  return (
    autonomy.on ||
    !!(autonomy.since && autonomy.stoppedReason) ||
    work.some((row) => row.result === 'queued' || row.result === 'running')
  );
}

export function AutonomyChip({
  autonomy,
  work,
  graphPath,
  onRefresh,
}: ControlProps & { work: WorkView['work'] }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const running = work.filter((row) => row.result === 'running').length;
  const queued = work.filter((row) => row.result === 'queued').length;
  const live = running + queued;
  if (!showAutonomyChip({ autonomy, work })) return null;
  const { used, budget } = autonomy;
  // Only the server accounts completed runs with unknown token usage.
  const unknown = used.tokensUnknownRuns;
  const tokens = tokenUsage(used.tokens, budget.tokens, unknown);
  let text: string;
  if (autonomy.on) {
    text = `Autonomous · ${compactNumber(used.minutes)} of ${compactNumber(budget.runMinutes)} min · ${running} of ${budget.parallel} agents${tokens ? ` · ${tokens}` : ''}`;
  } else {
    const reason = autonomy.stoppedReason;
    text = reason
      ? /^stopped/i.test(reason)
        ? reason
        : `Stopped: ${
            reason === 'tokens budget exhausted'
              ? `${compactNumber(used.tokens, true)} of ${compactNumber(budget.tokens)} tokens measured${unknown ? ` · ${unknownRuns(unknown)}` : ''}`
              : reason === 'runMinutes budget exhausted'
                ? `${compactNumber(used.minutes)} of ${compactNumber(budget.runMinutes)} min used`
                : reason
          }`
      : '';
    text = [
      text,
      running
        ? `${running} ${running === 1 ? 'agent' : 'agents'} still running`
        : '',
      queued ? `${queued} queued` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  async function stop() {
    setPending(true);
    setError('');
    try {
      await request(`${graphPath}/autonomy/stop`, {});
      onRefresh();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <span className="working-pill autonomy-chip">
      <span>{text}</span>
      {(autonomy.on || live > 0) && (
        <button
          className="quiet"
          disabled={pending}
          onClick={() => void stop()}
        >
          Stop
        </button>
      )}
      {error && (
        <span className="error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}
