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
  /** The adapter may only review (Antigravity); allowUnsandboxed cannot lift it. */
  reviewerOnly?: boolean;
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
 * Keep only a version token that starts the first output line, optionally
 * after the CLI's own name (`codex-cli 4.5.6`, `agy 1.5.12`, `v2.1.0`), so the
 * response can never carry paths, env or a secret that merely looks numeric
 * (`TOKEN: 1.2.3`, `KEY=1.2.3`).
 */
export function versionToken(output: string, names: string[] = []) {
  const line = output.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const prefix = names
    .filter((n) => /^[a-z][a-z0-9-]*$/.test(n))
    .map((n) => `${n}(?:-cli)?\\s+`)
    .join('|');
  return new RegExp(
    `^\\s*(?:${prefix || '(?!)'})?v?(\\d{1,6}\\.\\d{1,6}(?:\\.\\d{1,6})?(?:-[0-9A-Za-z.]{1,32})?)(?=$|\\s)`,
  ).exec(line)?.[1];
}
function version(command: string[], names: string[]) {
  return new Promise<string | null>((done) => {
    const child = execFile(
      command[0],
      command.slice(1),
      { encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024 },
      (error, stdout) =>
        done(error ? null : (versionToken(stdout, names) ?? null)),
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
        ? await version(adapter.versionCommand, [adapter.id, bin!])
        : null,
    testedVersion: adapter.sandbox.testedVersion,
    sandboxed: adapter.sandbox.sandboxed,
    readOnlyEnforced: adapter.sandbox.readOnlyEnforced,
    reviewerOnly:
      adapter.roles?.length === 1 && adapter.roles[0] === 'reviewer',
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
