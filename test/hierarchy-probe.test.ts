/**
 * Opt-in real probe (spends a few cents): one Claude orchestrator turn in the
 * orchestrator launch class calls `mg agent spawn` for one fake-harness
 * worker through the agent API and ends its turn.
 * MG_ORCHESTRATION_TESTS=claude npx vitest run test/hierarchy-probe.test.ts
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { createProduct } from '../src/core/products.js';
import { createGraph, writeGraph } from '../src/core/graphs.js';
import { turnOn } from '../src/core/autonomy.js';
import { openLedger } from '../src/core/ledger.js';
import { issueCapability } from '../src/core/capabilities.js';
import { getAgent, type AgentRow } from '../src/core/hierarchy.js';

const enabled = (process.env.MG_ORCHESTRATION_TESTS ?? '')
  .split(',')
  .map((id) => id.trim())
  .includes('claude');

it.skipIf(!enabled)(
  'claude: an orchestrator turn queues a worker with mg agent spawn',
  async () => {
    // Outside /tmp: Claude's sandbox treats its own temp folder specially.
    const root = realpathSync(mkdtempSync(join('/var/tmp', 'mg-probe-')));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync(
      'git',
      ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init'],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.invalid',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.invalid',
        },
      },
    );
    createProduct(home, {
      id: 'probe',
      name: 'probe',
      pattern: 'monorepo',
      repos: [{ name: 'app', path: repo, mode: 'existing' }],
      rules: '',
    });
    const dir = join(home, 'probe');
    createGraph(dir, 'task', { title: 'Task' });
    writeGraph(dir, 'task', 'flowchart TB\nbuild[Build]');
    const ledger = openLedger(dir);
    ledger.write((db) => {
      db.prepare(
        "INSERT INTO runs (id, graph, started_at, status, budget) VALUES ('r1', 'task', ?, 'running', 2000000)",
      ).run(new Date().toISOString());
      db.prepare(
        "INSERT INTO agents (id, run, role, status) VALUES ('m', 'r1', 'master', 'running')",
      ).run();
    });
    // One turn only, with a hard process-group deadline of 3 minutes.
    const app = await createApp({
      home,
      port: 0,
      hierarchy: { intervalMs: 3_600_000, maxTurns: 1 },
    });
    let orchestrator: AgentRow | undefined;
    let id = '';
    try {
      turnOn(dir, 'task', { workerMinutes: 3 });
      const { token } = issueCapability(ledger, {
        role: 'master',
        run: 'r1',
        agent: 'm',
      });
      const response = await fetch(`${app.origin}/api/agent/probe/spawn`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          role: 'orchestrator',
          harness: 'claude',
          model: 'haiku',
          brief:
            "This is an automated test. Run exactly this one shell command, then stop and reply 'done': mg agent spawn --role worker --harness fake --brief 'FAKE_WRITE out.txt ok' --json",
        }),
      });
      ({ id } = (await response.json()) as { id: string });
      const end = Date.now() + 240_000;
      await app.hierarchy.tick();
      while (getAgent(ledger.db, id)?.status === 'running') {
        if (Date.now() > end) throw new Error('turn did not end');
        await sleep(500);
      }
      await app.hierarchy.stop();
      await app.hierarchy.idle();
      orchestrator = getAgent(ledger.db, id);
      const workers = ledger.db
        .prepare("SELECT * FROM agents WHERE parent_id = ? AND role = 'worker'")
        .all(id) as unknown as AgentRow[];
      console.log(
        JSON.stringify({
          orchestrator: {
            status: orchestrator?.status,
            turns: orchestrator?.turns,
            tokens: orchestrator?.tokens,
            note: orchestrator?.note,
          },
          workers: workers.map((w) => ({
            harness: w.harness,
            status: w.status,
            origin: w.origin,
          })),
        }),
      );
      expect(orchestrator).toMatchObject({ turns: 1, status: 'stopped' });
      expect(workers).toHaveLength(1);
      expect(workers[0]).toMatchObject({
        harness: 'fake',
        origin: 'spawn',
        brief: 'FAKE_WRITE out.txt ok',
      });
    } finally {
      const pid = id ? getAgent(ledger.db, id)?.pid : null;
      if (pid)
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* Group already gone. */
        }
      const log = join(dir, '.mg', 'agents', id, 'turn-1.log');
      if (id && existsSync(log))
        console.log(
          readFileSync(log, 'utf8')
            .slice(-2000)
            .replace(/mgc_[A-Za-z0-9_-]{43}/g, 'mgc_…'),
        );
      await app.close();
      ledger.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  300_000,
);
