import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  DEFAULT_TTL_MS,
  ROLE_OPS,
  ROLES,
  allowedOps,
  issueCapability,
  listCapabilities,
  revokeCapability,
  revokeRun,
  verifyCapability,
} from '../src/core/capabilities.js';
import { type Ledger, openLedger } from '../src/core/ledger.js';
import { fixture } from './helpers.js';

let f: ReturnType<typeof fixture>, ledger: Ledger;
const addRun = (id: string, graph = 'work') =>
  ledger.write((db) =>
    db
      .prepare(
        'INSERT INTO runs (id, graph, started_at, status) VALUES (?, ?, ?, ?)',
      )
      .run(id, graph, '2026-12-31T09:00:00.000Z', 'running'),
  );
const addAgent = (id: string, run: string, role: string, status = 'running') =>
  ledger.write((db) =>
    db
      .prepare('INSERT INTO agents (id, run, role, status) VALUES (?, ?, ?, ?)')
      .run(id, run, role, status),
  );
beforeEach(() => {
  f = fixture();
  ledger = openLedger(f.root);
  addRun('r1');
  addRun('r2', 'other');
  for (const run of ['r1', 'r2'])
    for (const role of ['orchestrator', 'child', 'worker'])
      addAgent(`${role}-${run}`, run, role);
});
afterEach(() => {
  ledger.close();
  f.cleanup();
});
const now = new Date('2026-12-31T10:00:00.000Z');
const later = (ms: number) => new Date(now.getTime() + ms);

it('issues a random token and stores only its hash', () => {
  const a = issueCapability(ledger, {
    role: 'orchestrator',
    run: 'r1',
    agent: 'orchestrator-r1',
    now,
  });
  const b = issueCapability(ledger, {
    agent: 'orchestrator-r1',
    role: 'orchestrator',
    run: 'r1',
    now,
  });
  expect(a.token).toMatch(/^mgc_[A-Za-z0-9_-]{43}$/);
  expect(a.token).not.toBe(b.token);
  expect(a.capability).toMatchObject({
    role: 'orchestrator',
    run: 'r1',
    agent: 'orchestrator-r1',
    graph: 'work',
    ops: [...ROLE_OPS.orchestrator],
    expiresAt: later(DEFAULT_TTL_MS).toISOString(),
    revokedAt: null,
  });
  const rows = ledger.db.prepare('SELECT * FROM capabilities').all() as Record<
    string,
    unknown
  >[];
  expect(rows).toHaveLength(2);
  const dump = JSON.stringify(rows);
  expect(dump).not.toContain(a.token);
  expect(dump).not.toContain(a.token.slice(4));
  expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
});

it('verifies role, run and ops of a live token', () => {
  const { token, capability } = issueCapability(ledger, {
    agent: 'a1',
    role: 'master',
    run: 'r1',
    ttlMs: 60_000,
    now,
  });
  expect(verifyCapability(ledger, token, { now })).toEqual({
    ok: true,
    capability,
  });
  expect(
    verifyCapability(ledger, token, { op: 'gate.chat-approve', now }).ok,
  ).toBe(true);
  // Master refusals: no workers, no node updates.
  for (const op of ['agent.spawn.worker', 'node.update', 'repo.action'])
    expect(verifyCapability(ledger, token, { op, now })).toEqual({
      ok: false,
      reason: 'op',
    });
});

