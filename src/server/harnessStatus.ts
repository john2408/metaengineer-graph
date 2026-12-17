import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { listHarnesses } from '../core/harnesses/index.js';
import type { HarnessAdapter } from '../core/harnesses/types.js';

/** What the browser may know about one harness CLI: no paths, no env. */
export interface HarnessStatus {
  id: string;
  /** The CLI binary is on the server's PATH (fake: bundled, always true). */
  found: boolean;
  /** First version-looking token of `<cli> --version`; null if unknown. */
  version: string | null;
  testedVersion: string | null;
  sandboxed: boolean;
  readOnlyEnforced: boolean;
  /** Can be started in a session terminal from New session. */
  interactive: boolean;
}
/** Harnesses the session terminal can start (mirrors terminal.ts). */
export const INTERACTIVE_HARNESSES = ['claude', 'codex', 'opencode'];
const TTL_MS = 5 * 60_000;

/** A plain PATH lookup: never runs anything, never resolves to a shell. */
export function onPath(bin: string, path = process.env.PATH ?? '') {
  if (!/^[A-Za-z0-9._-]+$/.test(bin)) return false;
  return path
    .split(delimiter)
    .filter((dir) => dir && isAbsolute(dir))
    .some((dir) => {
      try {
        const file = join(dir, bin);
        if (!statSync(file).isFile()) return false;
        accessSync(file, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}
/**
 * Keep only a standalone version token from the first output line, so the
 * response can never carry paths, env or a secret that merely looks numeric
 * (e.g. `TOKEN=1.2.3`): the token must start the line or follow a space, "(" or "v".
 */
export function versionToken(output: string) {
  const line = output.split(/\r?\n/).find((l) => l.trim()) ?? '';
  return /(?:^|[\s(v])(\d{1,6}\.\d{1,6}(?:\.\d{1,6})?(?:-[0-9A-Za-z.]{1,32})?)(?=$|[\s),])/.exec(
    line,
  )?.[1];
}
function version(command: string[]) {
  return new Promise<string | null>((done) => {
    const child = execFile(
      command[0],
      command.slice(1),
      { encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024 },
      (error, stdout) => done(error ? null : (versionToken(stdout) ?? null)),
    );
    // Close stdin so a CLI waiting for input sees EOF instead of hanging.
    child.stdin?.end();
  });
}
async function detect(adapter: HarnessAdapter): Promise<HarnessStatus> {
  const bin = adapter.versionCommand?.[0];
  const found = bin ? onPath(bin) : adapter.id === 'fake';
  return {
    id: adapter.id,
    found,
    version:
      found && adapter.versionCommand
        ? await version(adapter.versionCommand)
        : null,
    testedVersion: adapter.sandbox.testedVersion,
    sandboxed: adapter.sandbox.sandboxed,
    readOnlyEnforced: adapter.sandbox.readOnlyEnforced,
    interactive: INTERACTIVE_HARNESSES.includes(adapter.id),
  };
}
let cache: { at: number; value: Promise<HarnessStatus[]> } | undefined;
/** Detected built-in harnesses, cached so opening New session stays cheap. */
export function harnessStatus(now = Date.now()) {
  if (!cache || now - cache.at > TTL_MS)
    cache = { at: now, value: Promise.all(listHarnesses().map(detect)) };
  return cache.value;
}
export function clearHarnessStatus() {
  cache = undefined;
}
