import { mkdirSync } from 'node:fs';

// One database handle with query(sql, params), exec(sql) and close().
// Default: PGlite (Postgres in WASM) stored in .data/pglite; no server needed.
// DATABASE_URL: a real Postgres through the optional `pg` package.
export async function connect(env = process.env) {
  if (env.DATABASE_URL) {
    const { default: pg } = await import('pg').catch(() => {
      throw new Error('DATABASE_URL needs the pg package: npm install pg');
    });
    const client = new pg.Client({ connectionString: env.DATABASE_URL });
    await client.connect();
    return {
      query: (sql, params) => client.query(sql, params),
      exec: (sql) => client.query(sql),
      close: () => client.end(),
    };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const dataDir = env.PGLITE_DIR ?? '.data/pglite';
  mkdirSync(dataDir, { recursive: true });
  const db = new PGlite(dataDir);
  return {
    query: (sql, params) => db.query(sql, params),
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
  };
}