it('rejects unknown, malformed, expired and revoked tokens', () => {
  const { token, capability } = issueCapability(ledger, {
    agent: 'worker-r1',
    role: 'worker',
    run: 'r1',
    ttlMs: 1000,
    now,
  });
  const unknown = { ok: false, reason: 'unknown' };
  for (const bad of [
    undefined,
    '',
    'mgc_short',
    `${token}x`,
    token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'),
    42,
  ])
    expect(verifyCapability(ledger, bad, { now })).toEqual(unknown);
  expect(verifyCapability(ledger, token, { now: later(999) }).ok).toBe(true);
  expect(verifyCapability(ledger, token, { now: later(1000) })).toEqual({
    ok: false,
    reason: 'expired',
  });
  expect(revokeCapability(ledger, capability.id, now)).toBe(true);
  expect(revokeCapability(ledger, capability.id, now)).toBe(false);
  expect(revokeCapability(ledger, 'cap_missing', now)).toBe(false);
  expect(verifyCapability(ledger, token, { now })).toEqual({
    ok: false,
    reason: 'revoked',
  });
});

it('keeps ops inside the role allow-list', () => {
  const { token, capability } = issueCapability(ledger, {
    run: 'r1',
    agent: 'child-r1',
    role: 'child',
    ops: ['read', 'heartbeat', 'read'],
    now,
  });
  expect(capability.ops).toEqual(['read', 'heartbeat']);
  expect(verifyCapability(ledger, token, { op: 'heartbeat', now }).ok).toBe(
    true,
  );
  expect(verifyCapability(ledger, token, { op: 'node.update', now })).toEqual({
    ok: false,
    reason: 'op',
  });
  expect(() =>
    issueCapability(ledger, {
      run: 'r1',
      agent: 'child-r1',
      role: 'child',
      ops: ['agent.spawn.child'],
    }),
  ).toThrow(/may not hold: agent.spawn.child/);
  expect(() =>
    issueCapability(ledger, {
      run: 'r1',
      agent: 'worker-r1',
      role: 'worker',
      ops: ['graph.write'],
    }),
  ).toThrow(/may not hold/);
  expect(() =>
    issueCapability(ledger, {
      run: 'r1',
      agent: 'worker-r1',
      role: 'worker',
      ops: [],
    }),
  ).toThrow(/at least one op/);
  expect(() =>
    issueCapability(ledger, {
      run: 'r1',
      agent: 'a1',
      role: 'admin' as 'worker',
      now,
    }),
  ).toThrow(/Unknown role/);
  for (const ttlMs of [0, -1, 1.5])
    expect(() =>
      issueCapability(ledger, {
        run: 'r1',
        agent: 'worker-r1',
        role: 'worker',
        ttlMs,
      }),
    ).toThrow(/ttlMs/);
  // A row widened by hand still grants nothing beyond the role list.
  ledger.db
    .prepare('UPDATE capabilities SET ops = ? WHERE id = ?')
    .run(JSON.stringify(['read', 'agent.spawn.child']), capability.id);
  expect(
    verifyCapability(ledger, token, { op: 'agent.spawn.child', now }),
  ).toEqual({ ok: false, reason: 'op' });
});

it('allow-lists follow the hierarchy', () => {
  expect(ROLES).toEqual(['master', 'orchestrator', 'child', 'worker']);
  expect(allowedOps('master')).not.toContain('agent.spawn.worker');
  expect(allowedOps('master')).not.toContain('node.update');
  expect(allowedOps('orchestrator')).toContain('agent.spawn.child');
  expect(allowedOps('child')).not.toContain('agent.spawn.child');
  expect(allowedOps('child')).not.toContain('graph.write');
  for (const role of ['orchestrator', 'child', 'worker'] as const)
    expect(allowedOps(role)).not.toContain('gate.chat-approve');
  expect(allowedOps('worker')).toEqual(['read', 'heartbeat', 'self.report']);
});

