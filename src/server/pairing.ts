/**
 * `mg master attach` pairing (plan §2, slice 9b). A plugin session asks to
 * become the master of a live run; the server keeps the request in memory
 * and shows it in the UI without its code. The operator types the code the
 * CLI printed; only a matching code issues the master capability, which the
 * server writes to $METAENGINEER_HOME/.secrets/<product>/master-<run>.token
 * and never returns. One master per run: a run with a live master capability
 * or a pending request refuses another attach until detach or expiry.
 */
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import {
  issueCapability,
  listCapabilities,
  revokeCapability,
  verifyCapability,
  type Capability,
} from '../core/capabilities.js';
import type { Ledger } from '../core/ledger.js';
import {
  attachedRuns,
  masterTokenPath,
  readMasterToken,
  removeMasterToken,
  validRunId,
  writeMasterToken,
} from '../core/secrets.js';

export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 3;
const MAX_PENDING = 20;
// No 0/O, 1/I/L: the operator copies the code by eye.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CLIENT = /^[a-z][a-z0-9-]{0,31}$/;

export type PairingStatus = 'pending' | 'approved' | 'denied' | 'expired';
interface Pairing {
  id: string;
  product: string;
  run: string;
  graph: string;
  client: string;
  code: string;
  createdAt: string;
  expiresAt: string;
  status: PairingStatus;
  attempts: number;
  tokenFile?: string;
}
/** What the UI sees: never the code. */
export type PairingView = Omit<Pairing, 'code' | 'tokenFile'>;

