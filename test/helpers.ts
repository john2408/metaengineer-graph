import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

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
