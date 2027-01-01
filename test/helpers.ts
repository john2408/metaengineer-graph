import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

export function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mg-test-')));
  const home = join(root, 'home');
  const repo = join(root, 'existing');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  return {
    root,
    home,
    repo,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// A stand-in app server in its own process (spawnSync callers block this
// one): answers /api/info for its token and records itself like the server.
export async function fakeServer(home: string, { hang = false } = {}) {
  const state = join(home, '.server.json');
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const http = require('node:http'), fs = require('node:fs');
const token = 'fake-token';
const server = http.createServer((req, res) => {
  if (${hang}) return;
  res.writeHead(req.url === '/api/info' && req.headers.authorization === 'Bearer ' + token ? 200 : 401);
  res.end('{}');
});
server.listen(0, '127.0.0.1', () => {
  fs.mkdirSync(${JSON.stringify(home)}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify({ pid: process.pid, origin: 'http://127.0.0.1:' + server.address().port, token, startedAt: '' }), { mode: 0o600 });
});`,
    ],
    { stdio: 'ignore' },
  );
  const deadline = Date.now() + 10_000;
  while (!existsSync(state)) {
    if (Date.now() > deadline) throw new Error('fake server did not start');
    await new Promise((done) => setTimeout(done, 50));
  }
  return {
    pid: child.pid!,
    stop: () => {
      child.kill();
      rmSync(state, { force: true });
    },
  };
}
