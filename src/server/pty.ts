import { createRequire } from 'node:module';
import type * as Pty from 'node-pty';

export type PtyModule = typeof Pty;
export type IPty = Pty.IPty;

/**
 * node-pty is an optional dependency: its native build can fail on a machine
 * without a compiler, and the CLI and server must still work then. Only
 * terminal sessions need it, so it is loaded on the first session start.
 */
export const ptyMissing =
  'Terminal sessions need node-pty, which is not installed or failed to ' +
  'build on this machine. Reinstall MetaEngineer Graph with a C++ toolchain ' +
  '(Python 3, make, a C++ compiler) to enable them; graphs, gates and the ' +
  'swarm work without it.';

const require = createRequire(import.meta.url);
let cached: PtyModule | undefined;

/** Returns node-pty, or throws a clear error when it cannot be loaded. */
export function loadPty(load?: () => PtyModule): PtyModule {
  if (!load && cached) return cached;
  try {
    const module = load ? load() : (require('node-pty') as PtyModule);
    if (typeof module?.spawn !== 'function')
      throw new Error('node-pty has no spawn function');
    if (!load) cached = module;
    return module;
  } catch (error) {
    throw new Error(
      `${ptyMissing} (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
}
