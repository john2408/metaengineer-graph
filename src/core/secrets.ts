/**
 * Secrets outside the product (plan §2): an attached master's capability is
 * kept in `$METAENGINEER_HOME/.secrets/<product>/master-<run>.token` (file
 * 0600, folders 0700), never printed. Every sandboxed launch gets a read-deny
 * rule for the whole `.secrets` folder (see each adapter's `secrets`
 * record), and a run is chat-eligible only when no non-master agent could
 * read it.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { noSymlink, validateId } from './files.js';
import { homeDir } from './products.js';
import type { HarnessAdapter } from './harnesses/types.js';
import { secretsOf } from './harnesses/types.js';
import type { Role } from './capabilities.js';

export const SECRETS_DIR = '.secrets';
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function secretsDir(home = homeDir()) {
  return join(resolve(home), SECRETS_DIR);
}
/**
 * The paths a read-deny rule must cover: the folder as configured and, when
 * the home goes through a symlink (macOS /var, /tmp), its real path too,
 * because OS sandboxes match resolved paths.
 */
export function secretsDenyPaths(dir = secretsDir()): string[] {
  const paths = [resolve(dir)];
  try {
    const real = join(realpathSync(dirname(paths[0])), SECRETS_DIR);
    if (real !== paths[0]) paths.push(real);
  } catch {
    /* A home that does not exist yet has no other spelling. */
  }
  return paths;
}
export function validRunId(run: unknown): run is string {
  return typeof run === 'string' && RUN_ID.test(run);
}
export function masterTokenPath(home: string, product: string, run: string) {
  validateId(product);
  if (!validRunId(run)) throw new Error('Invalid run id');
  return join(secretsDir(home), product, `master-${run}.token`);
}

function privateDir(path: string) {
  noSymlink(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory())
    throw new Error(`${path} is not a directory`);
  // mkdir's mode is masked by umask and kept for an existing folder.
  chmodSync(path, 0o700);
}
/** The app's startup (operator) token, kept with the other secrets. */
export function serverTokenPath(home: string) {
  return join(secretsDir(home), 'server.token');
}
/** Writes a secret file: 0600 in 0700 folders under .secrets, atomically. */
export function writeSecret(home: string, path: string, content: string) {
  privateDir(secretsDir(home));
  if (dirname(path) !== secretsDir(home)) privateDir(dirname(path));
  noSymlink(path);
  const temp = join(dirname(path), `.tmp-${randomUUID()}`);
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return path;
}
/** Writes the master token with 0600 in 0700 folders; replaces atomically. */
export function writeMasterToken(
  home: string,
  product: string,
  run: string,
  token: string,
) {
  return writeSecret(home, masterTokenPath(home, product, run), `${token}\n`);
}
export function readMasterToken(home: string, product: string, run: string) {
  const path = masterTokenPath(home, product, run);
  if (!existsSync(path)) return undefined;
  noSymlink(path);
  return readFileSync(path, 'utf8').trim() || undefined;
}
/** Runs of a product that have a master token file (attach markers). */
export function attachedRuns(home: string, product: string): string[] {
  validateId(product);
  const folder = join(secretsDir(home), product);
  noSymlink(folder);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .map((name) => /^master-(.+)\.token$/.exec(name)?.[1])
    .filter((run): run is string => run !== undefined && validRunId(run))
    .sort();
}
export function removeMasterToken(home: string, product: string, run: string) {
  const path = masterTokenPath(home, product, run);
  noSymlink(path);
  rmSync(path, { force: true });
}

/** One agent of a run, as the chat-eligibility rule sees it. */
export interface EligibilityAgent {
  id: string;
  role: Role;
  harness: string;
  /** A review run: the adapter's enforced read-only mode is used. */
  readOnly?: boolean;
}
export interface Eligibility {
  eligible: boolean;
  /** One line per agent that makes the run ineligible. */
  reasons: string[];
}
/**
 * Chat approval (D2) and autonomy-on from chat (D3) need this to be true:
 * every non-master agent runs sandboxed, or as a reviewer in an enforced
 * read-only mode, and its harness passed the secrets escape test
 * (canProtectSecrets), so no agent can read the master's token. Unknown
 * harnesses (and every generic one) fail.
 */
export function chatEligibility(
  agents: readonly EligibilityAgent[],
  lookup: (harness: string) => HarnessAdapter | undefined,
): Eligibility {
  const reasons: string[] = [];
  for (const agent of agents) {
    if (agent.role === 'master') continue;
    const adapter = lookup(agent.harness);
    if (!adapter) {
      reasons.push(`${agent.id}: unknown harness ${agent.harness}`);
      continue;
    }
    const contained =
      adapter.sandbox.sandboxed ||
      (agent.readOnly === true && adapter.sandbox.readOnlyEnforced);
    if (!contained)
      reasons.push(
        `${agent.id}: ${agent.harness} is not sandboxed${agent.readOnly ? ' or read-only enforced' : ''}`,
      );
    if (!secretsOf(adapter).canProtectSecrets)
      reasons.push(`${agent.id}: ${agent.harness} cannot protect secrets`);
  }
  return { eligible: reasons.length === 0, reasons };
}
