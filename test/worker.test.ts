import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  spawn,
  spawnSync,
  execFileSync,
  type ChildProcess,
} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './helpers.js';
import { getHarness } from '../src/core/harnesses/index.js';
import { readJson, writeJson } from '../src/core/files.js';
import { type WorkExit, type WorkPid, processAlive } from '../src/core/work.js';
import { workerEnv } from '../src/server/launcher.js';

let f: ReturnType<typeof fixture>,
  folder: string,
  child: ChildProcess | undefined;
const extraChildren: ChildProcess[] = [];
const id = 'w-1234abcd',
  token = 'a'.repeat(64);
function path(ext: string) {
  return join(folder, `${id}.${ext}`);
}
function git(...args: string[]) {
  return execFileSync('git', ['-C', f.repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
async function poll(check: () => boolean, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('Worker did not finish in time');
}
function start(
  argv: string[],
  kind = 'implement',
  extra: Record<string, unknown> = {},
  preload?: string,
  stdin: 'ignore' | 'pipe' = 'ignore',
  env = workerEnv(id),
  registeredRow: Record<string, unknown> = {
    id,
    launchToken: token,
    result: 'running',
  },
) {
  const spec = {
    id,
    launchToken: token,
    argv,
    cwd: f.repo,
    kind,
    readOnly: kind === 'review',
    deadlineMs: 3000,
    graceMs: 250,
    logPath: path('log'),
    pidPath: path('pid'),
    exitPath: path('exit.json'),
    resultPath: path('result.json'),
    ...extra,
  };
  writeJson(path('json'), registeredRow);
  writeJson(path('launch.json'), spec);
  child = spawn(
    process.execPath,
    [
      ...(preload ? ['--import', preload] : []),
      resolve('bin/mg-worker'),
      path('launch.json'),
    ],
    {
      detached: true,
      cwd: f.repo,
      stdio: [stdin, 'ignore', 'ignore'],
      env,
    },
  );
  const ended = new Promise((done) => child!.once('exit', done));
  return { spec, ended };
}
async function finished() {
  await poll(() => existsSync(path('exit.json')));
  return readJson<WorkExit>(path('exit.json'));
}
beforeEach(() => {
  f = fixture();
  folder = join(f.root, 'work');
  mkdirSync(folder);
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '--no-verify',
    '-m',
    'Initial',
  );
});
afterEach(async () => {
  for (const extra of extraChildren.splice(0)) {
    try {
      process.kill(-extra.pid!, 'SIGKILL');
    } catch {
      /* gone */
    }
    extra.kill('SIGKILL');
    await poll(() => extra.exitCode !== null || extra.signalCode !== null);
  }
  for (const file of ['escaped-child', 'unpublished-holder']) {
    const filePath = join(f.root, file);
    if (existsSync(filePath)) {
      try {
        process.kill(-Number(readFileSync(filePath, 'utf8')), 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
  if (existsSync(path('pid'))) {
    const pid = readJson<WorkPid>(path('pid'));
    if (pid.holder)
      try {
        process.kill(-pid.holder.pgid, 'SIGKILL');
      } catch {
        /* gone */
      }
  }
  child?.kill('SIGTERM');
  await poll(
    () => !child || child.exitCode !== null || child.signalCode !== null,
    3000,
  ).catch(() => child?.kill('SIGKILL'));
  child = undefined;
  f.cleanup();
});
it('writes the shim identity before exec and separates its process group (3)', async () => {
  const script = `const fs=require('node:fs'); const p=JSON.parse(fs.readFileSync(${JSON.stringify(path('pid'))},'utf8')); fs.writeFileSync('observed.json',JSON.stringify({token:p.launchToken,shim:p.shim,holder:p.holder,harness:p.harness}));`;
  start([process.execPath, '-e', script]);
  const exit = await finished();
  expect(exit).toMatchObject({ launchToken: token, reason: 'done', code: 0 });
  const seen = readJson<WorkPid>(join(f.repo, 'observed.json')) as unknown as {
    token: string;
    shim: WorkPid['shim'];
    holder: WorkPid['holder'];
  };
  const pid = readJson<WorkPid>(path('pid'));
  expect(seen.token).toBe(token);
  expect(seen.shim).toEqual(pid.shim);
  expect(seen.holder).toEqual(pid.holder);
  expect(seen.holder!.startTime).toBeTruthy();
  expect(seen.shim.startTime).toBeTruthy();
  expect(pid.holder!.pgid).toBe(pid.holder!.pid);
  expect(pid.harness!.pid).not.toBe(pid.holder!.pid);
  expect(pid.harness!.pid).not.toBe(pid.shim.pid);
});
it('kills an unrecorded child after immediate harness exit before publishing or committing (5)', async () => {
  const descendant = `process.on('SIGTERM',()=>{}); const fs=require('node:fs'); setInterval(()=>fs.appendFileSync('late.txt','late\\n'),100); setTimeout(()=>process.exit(0),60000);`;
  const leader = `const fs=require('node:fs'); fs.writeFileSync('late.txt','initial\\n'); const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'inherit'}); fs.writeFileSync('child-pid',String(child.pid)); process.exit(0);`;
  start([process.execPath, '-e', leader], 'implement', { deadlineMs: 10_000 });
  await poll(() => {
    if (!existsSync(path('exit.json'))) return false;
    assertDead(Number(readFileSync(join(f.repo, 'child-pid'), 'utf8')));
    return true;
  });
  const exit = readJson<WorkExit>(path('exit.json'));
  expect(exit).toMatchObject({
    reason: 'done',
    code: 0,
    commit: expect.stringMatching(/^[0-9a-f]{40}$/),
  });
  const committed = git('show', `${exit.commit}:late.txt`);
  expect(readFileSync(join(f.repo, 'late.txt'), 'utf8').trim()).toBe(committed);
  const stableUntil = Date.now() + 350;
  await poll(() => {
    expect(readFileSync(join(f.repo, 'late.txt'), 'utf8').trim()).toBe(
      committed,
    );
    return Date.now() >= stableUntil;
  });
  expect(git('status', '--porcelain')).toBe('');
});
it('never commits tracked or pre-staged .mg and .claude changes (5)', async () => {
  mkdirSync(join(f.repo, '.mg'));
  mkdirSync(join(f.repo, '.claude'));
  writeFileSync(join(f.repo, '.mg/result.json'), '{"summary":"old"}');
  writeFileSync(join(f.repo, '.claude/settings.json'), 'old');
  git('add', '.');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--no-verify',
    '-m',
    'Tracked metadata',
  );
  writeFileSync(join(f.repo, '.claude/settings.json'), 'new');
  git('add', '.');
  const argv = getHarness('fake').command({
    cwd: f.repo,
    readOnly: false,
    brief: 'FAKE_WRITE a.txt yes',
  });
  start(argv);
  const exit = await finished();
  expect(git('show', '--format=', '--name-only', exit.commit!)).toBe('a.txt');
  expect(git('show', `${exit.commit}:.mg/result.json`)).toBe(
    '{"summary":"old"}',
  );
  expect(git('show', `${exit.commit}:.claude/settings.json`)).toBe('old');
});
it('review never commits even a dirty worktree (5)', async () => {
  writeFileSync(join(f.repo, 'dirty.txt'), 'do not commit');
  const head = git('rev-parse', 'HEAD');
  start(
    getHarness('fake').command({
      cwd: f.repo,
      readOnly: true,
      brief: 'FAKE_VERDICT GO abc1234',
    }),
    'review',
  );
  expect(await finished()).toMatchObject({
    code: 0,
    reason: 'done',
    commit: null,
  });
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(readFileSync(join(f.repo, 'dirty.txt'), 'utf8')).toBe('do not commit');
});
it('caps logs but keeps draining and advances mtime on new output (8)', async () => {
  const script = `process.stdout.write('x'.repeat(2*1024*1024),()=>{require('node:fs').writeFileSync('drained','yes');setTimeout(()=>{process.stderr.write('after cap');},400);});`;
  start([process.execPath, '-e', script]);
  await poll(() => existsSync(join(f.repo, 'drained')));
  const before = statSync(path('log')).mtimeMs;
  const exit = await finished();
  expect(exit.code).toBe(0);
  expect(statSync(path('log')).size).toBe(1024 * 1024);
  expect(statSync(path('log')).mtimeMs).toBeGreaterThan(before);
  expect(git('show', `${exit.commit}:drained`)).toBe('yes');
});
it.each(['log', 'result-file', 'result-dir'])(
  'refuses symlink %s without writing outside its allowed paths (8)',
  async (which) => {
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    const target = join(outside, 'file');
    writeFileSync(target, 'untouched');
    if (which === 'log') symlinkSync(target, path('log'));
    else {
      if (which === 'result-dir') symlinkSync(outside, join(f.repo, '.mg'));
      else {
        mkdirSync(join(f.repo, '.mg'));
        symlinkSync(target, join(f.repo, '.mg/result.json'));
      }
    }
    const { ended } = start(
      getHarness('fake').command({
        cwd: f.repo,
        readOnly: false,
        brief: 'FAKE_WRITE a.txt yes',
      }),
    );
    await ended;
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    expect(existsSync(path('result.json'))).toBe(false);
    if (which === 'log') expect(existsSync(path('pid'))).toBe(false);
    else
      expect(readJson<WorkExit>(path('exit.json')).resultError).toContain(
        'Symlink',
      );
  },
);
it.each(['invalid', 'array', 'large'])(
  'rejects %s result JSON while still recording the exit (6, 8)',
  async (which) => {
    // Build the large value inside the harness: Linux caps one argv element
    // at 128 KiB (MAX_ARG_STRLEN).
    const value =
      which === 'invalid'
        ? JSON.stringify('{')
        : which === 'array'
          ? JSON.stringify('[]')
          : `JSON.stringify({ summary: 'x'.repeat(${256 * 1024}) })`;
    const script = `const fs=require('node:fs');fs.mkdirSync('.mg');fs.writeFileSync('.mg/result.json',${value});fs.writeFileSync('a.txt','ok');`;
    start([process.execPath, '-e', script]);
    const exit = await finished();
    expect(exit.resultError).toBeTruthy();
    expect(exit.launchToken).toBe(token);
    expect(existsSync(path('result.json'))).toBe(false);
  },
);
it('refuses an escaped spec path before executing its argv (8)', async () => {
  const { ended } = start(
    [process.execPath, '-e', "require('node:fs').writeFileSync('ran','yes')"],
    'implement',
    { exitPath: join(f.root, 'escape.json') },
  );
  await ended;
  expect(child!.exitCode).toBe(1);
  expect(existsSync(join(f.repo, 'ran'))).toBe(false);
  expect(existsSync(path('pid'))).toBe(false);
  expect(existsSync(join(f.root, 'escape.json'))).toBe(false);
});
it('names the symlinked component when it refuses a spec path (8)', () => {
  writeJson(path('json'), { id, launchToken: token, result: 'running' });
  writeJson(path('launch.json'), {
    id,
    launchToken: token,
    argv: [process.execPath, '-e', ''],
    cwd: f.repo,
    kind: 'implement',
    readOnly: false,
    deadlineMs: 3000,
    graceMs: 250,
    logPath: path('log'),
    pidPath: path('pid'),
    exitPath: path('exit.json'),
    resultPath: path('result.json'),
  });
  const alias = join(f.root, 'alias');
  symlinkSync(f.root, alias);
  const run = spawnSync(
    process.execPath,
    [resolve('bin/mg-worker'), join(alias, 'work', `${id}.launch.json`)],
    { encoding: 'utf8', timeout: 10_000 },
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(`Symlink refused: ${alias}`);
  expect(existsSync(path('pid'))).toBe(false);
});
it('writes a tokened exit after harness spawn failure (6)', async () => {
  start([join(f.root, 'missing-harness')]);
  const exit = await finished();
  expect(exit).toMatchObject({
    launchToken: token,
    code: null,
    reason: 'done',
    commitError: expect.stringContaining('spawn'),
  });
  const pid = readJson<WorkPid>(path('pid'));
  expect(pid.harness).toBeNull();
  await poll(() => !processAlive(pid.shim));
});
it.each(['log', 'process-scan'])(
  'finalizes after a transient %s callback failure and stops the harness group (4, 6)',
  async (fault) => {
    const preload = join(f.root, 'fault.mjs');
    writeFileSync(
      preload,
      fault === 'log'
        ? `import fs from 'node:fs'; fs.futimesSync=()=>{throw new Error('injected log failure')};`
        : `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module'; const run=cp.execFile; let failed=false; cp.execFile=(file,args,opts,cb)=>{if(file==='ps' && args.includes('-A') && !failed) {failed=true; queueMicrotask(()=>cb(new Error('injected process scan failure'),'','')); return {stdin:null};} return run(file,args,opts,cb)}; syncBuiltinESMExports();`,
    );
    start(
      getHarness('fake').command({
        cwd: f.repo,
        readOnly: false,
        brief: 'FAKE_WRITE a.txt yes',
      }),
      'implement',
      { deadlineMs: 1000 },
      preload,
    );
    const exit = await finished();
    expect(exit.launchToken).toBe(token);
    if (fault === 'log')
      expect(exit.commitError).toContain('injected log failure');
    else {
      expect(exit.commitError).toBeUndefined();
      expect(exit.warnings).toContain('injected process scan failure');
    }
    const pid = readJson<WorkPid>(path('pid'));
    expect(processAlive(pid.harness!)).toBe(false);
    expect(git('show', `${exit.commit}:a.txt`)).toBe('yes');
  },
);

it('gives the harness immediate stdin EOF even when the shim stdin pipe stays open', async () => {
  const script = `const fs=require('node:fs'); fs.writeFileSync('stdin.txt',fs.readFileSync(0));`;
  const { ended } = start(
    [process.execPath, '-e', script],
    'implement',
    {},
    undefined,
    'pipe',
  );
  child!.stdin!.on('error', () => {
    /* An already exited shim may close the pipe. */
  });
  child!.stdin!.write('must not reach the harness');
  // Deliberately do not end the shim's input: inherited stdin would hang.
  const exit = await finished();
  expect(exit).toMatchObject({ code: 0, reason: 'done' });
  expect(readFileSync(join(f.repo, 'stdin.txt'))).toHaveLength(0);
  await ended;
});
it('publishes complete tokened exit JSON at its first appearance and removes atomic temporaries', async () => {
  const { ended } = start([
    process.execPath,
    '-e',
    `require('node:fs').writeFileSync('change.txt','yes')`,
  ]);
  let observations = 0;
  let done = false;
  void ended.then(() => {
    done = true;
  });
  const end = Date.now() + 8000;
  do {
    if (existsSync(path('exit.json'))) {
      const exit = JSON.parse(readFileSync(path('exit.json'), 'utf8'));
      expect(exit).toMatchObject({
        launchToken: token,
        code: 0,
        reason: 'done',
        finishedAt: expect.any(String),
      });
      expect(Number.isFinite(Date.parse(exit.finishedAt))).toBe(true);
      observations++;
    }
    if (done) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  } while (Date.now() < end);
  expect(done).toBe(true);
  expect(observations).toBeGreaterThan(0);
  expect(
    readdirSync(folder).filter((name) => name.startsWith('.tmp-')),
  ).toEqual([]);
});
function assertDead(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    expect((error as NodeJS.ErrnoException).code).toBe('ESRCH');
    return;
  }
  // Orphan zombies on Linux cannot write and await init's reaper.
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
  });
  expect(state.error).toBeUndefined();
  expect(state.status === 1 || /^Z/.test(state.stdout.trim())).toBe(true);
}
function withoutPs() {
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(
    execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(),
    join(bin, 'git'),
  );
  return { ...workerEnv(id), PATH: bin };
}
it('refuses to start a harness behind an unverifiable holder and writes the error exit', async () => {
  start(
    [process.execPath, '-e', "require('node:fs').writeFileSync('ready','yes')"],
    'implement',
    {},
    undefined,
    'ignore',
    withoutPs(),
  );
  const exit = await finished();
  expect(exit.commitError).toContain('Holder start time unavailable');
  expect(exit.commit).toBeNull();
  expect(existsSync(join(f.repo, 'ready'))).toBe(false);
  const pid = readJson<WorkPid>(path('pid'));
  expect(pid.holder!.startTime).toBe('');
  expect(pid.harness).toBeNull();
  expect(() => process.kill(-pid.holder!.pgid, 0)).toThrow();
});
it('holder in --wait-go mode starts nothing until go, and leaves when its parent end closes first (7)', async () => {
  const marker = join(f.root, 'started.txt');
  const argv = JSON.stringify([
    process.execPath,
    '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`,
  ]);
  const holderPath = resolve('bin/mg-worker-holder');
  const spawnHolder = () =>
    spawn(process.execPath, [holderPath, argv, '--wait-go'], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    });
  // Parent gone before "go" (its end of fd 3 closes): nothing ever runs.
  const early = spawnHolder();
  extraChildren.push(early);
  const earlyExit = new Promise((done) => early.once('exit', done));
  expect(existsSync(marker)).toBe(false);
  (early.stdio[3] as import('node:net').Socket).destroy();
  await earlyExit;
  expect(existsSync(marker)).toBe(false);
  // After "go", the command runs and the holder stays until group KILL.
  const late = spawnHolder();
  extraChildren.push(late);
  const lateExit = new Promise((done) => late.once('exit', done));
  (late.stdio[3] as import('node:net').Socket).write('go\n');
  await poll(() => existsSync(marker));
  expect(readFileSync(marker, 'utf8')).toBe('ran');
  expect(late.exitCode).toBeNull();
  process.kill(-late.pid!, 'SIGKILL');
  await lateExit;
});

it.each(['stopped', 'token mismatch'])(
  'does not start a holder after startup reconciliation: %s',
  async (mode) => {
    const row = {
      id,
      launchToken: mode === 'token mismatch' ? 'b'.repeat(64) : token,
      result: mode === 'stopped' ? 'stopped' : 'running',
    };
    writeFileSync(join(f.repo, 'keep-dirty.txt'), 'must not commit');
    const before = git('rev-parse', 'HEAD');
    const { ended } = start(
      getHarness('fake').command({
        cwd: f.repo,
        readOnly: false,
        brief: 'FAKE_WRITE forbidden.txt no',
      }),
      'implement',
      {},
      undefined,
      'ignore',
      workerEnv(id),
      row,
    );
    await ended;
    expect(readJson<WorkExit>(path('exit.json')).reason).toBe('stopped');
    expect(readJson<WorkPid>(path('pid')).holder).toBeNull();
    expect(existsSync(join(f.repo, 'forbidden.txt'))).toBe(false);
    expect(git('rev-parse', 'HEAD')).toBe(before);
  },
);

it('[ps] shim death before holder publication closes wait-go without launching the harness', async () => {
  const preload = join(f.root, 'crash-before-publication.mjs');
  writeFileSync(
    preload,
    `import cp from 'node:child_process'; import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const spawn=cp.spawn; cp.spawn=(...args)=>{const child=spawn(...args); fs.writeFileSync(${JSON.stringify(join(f.root, 'unpublished-holder'))},String(child.pid)); process.kill(process.pid,'SIGKILL'); return child;}; syncBuiltinESMExports();`,
  );
  start(
    [
      process.execPath,
      '-e',
      "require('node:fs').writeFileSync('must-not-run','yes')",
    ],
    'implement',
    {},
    preload,
  );
  await poll(() => existsSync(join(f.root, 'unpublished-holder')));
  const holder = Number(
    readFileSync(join(f.root, 'unpublished-holder'), 'utf8'),
  );
  await poll(() => {
    try {
      assertDead(holder);
      return true;
    } catch {
      return false;
    }
  });
  expect(readJson<WorkPid>(path('pid')).holder).toBeNull();
  expect(existsSync(join(f.repo, 'must-not-run'))).toBe(false);
});
it.each(['deadline', 'done'] as const)(
  '[ps] %s kills a recorded escaped command before committing',
  async (mode) => {
    const marker = join(f.repo, 'escaped-marker');
    const release = join(f.root, 'release-harness');
    start(
      [
        process.execPath,
        resolve('test/fixtures/escaped-harness.mjs'),
        marker,
        join(f.root, 'escaped-child'),
        release,
      ],
      'implement',
      { deadlineMs: 4500 },
    );
    await poll(
      () =>
        existsSync(path('pid')) &&
        !!readJson<WorkPid>(path('pid')).escapedGroups?.length,
    );
    const pid = Number(readFileSync(join(f.root, 'escaped-child'), 'utf8'));
    // After normal harness exit, only the persisted identity reaches this child.
    if (mode === 'done') writeFileSync(release, 'exit');
    const exit = await finished();
    expect(exit.reason).toBe(mode);
    await poll(() => {
      try {
        assertDead(pid);
        return true;
      } catch {
        return false;
      }
    });
    const size = statSync(marker).size;
    const end = Date.now() + 350;
    await poll(() => {
      expect(statSync(marker).size).toBe(size);
      return Date.now() >= end;
    });
    expect(git('show', `${exit.commit}:escaped-marker`).length).toBe(size);
  },
  12_000,
);

it('[ps] tracks and kills an escaped child whose parent stays alive for 1.5 seconds', async () => {
  start(
    [
      process.execPath,
      resolve('test/fixtures/escaped-harness.mjs'),
      join(f.repo, 'escaped-marker'),
      join(f.root, 'escaped-child'),
      '',
      '1500',
    ],
    'implement',
    { deadlineMs: 10_000 },
  );
  await poll(() => existsSync(join(f.root, 'escaped-child')));
  const pid = Number(readFileSync(join(f.root, 'escaped-child'), 'utf8'));
  // No test release handshake: the parent exits on its own after 1.5 s, so
  // two-second sampling would lose this child when it is reparented.
  await poll(
    () =>
      !!readJson<WorkPid>(path('pid')).escapedGroups?.some((group) =>
        group.members.some((member) => member.pid === pid),
      ),
  );
  expect((await finished()).reason).toBe('done');
  await poll(() => {
    try {
      assertDead(pid);
      return true;
    } catch {
      return false;
    }
  });
});
