import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getBike, listBikes } from '../api/bikes.mjs';

// A stub db.query: records calls and answers with fixed rows. No database needed.
function stubDb(rows) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => (calls.push({ sql, params }), { rows }),
  };
}

test('lists bikes from the database', async () => {
  const db = stubDb([{ id: 'allez-classic', price: 999 }]);
  assert.deepEqual(await listBikes(db), {
    status: 200,
    body: [{ id: 'allez-classic', price: 999 }],
  });
});

test('gets one bike by id with a bound parameter', async () => {
  const db = stubDb([{ id: 'allez-classic' }]);
  assert.equal((await getBike(db, 'allez-classic')).status, 200);
  assert.deepEqual(db.calls[0].params, ['allez-classic']);
});

test('answers 404 for an unknown bike and 400 for an invalid id', async () => {
  assert.equal((await getBike(stubDb([]), 'no-such-bike')).status, 404);
  const db = stubDb([]);
  assert.equal((await getBike(db, "x' or 1=1")).status, 400);
  assert.equal(db.calls.length, 0);
});
