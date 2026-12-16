import { harnessInfo } from './graph/parse.js';
import { Icon } from './Icon.js';
export function Avatar({
  agent,
  role,
  human = false,
}: {
  agent?: string;
  role?: string;
  human?: boolean;
}) {
  const info = harnessInfo(agent, role);
  return (
    <span
      aria-hidden="true"
      className={`avatar harness-${info.harness} ${human ? 'avatar-human' : ''}`}
    >
      {human ? <Icon name="human" /> : info.initial}
    </span>
  );
}
