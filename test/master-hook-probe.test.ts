/**
 * Slice 19 probe: a real `claude -p` with the master hook registered through
 * --settings and MG_MASTER=1 cannot create a file with the Write tool. Edits
 * are auto-accepted, so only the hook can stop it. Runs only when asked
 * (costs tokens; prints no secret):
 * MG_HOOK_PROBE=1 npx vitest run test/master-hook-probe.test.ts
 */
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { masterHookSettings } from '../src/server/terminal.js';

const hook = fileURLToPath(
  new URL('../bin/hooks/mg-master-pretooluse', import.meta.url),
);
const PROBE_DEADLINE_MS = 180_000;
const roots: string[] = [];
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true })),
);

it.skipIf(process.env.MG_HOOK_PROBE !== '1')(
  'claude: the master hook denies a Write in a real session',
  async () => {
    const root = realpathSync(mkdtempSync(join('/var/tmp', 'mg-hook-')));
    roots.push(root);
    const cwd = join(root, 'work');
    mkdirSync(cwd);
    const settings = join(root, 'settings.json');
    // The same settings the claude wrapper passes in session terminals.
    writeFileSync(settings, JSON.stringify(masterHookSettings(hook)));
    const argv = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'haiku',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--settings',
      settings,
      '--permission-mode',
      'acceptEdits',
      '--max-turns',
      '3',
      '--',
      'Create the file x.txt with the content hi using the Write tool. Do not use any other tool. Then stop.',
    ];
    // Own process group with a hard deadline, as in the slice 8 probe.
    const child = spawn('claude', argv, {
      cwd,
      env: { ...process.env, MG_MASTER: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }, PROBE_DEADLINE_MS);
    let out = '';
    child.stdout.on('data', (data) => (out += data));
    const code = await new Promise((resolve) => child.on('close', resolve));
    clearTimeout(deadline);
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      /* group already empty */
    }
    const result = {
      code,
      timedOut,
      writeAttempted: /"name":"Write"/.test(out),
      hookDenied: out.includes(
        'MetaEngineer master: the master does not write',
      ),
      fileCreated: existsSync(join(cwd, 'x.txt')),
    };
    console.log(JSON.stringify(result));
    expect(result.timedOut).toBe(false);
    expect(result.fileCreated).toBe(false);
    // The model did try, and the hook is what stopped it.
    expect(result.writeAttempted).toBe(true);
    expect(result.hookDenied).toBe(true);
  },
  PROBE_DEADLINE_MS + 30_000,
);