it('lists and revokes by run without exposing hashes', () => {
  const a = issueCapability(ledger, {
    agent: 'a1',
    role: 'master',
    run: 'r1',
    now,
  });
  const b = issueCapability(ledger, {
    agent: 'worker-r1',
    role: 'worker',
    run: 'r1',
    ttlMs: 1000,
    now,
  });
  const c = issueCapability(ledger, {
    agent: 'worker-r2',
    role: 'worker',
    run: 'r2',
    now,
  });
  const listed = listCapabilities(ledger, 'r1');
  expect(listed.map((cap) => cap.id)).toEqual([
    b.capability.id,
    a.capability.id,
  ]);
  expect(JSON.stringify(listed)).not.toMatch(/hash|[0-9a-f]{64}/);
  expect(revokeRun(ledger, 'r1', now)).toBe(2);
  expect(revokeRun(ledger, 'r1', now)).toBe(0);
  expect(verifyCapability(ledger, a.token, { now }).ok).toBe(false);
  expect(verifyCapability(ledger, c.token, { now }).ok).toBe(true);
  expect(listCapabilities(ledger, 'r1').every((cap) => cap.revokedAt)).toBe(
    true,
  );
});

it('verifies on a read-only ledger', () => {
  const { token } = issueCapability(ledger, {
    run: 'r1',
    agent: 'worker-r1',
    role: 'worker',
    now,
  });
  const reader = openLedger(f.root, { readOnly: true });
  try {
    expect(verifyCapability(reader, token, { now }).ok).toBe(true);
    expect(() =>
      issueCapability(reader, {
        run: 'r1',
        agent: 'worker-r1',
        role: 'worker',
      }),
    ).toThrow(/read-only/);
  } finally {
    reader.close();
  }
});

it('requires a live run and an agent at issuance', () => {
  const issue = (input: { run: string; agent: string }) =>
    issueCapability(ledger, { role: 'worker', ...input, now });
  expect(() => issue({ run: '', agent: 'a1' })).toThrow(/needs a run/);
  expect(() => issue({ run: 'r1', agent: ' ' })).toThrow(/needs an agent/);
  expect(() =>
    issueCapability(ledger, { role: 'worker' } as unknown as Parameters<
      typeof issueCapability
    >[1]),
  ).toThrow(/needs a run/);
  expect(() => issue({ run: 'missing', agent: 'a1' })).toThrow(
    /Unknown run: missing/,
  );
  ledger.db.prepare("UPDATE runs SET status = 'done' WHERE id = 'r2'").run();
  expect(() => issue({ run: 'r2', agent: 'worker-r2' })).toThrow(/not live/);
  expect(
    (
      ledger.db.prepare('SELECT count(*) AS n FROM capabilities').get() as {
        n: number;
      }
    ).n,
  ).toBe(0);
});

it('checks the presented scope', () => {
  const { token } = issueCapability(ledger, {
    role: 'orchestrator',
    run: 'r1',
    agent: 'orchestrator-r1',
    now,
  });
  expect(
    verifyCapability(ledger, token, {
      scope: {
        run: 'r1',
        agent: 'orchestrator-r1',
        graph: 'work',
        role: 'orchestrator',
      },
      now,
    }).ok,
  ).toBe(true);
  for (const scope of [
    { run: 'r2' },
    { agent: 'o2' },
    { graph: 'other' },
    { role: 'master' as const },
  ])
    expect(verifyCapability(ledger, token, { scope, now })).toEqual({
      ok: false,
      reason: 'scope',
    });
});

it('refuses every token of an ended run', () => {
  const a = issueCapability(ledger, {
    role: 'orchestrator',
    run: 'r1',
    agent: 'orchestrator-r1',
    now,
  });
  const b = issueCapability(ledger, {
    role: 'worker',
    run: 'r2',
    agent: 'worker-r2',
    now,
  });
  ledger.db
    .prepare('UPDATE runs SET ended_at = ? WHERE id = ?')
    .run(now.toISOString(), 'r1');
  expect(verifyCapability(ledger, a.token, { now })).toEqual({
    ok: false,
    reason: 'ended',
  });
  ledger.db
    .prepare("UPDATE runs SET status = 'cancelled' WHERE id = 'r2'")
    .run();
  expect(verifyCapability(ledger, b.token, { now })).toEqual({
    ok: false,
    reason: 'ended',
  });
  // A run row that disappeared ends its capabilities too.
  ledger.db
    .prepare("UPDATE runs SET status = 'running', ended_at = NULL")
    .run();
  ledger.db.prepare("DELETE FROM runs WHERE id = 'r1'").run();
  expect(verifyCapability(ledger, a.token, { now }).ok).toBe(false);
  expect(verifyCapability(ledger, b.token, { now }).ok).toBe(true);
});

