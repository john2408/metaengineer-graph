import type { HostInfo } from '../core/types.js';
import type { ThemeMode } from './theme.js';
import { Icon } from './Icon.js';

export function ThemeSwitch({
  mode,
  onChange,
}: {
  mode: ThemeMode;
  onChange: (mode: ThemeMode) => void;
}) {
  const next = { system: 'light', light: 'dark', dark: 'system' } as const;
  const action = `Switch to ${next[mode]} theme`;
  return (
    <button
      type="button"
      className="theme-control"
      aria-label={action}
      title={`${mode[0].toUpperCase()}${mode.slice(1)} theme · ${action}`}
      onClick={() => onChange(next[mode])}
    >
      <Icon
        name={mode === 'system' ? 'monitor' : mode === 'light' ? 'sun' : 'moon'}
        size={18}
      />
    </button>
  );
}

export function HostStatus({
  connected,
  host,
}: {
  connected: boolean;
  host: HostInfo | null;
}) {
  return (
    <span
      className="connection"
      data-connected={connected}
      role="status"
      title={host?.reason ?? 'Host information is currently unavailable.'}
    >
      {connected ? (
        <>
          {host && <Icon name={host.kind === 'local' ? 'laptop' : 'server'} />}
          <span className="connection-label">
            {host
              ? host.kind === 'local'
                ? 'Local'
                : `Remote · ${host.hostname}`
              : 'Connected'}
          </span>
        </>
      ) : (
        'Reconnecting…'
      )}
    </span>
  );
}
