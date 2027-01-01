# Bike shop goes live (scaffold)

The finished static [bike-shop](../bike-shop/) site becomes a live shop: a
database, an API on `node:http` and a book-a-service form. All data is fake.
This is the scaffold; later releases add the orchestrators, reviews and
lessons around it.

```sh
bin/mg example bike-shop-live
```

The repository's first commit is the static site plus `package.json` and
`.gitignore`. The graph `bike-shop-live` runs:

```text
plan → schema (swarm, 3 items) → apply-migrations (human)
     → build (swarm, 6 items) → approve-merge (human)
```

## Offline mode

Every item brief consists of `FAKE_COPY <example>/<fixture> <destination>` lines.
The `fake` harness copies the file from `fixtures/` into the worker's worktree,
so the swarm delivers real files with no agent CLI, API key or network.
`api-bookings` has a brief per round (`rounds`). Round 1 accepts a booking for a
taken slot; round 2 validates input at the API boundary, answers `409` for a
taken slot and adds a test for it.

| Item              | Delivers                                                                               |
| ----------------- | -------------------------------------------------------------------------------------- |
| `schema-bikes`    | `db/migrations/0001_bikes.sql`, `db/seed.sql`, `db/connect.mjs`, `scripts/migrate.mjs` |
| `schema-slots`    | `db/migrations/0002_slots.sql`                                                         |
| `schema-bookings` | `db/migrations/0003_bookings.sql`                                                      |
| `api-bikes`       | `api/server.mjs`, `api/bikes.mjs` (`GET /api/bikes`, `GET /api/bikes/:id`), test       |
| `api-slots`       | `api/slots.mjs` (`GET /api/slots`), test                                               |
| `api-bookings`    | `api/bookings.mjs` (`POST /api/bookings`), test; round 1 buggy, round 2 fixed          |
| `page-catalog`    | `js/catalog.js` loads the catalog from the API                                         |
| `page-detail`     | `js/detail.js` loads a deep-linked bike from the API and links to booking              |
| `page-booking`    | `book.html`, `js/book.js`, `css/book.css`                                              |

Handlers take a `db` with `query(sql, params)`, so their `node:test` tests use
a stub and need no database.

## The live shop after the merge

```sh
npm install        # PGlite: Postgres in WASM, no server or Docker
npm run migrate    # applies 0001..0003 once each (schema_migrations), then the seed
npm test           # node:test with stub databases
npm start          # http://127.0.0.1:8000
```

PGlite stores its data in `.data/pglite`. Set `DATABASE_URL` and install `pg`
to use a real Postgres instead.

Row-level security, in the style of a hosted Postgres backend: the role
`shop_public` may read `bikes` and `service_slots` and insert into `bookings`,
but never read bookings back. The API itself connects as the owner. Auth,
REST generation, storage and realtime are out of scope.
