import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBooking } from '../api/bookings.mjs';

// Stub db: the slot lookup answers from `slots` (false: free, true: taken,
// 'past': already started); inserts succeed unless the slot is in `raced`
// (another booking won between check and insert).
function stubDb({ slots = {}, raced = [] } = {}) {
  const inserts = [];
  return {
    inserts,
    query: async (sql, params) => {
      if (/^\s*select/i.test(sql)) {
        const state = slots[params[0]];
        if (state === undefined) return { rows: [] };
        return {
          rows: [
            { id: params[0], taken: state === true, past: state === 'past' },
          ],
        };
      }
      inserts.push(params);
      return { rows: raced.includes(params[0]) ? [] : [{ id: 7 }] };
    },
  };
}
const booking = { slotId: 2, name: 'Ada Example', email: 'ada@example.test' };

test('books a free slot', async () => {
  const db = stubDb({ slots: { 2: false } });
  assert.deepEqual(await createBooking(db, booking), {
    status: 201,
    body: { id: 7, slotId: 2 },
  });
});

test('answers 409 for a taken slot and inserts nothing', async () => {
  const db = stubDb({ slots: { 2: true } });
  assert.equal((await createBooking(db, booking)).status, 409);
  assert.equal(db.inserts.length, 0);
});

test('answers 409 when another booking wins the race', async () => {
  const db = stubDb({ slots: { 2: false }, raced: [2] });
  assert.equal((await createBooking(db, booking)).status, 409);
});

test('answers 422 for a slot in the past and inserts nothing', async () => {
  const db = stubDb({ slots: { 2: 'past' } });
  assert.equal((await createBooking(db, booking)).status, 422);
  assert.equal(db.inserts.length, 0);
});

test('answers 404 for an unknown slot', async () => {
  assert.equal((await createBooking(stubDb(), booking)).status, 404);
});

test('answers 422 for a bike that does not exist', async () => {
  const db = stubDb({ slots: { 2: false } });
  db.query = async (sql, params) => {
    if (/^\s*select/i.test(sql))
      return { rows: [{ id: 2, taken: false, past: false }] };
    throw Object.assign(new Error('fk'), { code: '23503', params });
  };
  const result = await createBooking(db, {
    ...booking,
    bikeId: 'no-such-bike',
  });
  assert.deepEqual(result, { status: 422, body: { error: 'unknown bike' } });
});

test('rejects invalid input before touching the database', async () => {
  const db = stubDb({ slots: { 2: false } });
  for (const input of [
    null,
    { ...booking, slotId: '2' },
    { ...booking, slotId: 2 ** 31 },
    { ...booking, name: ' ' },
    { ...booking, email: 'not-an-email' },
    { ...booking, bikeId: '../x' },
    { ...booking, bikeId: 42 },
    { ...booking, bikeId: ['allez-classic'] },
  ])
    assert.equal((await createBooking(db, input)).status, 400);
  assert.equal(db.inserts.length, 0);
});
