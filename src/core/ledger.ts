import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { safePath } from './files.js';

type Sqlite = typeof import('node:sqlite');
export type LedgerDb = import('node:sqlite').DatabaseSync;
export interface Ledger {
  readonly path: string;
  readonly readOnly: boolean;
  readonly db: LedgerDb;
  /** Runs `apply` in one short BEGIN IMMEDIATE transaction. */
  write<T>(apply: (db: LedgerDb) => T): T;
  close(): void;
}

export const BUSY_TIMEOUT_MS = 5000;

// Forward-only: append a step, never edit or remove one. Step n moves the
// schema from version n to n + 1 (PRAGMA user_version).
const MIGRATIONS: readonly string[] = [
  `CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    graph TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    status TEXT NOT NULL,
    budget INTEGER,
    used INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    run TEXT,
    parent_id TEXT,
    role TEXT NOT NULL,
    harness TEXT,
    model TEXT,
    node TEXT,
    item TEXT,
    worktree TEXT,
    branch TEXT,
    pid INTEGER,
    status TEXT NOT NULL,
    claimed_done_at TEXT,
    verified_done_at TEXT,
    started_at TEXT,
    heartbeat_at TEXT,
    ended_at TEXT,
    tokens INTEGER
  ) STRICT;
  CREATE INDEX agents_run ON agents (run);
  CREATE INDEX agents_parent ON agents (parent_id);
  CREATE TABLE verdicts (
    agent TEXT NOT NULL,
    reviewer_agent TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('GO', 'NO_GO')),
    file TEXT,
    at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX verdicts_agent_head ON verdicts (agent, head_sha);
  CREATE TABLE capabilities (
    id TEXT PRIMARY KEY,
    agent TEXT,
    role TEXT NOT NULL,
    run TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    ops TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT
  ) STRICT;
  CREATE TABLE nonces (
    hash TEXT PRIMARY KEY,
    run TEXT,
    gate TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    used_at TEXT
  ) STRICT;`,
  // Slice 10: spawn queue and orchestrator turns. budget is the agent's carved
  // token share (NULL: unlimited); origin is 'spawn' only on spawn-queue rows,
  // which the hierarchy launcher alone starts ('mirror' for every other row);
  // repo is a spawned worker's repository; claimed_by/claimed_at record the
  // launcher that moved the row to 'starting'; pid_start is the turn
  // process's start time (a pid alone may be reused); launch_nonce names the
  // pid file of a launch in flight; turn_tokens is the last
  // turn's usage (NULL: unknown) until the graph budget took it, which
  // charged_turn records; turn_seen is the state
  // signature its last turn started from, so only a change relaunches it.
  `ALTER TABLE agents ADD COLUMN origin TEXT NOT NULL DEFAULT 'mirror';
  ALTER TABLE agents ADD COLUMN claimed_by TEXT;
  ALTER TABLE agents ADD COLUMN claimed_at TEXT;
  ALTER TABLE agents ADD COLUMN pid_start TEXT;
  ALTER TABLE agents ADD COLUMN launch_nonce TEXT;
  ALTER TABLE agents ADD COLUMN turn_tokens INTEGER;
  ALTER TABLE agents ADD COLUMN charged_turn INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE agents ADD COLUMN repo TEXT;
  ALTER TABLE agents ADD COLUMN budget INTEGER;
  ALTER TABLE agents ADD COLUMN brief TEXT;
  ALTER TABLE agents ADD COLUMN note TEXT;
  ALTER TABLE agents ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE agents ADD COLUMN turn_started_at TEXT;
  ALTER TABLE agents ADD COLUMN turn_ended_at TEXT;
  ALTER TABLE agents ADD COLUMN turn_seen TEXT;`,
];
export const SCHEMA_VERSION = MIGRATIONS.length;

