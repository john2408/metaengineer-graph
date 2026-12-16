// Harness stand-in: a tool command starts a separate session and keeps writing.
import { setInterval } from 'node:timers';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const [marker, pidPath, release, parentMs] = process.argv.slice(2);
const child = spawn(
  process.execPath,
  [
    '-e',
    `
  const fs = require('node:fs');
  process.on('SIGTERM', () => {});
  fs.writeFileSync(${JSON.stringify(marker)}, 'started\\n');
  setInterval(() => fs.appendFileSync(${JSON.stringify(marker)}, 'x'), 100);
`,
  ],
  { detached: true, stdio: 'ignore' },
);
writeFileSync(pidPath, String(child.pid));
child.unref();
// The parent itself waits at least this long; tests poll the worker's artifacts.
const exitAt = parentMs ? Date.now() + Number(parentMs) : Infinity;
process.on('SIGTERM', () => {});
setInterval(() => {
  if ((release && existsSync(release)) || Date.now() >= exitAt) process.exit(0);
}, 20);
