#!/usr/bin/env node
// Applies db/migrations/NNNN_name.sql in order, each once, recorded in
// schema_migrations, then the idempotent db/seed.sql. `db` needs
// query(sql, params) -> { rows } and exec(sql) for multi-statement files.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function migrate(db, root = process.cwd()) {
  await db.exec(`create table if not exists schema_migrations (
    version text primary key,
    name text not null,
    applied_at timestamptz not null default now()
  )`);
  const { rows } = await db.query('select version from schema_migrations');
  const done = new Set(rows.map((row) => row.version));
  const files = readdirSync(join(root, 'db/migrations'))
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort();
  const applied = [];
  for (const file of files) {
    const version = file.slice(0, 4);
    if (done.has(version)) continue;
    const sql = readFileSync(join(root, 'db/migrations', file), 'utf8');
    await db.exec('begin');
    try {
      await db.exec(sql);
      await db.query(
        'insert into schema_migrations (version, name) values ($1, $2)',
        [version, file],
      );
      await db.exec('commit');
    } catch (error) {
      await db.exec('rollback');
      throw new Error(`${file}: ${error.message}`, { cause: error });
    }
    applied.push(file);
  }
  const seed = join(root, 'db/seed.sql');
  if (existsSync(seed)) await db.exec(readFileSync(seed, 'utf8'));
  return applied;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const { connect } = await import('../db/connect.mjs');
  const db = await connect();
  const applied = await migrate(db);
  console.log(applied.length ? `applied ${applied.join(', ')}` : 'up to date');
  await db.close();
}
