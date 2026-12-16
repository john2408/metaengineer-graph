import { chmodSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// node-pty 1.1.0's macOS tarball loses the executable bit on spawn-helper.
// Repair just that shipped helper so the stable prebuilt can be used.
if (process.platform === 'darwin') {
  const require = createRequire(import.meta.url);
  const root = dirname(require.resolve('node-pty/package.json'));
  for (const relative of [
    `prebuilds/darwin-${process.arch}/spawn-helper`,
    'build/Release/spawn-helper',
  ]) {
    const path = join(root, relative);
    if (existsSync(path)) chmodSync(path, 0o755);
  }
}
