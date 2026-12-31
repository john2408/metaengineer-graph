import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBooking } from '../api/bookings.mjs';

// Stub db: the slot lookup answers from `slots`; inserts succeed unless the
// slot is in `raced` (another booking won between check and insert).
function stubDb({ slots = {}, raced = [] } = {}) {
  const inserts = [];
  return {
    inserts,
    query: async (sql, params) => {
      if (/^\s*select/i.test(sql)) {
        const taken = slots[params[0]];
        return { rows: taken === undefined ? [] : [{ id: params[0], taken }] };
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

test('answers 404 for an unknown slot', async () => {
  assert.equal((await createBooking(stubDb(), booking)).status, 404);
});

test('rejects invalid input before touching the database', async () => {
  const db = stubDb({ slots: { 2: false } });
  for (const input of [
    null,
    { ...booking, slotId: '2' },
    { ...booking, name: ' ' },
    { ...booking, email: 'not-an-email' },
    { ...booking, bikeId: '../x' },
  ])
    assert.equal((await createBooking(db, input)).status, 400);
  assert.equal(db.inserts.length, 0);
});