export class PairingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function newCode() {
  let code = '';
  for (let i = 0; i < 6; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}
const normalise = (code: string) =>
  code.toUpperCase().replace(/[^A-Z0-9]/g, '');
function sameCode(a: string, b: string) {
  const x = Buffer.from(normalise(a)),
    y = Buffer.from(normalise(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
function view(request: Pairing): PairingView {
  const { id, product, run, graph, client, createdAt, expiresAt, status } =
    request;
  return {
    id,
    product,
    run,
    graph,
    client,
    createdAt,
    expiresAt,
    status,
    attempts: request.attempts,
  };
}

export function liveMaster(
  ledger: Ledger,
  run: string,
  now = new Date(),
): Capability | undefined {
  return listCapabilities(ledger, run).find(
    (cap) =>
      cap.role === 'master' &&
      cap.revokedAt === null &&
      Date.parse(cap.expiresAt) > now.getTime(),
  );
}
/**
 * Removes master token files whose capability no longer verifies (revoked,
 * expired, run ended, unknown), so a token file always means a live master.
 */
export function pruneMasterTokens(
  home: string,
  product: string,
  ledger: Ledger,
  now = new Date(),
): string[] {
  const removed: string[] = [];
  for (const run of attachedRuns(home, product)) {
    let token: string | undefined;
    try {
      token = readMasterToken(home, product, run);
    } catch {
      continue; // A symlink or unreadable file is left for the operator.
    }
    if (
      token === undefined ||
      !verifyCapability(ledger, token, {
        scope: { run, role: 'master' },
        now,
      }).ok
    ) {
      removeMasterToken(home, product, run);
      removed.push(run);
    }
  }
  return removed;
}
function liveRuns(ledger: Ledger) {
  return ledger.db
    .prepare(
      "SELECT id, graph FROM runs WHERE status = 'running' AND ended_at IS NULL ORDER BY started_at, id",
    )
    .all() as { id: string; graph: string }[];
}

export function createPairings(
  home: string,
  clock: () => Date = () => new Date(),
) {
  const requests = new Map<string, Pairing>();
  function sweep() {
    const now = clock().getTime();
    for (const request of requests.values()) {
      if (request.status === 'pending' && Date.parse(request.expiresAt) <= now)
        request.status = 'expired';
      // Keep decided requests a while so the CLI can read the outcome.
      if (
        request.status !== 'pending' &&
        Date.parse(request.expiresAt) + PAIRING_TTL_MS <= now
      )
        requests.delete(request.id);
    }
  }
  function get(product: string, id: string) {
    sweep();
    const request = requests.get(id);
    if (!request || request.product !== product)
      throw new PairingError(404, 'unknown_pairing', 'Unknown pairing request');
    return request;
  }

  return {
    /** Agent side, unauthenticated: returns the code once, to the CLI. */
    create(
      product: string,
      ledger: Ledger,
      input: { run?: string; client?: string },
    ) {
      sweep();
      pruneMasterTokens(home, product, ledger, clock());
      const client = input.client ?? 'shell';
      if (!CLIENT.test(client))
        throw new PairingError(400, 'invalid_request', 'Invalid client name');
      const runs = liveRuns(ledger);
      let run: { id: string; graph: string } | undefined;
      if (input.run !== undefined) {
        if (!validRunId(input.run))
          throw new PairingError(400, 'invalid_request', 'Invalid run id');
        run = runs.find((candidate) => candidate.id === input.run);
        if (!run)
          throw new PairingError(409, 'run_not_live', 'That run is not live');
      } else if (runs.length === 1) run = runs[0];
      else
        throw new PairingError(
          409,
          runs.length ? 'run_ambiguous' : 'no_live_run',
          runs.length
            ? `Several live runs (${runs.map((r) => r.id).join(', ')}): pass --run`
            : 'The product has no live run to attach to',
        );
      if (!validRunId(run.id))
        throw new PairingError(409, 'invalid_request', 'Run id not usable');
      if (liveMaster(ledger, run.id, clock()))
        throw new PairingError(
          409,
          'master_attached',
          `Run ${run.id} already has a master; detach it first or wait for it to expire`,
        );
      const pending = [...requests.values()].filter(
        (request) =>
          request.product === product && request.status === 'pending',
      );
      if (pending.some((request) => request.run === run.id))
        throw new PairingError(
          409,
          'pairing_pending',
          `A pairing request for run ${run.id} is already waiting in the UI`,
        );
      if (pending.length >= MAX_PENDING)
        throw new PairingError(429, 'too_many', 'Too many pairing requests');
      const now = clock();
      const request: Pairing = {
        id: `pair_${randomBytes(16).toString('hex')}`,
        product,
        run: run.id,
        graph: run.graph,
        client,
        code: newCode(),
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + PAIRING_TTL_MS).toISOString(),
        status: 'pending',
        attempts: 0,
      };
      requests.set(request.id, request);
      return { ...view(request), code: request.code };
    },
    /** Agent side: the outcome and, once approved, where the token is. */
    poll(product: string, id: string) {
      const request = get(product, id);
      return {
        ...view(request),
        ...(request.tokenFile ? { tokenFile: request.tokenFile } : {}),
      };
    },
    /** Operator side (startup token): pending requests, without codes. */
    list(product: string): PairingView[] {
      sweep();
      return [...requests.values()]
        .filter(
          (request) =>
            request.product === product && request.status === 'pending',
        )
        .map(view);
    },
    /** Operator side: approve only with the matching code; deny always works. */
    decide(
      product: string,
      ledger: Ledger,
      id: string,
      decision: 'approve' | 'deny',
      code?: string,
    ): PairingView {
      const request = get(product, id);
      if (request.status !== 'pending')
        throw new PairingError(
          409,
          'pairing_decided',
          `This request is already ${request.status}`,
        );
      if (decision === 'deny') {
        request.status = 'denied';
        return view(request);
      }
      if (typeof code !== 'string' || !sameCode(code, request.code)) {
        request.attempts++;
        if (request.attempts >= MAX_CODE_ATTEMPTS) request.status = 'denied';
        throw new PairingError(
          403,
          'code_mismatch',
          request.status === 'denied'
            ? 'Wrong code again: the request was denied. Run mg master attach again.'
            : 'The code does not match the one mg master attach printed',
        );
      }
      if (liveMaster(ledger, request.run, clock()))
        throw new PairingError(
          409,
          'master_attached',
          `Run ${request.run} already has a master`,
        );
      const { capability, token } = issueCapability(ledger, {
        role: 'master',
        run: request.run,
        agent: `master-${request.client}`,
        now: clock(),
      });
      try {
        request.tokenFile = writeMasterToken(home, product, request.run, token);
      } catch (error) {
        revokeCapability(ledger, capability.id);
        throw error;
      }
      request.status = 'approved';
      return view(request);
    },
  };
}
export type Pairings = ReturnType<typeof createPairings>;

/** Detach: the master revokes its own capability and its token file goes. */
export function detachMaster(
  home: string,
  product: string,
  ledger: Ledger,
  cap: Capability,
) {
  if (cap.role !== 'master')
    throw new PairingError(403, 'op_denied', 'Only the master can detach');
  revokeCapability(ledger, cap.id);
  removeMasterToken(home, product, cap.run);
  return {
    run: cap.run,
    detached: true,
    tokenFile: masterTokenPath(home, product, cap.run),
  };
}