let sqlite: Sqlite | undefined;
// node:sqlite is experimental on Node 22 and warns once on first load. Hide
// only that warning; every other warning still reaches the default handler.
function loadSqlite(): Sqlite {
  if (sqlite) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest: unknown[]) {
    const message = typeof warning === 'string' ? warning : warning.message;
    const type =
      typeof rest[0] === 'string'
        ? rest[0]
        : (rest[0] as { type?: string } | undefined)?.type;
    if (type === 'ExperimentalWarning' && message.includes('SQLite')) return;
    return (emit as (...args: unknown[]) => void).call(
      process,
      warning,
      ...rest,
    );
  } as typeof process.emitWarning;
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite') as Sqlite;
  } finally {
    process.emitWarning = emit;
  }
  return sqlite;
}

export function ledgerPath(product: string) {
  return safePath(product, '.mg', 'ledger.db');
}
function version(db: LedgerDb) {
  return Number(
    (db.prepare('PRAGMA user_version').get() as { user_version: number })
      .user_version,
  );
}
export function schemaVersion(ledger: Ledger) {
  return version(ledger.db);
}

// Switching the journal mode ignores busy_timeout, so two first opens can
// collide. WAL persists in the file; retry the switch until the same deadline.
function enableWal(db: LedgerDb, busyTimeoutMs: number) {
  const deadline = Date.now() + busyTimeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      const row = db.prepare('PRAGMA journal_mode = WAL').get() as {
        journal_mode: string;
      };
      if (row.journal_mode === 'wal') return;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
    }
    if (Date.now() > deadline) throw new Error('Ledger could not enable WAL');
    Atomics.wait(pause, 0, 0, 10);
  }
}

function migrate(ledger: Ledger) {
  // A current ledger needs no write lock, so opening never waits on a writer.
  if (version(ledger.db) === SCHEMA_VERSION) return;
  ledger.write((db) => {
    // Read inside the write lock so two openers never apply a step twice.
    const current = version(db);
    if (current > SCHEMA_VERSION)
      throw new Error(
        `Ledger schema ${current} is newer than this version supports (${SCHEMA_VERSION})`,
      );
    for (let step = current; step < SCHEMA_VERSION; step++)
      db.exec(MIGRATIONS[step]);
    if (current !== SCHEMA_VERSION)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

/**
 * Opens `<product>/.mg/ledger.db`. A writable open creates the file, turns on
 * WAL and applies pending migrations. A read-only open needs an existing
 * ledger at the current schema and never writes; the directory must stay
 * writable for the WAL `-shm` file.
 */
export function openLedger(
  product: string,
  options: { readOnly?: boolean; busyTimeoutMs?: number } = {},
): Ledger {
  const readOnly = options.readOnly === true;
  const busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0)
    throw new Error('busyTimeoutMs must be a non-negative integer');
  const path = ledgerPath(product);
  if (readOnly && !existsSync(path)) throw new Error(`No ledger at ${path}`);
  if (!readOnly) mkdirSync(safePath(product, '.mg'), { recursive: true });
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path, { readOnly });
  // Own flags: isOpen and isTransaction need Node 22.15 and 22.16.
  let writing = false,
    open = true;
  const ledger: Ledger = {
    path,
    readOnly,
    db,
    write(apply) {
      if (readOnly) throw new Error('Ledger is open read-only');
      if (writing) throw new Error('Ledger writes do not nest');
      writing = true;
      try {
        // A busy failure here leaves no transaction open, only the flag reset.
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = apply(db);
          db.exec('COMMIT');
          return result;
        } catch (error) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // SQLite may already have rolled back (for example on SQLITE_FULL).
          }
          throw error;
        }
      } finally {
        writing = false;
      }
    },
    close() {
      if (open) db.close();
      open = false;
    },
  };
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    if (readOnly) {
      const current = version(db);
      if (current !== SCHEMA_VERSION)
        throw new Error(
          `Ledger schema ${current} does not match ${SCHEMA_VERSION}; open it writable to migrate`,
        );
    } else {
      enableWal(db, busyTimeoutMs);
      db.exec('PRAGMA synchronous = NORMAL');
      migrate(ledger);
    }
  } catch (error) {
    ledger.close();
    throw error;
  }
  return ledger;
}