it('fails closed on run states outside the allow-list', () => {
  const { token } = issueCapability(ledger, {
    role: 'worker',
    run: 'r1',
    agent: 'worker-r1',
    now,
  });
  for (const status of ['paused-by-someone', 'RUNNING', '', 'done']) {
    ledger.db.prepare("UPDATE runs SET status = ? WHERE id = 'r1'").run(status);
    expect(verifyCapability(ledger, token, { now })).toEqual({
      ok: false,
      reason: 'ended',
    });
    expect(() =>
      issueCapability(ledger, {
        role: 'worker',
        run: 'r1',
        agent: 'worker-r1',
        now,
      }),
    ).toThrow(/not live/);
  }
  ledger.db.prepare("UPDATE runs SET status = 'running' WHERE id = 'r1'").run();
  expect(verifyCapability(ledger, token, { now }).ok).toBe(true);
});

it('binds a non-master capability to a live agent of its run and role', () => {
  const issue = (role: 'orchestrator' | 'child' | 'worker', agent: string) =>
    issueCapability(ledger, { role, run: 'r1', agent, now });
  expect(() => issue('worker', 'nobody')).toThrow(/Unknown agent: nobody/);
  expect(() => issue('worker', 'worker-r2')).toThrow(/not a worker of run r1/);
  expect(() => issue('orchestrator', 'worker-r1')).toThrow(
    /not a orchestrator of run r1/,
  );
  addAgent('done-worker', 'r1', 'worker', 'delivered');
  expect(() => issue('worker', 'done-worker')).toThrow(/not live/);
  addAgent('queued-worker', 'r1', 'worker', 'queued');
  const { token } = issue('worker', 'queued-worker');
  expect(verifyCapability(ledger, token, { now }).ok).toBe(true);
  // The agent ending (ended_at or a non-live status) ends its capability.
  ledger.db
    .prepare("UPDATE agents SET ended_at = ? WHERE id = 'queued-worker'")
    .run(now.toISOString());
  expect(verifyCapability(ledger, token, { now })).toEqual({
    ok: false,
    reason: 'ended',
  });
  const other = issue('child', 'child-r1');
  ledger.db
    .prepare("UPDATE agents SET status = 'stopped' WHERE id = 'child-r1'")
    .run();
  expect(verifyCapability(ledger, other.token, { now })).toEqual({
    ok: false,
    reason: 'ended',
  });
  const gone = issue('orchestrator', 'orchestrator-r1');
  ledger.db.prepare("DELETE FROM agents WHERE id = 'orchestrator-r1'").run();
  expect(verifyCapability(ledger, gone.token, { now })).toEqual({
    ok: false,
    reason: 'ended',
  });
});

it('allows one live master capability per run, without an agents row', () => {
  const master = (run = 'r1', at = now) =>
    issueCapability(ledger, {
      role: 'master',
      run,
      agent: 'session-1',
      ttlMs: 1000,
      now: at,
    });
  const first = master();
  expect(verifyCapability(ledger, first.token, { now }).ok).toBe(true);
  expect(() => master()).toThrow(/already has a live master/);
  expect(master('r2').capability.run).toBe('r2');
  // Replaceable once the previous one is revoked or expired.
  revokeCapability(ledger, first.capability.id, now);
  const second = master();
  expect(() => master('r1', later(999))).toThrow(/already has a live master/);
  expect(master('r1', later(1000)).capability.id).not.toBe(
    second.capability.id,
  );
});
