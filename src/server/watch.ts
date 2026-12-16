import {
  mkdirSync,
  readdirSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { safePath } from '../core/files.js';

// Directory watches survive atomic file replacement. Repo symlinks are never
// traversed. Some hosts cannot allocate native watches; poll stat data there.
export function watchProducts(
  home: string,
  changed: (product: string) => void,
) {
  mkdirSync(home, { recursive: true });
  const watchers = new Map<string, FSWatcher>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let polling: ReturnType<typeof setInterval> | undefined;
  let fingerprints = new Map<string, string>();
  const notify = (id: string) => {
    clearTimeout(timers.get(id));
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        changed(id);
      }, 40),
    );
  };
  function products() {
    return readdirSync(home, { withFileTypes: true }).filter(
      (e) => e.isDirectory() && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(e.name),
    );
  }
  function snapshot() {
    const next = new Map<string, string>();
    for (const { name } of products()) {
      try {
        const files = [
          'product.json',
          '.current-graph',
          ...readdirSync(safePath(home, name, 'graphs'))
            .filter((f) => /\.(mmd|json|jsonl)$/.test(f))
            .sort()
            .map((f) => `graphs/${f}`),
        ];
        try {
          files.push(
            ...readdirSync(safePath(home, name, 'sessions'))
              .filter((f) => f.endsWith('.json'))
              .sort()
              .map((f) => `sessions/${f}`),
          );
        } catch {
          /* Older products have no sessions yet. */
        }
        next.set(
          name,
          files
            .map((file) => {
              try {
                const s = statSync(safePath(home, name, file));
                return `${file}:${s.ino}:${s.mtimeMs}:${s.size}`;
              } catch {
                return file;
              }
            })
            .join('|'),
        );
      } catch {
        /* Incomplete or removed product. */
      }
    }
    return next;
  }
  function fallback() {
    if (polling) return;
    polling = setInterval(() => {
      const next = snapshot();
      for (const [id, stamp] of next)
        if (fingerprints.get(id) !== stamp) notify(id);
      for (const id of fingerprints.keys()) if (!next.has(id)) notify(id);
      fingerprints = next;
    }, 300);
  }
  function add(path: string, id: string) {
    if (watchers.has(path)) return;
    try {
      const watcher = watch(path, () => {
        scan();
        notify(id);
      });
      watcher.on('error', () => {
        watcher.close();
        watchers.delete(path);
        fallback();
      });
      watchers.set(path, watcher);
    } catch {
      fallback();
    }
  }
  function scan() {
    for (const { name } of products()) {
      try {
        add(safePath(home, name), name);
        add(safePath(home, name, 'graphs'), name);
        add(safePath(home, name, 'sessions'), name);
      } catch {
        /* Managed symlinks are not watched. */
      }
    }
  }
  fingerprints = snapshot();
  add(home, '');
  scan();
  return () => {
    for (const watcher of watchers.values()) watcher.close();
    for (const timer of timers.values()) clearTimeout(timer);
    clearInterval(polling);
  };
}
