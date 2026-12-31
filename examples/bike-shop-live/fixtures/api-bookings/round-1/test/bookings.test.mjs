import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBooking } from '../api/bookings.mjs';

test('books a free slot', async () => {
  const db = { query: async () => ({ rows: [{ id: 7 }] }) };
  const result = await createBooking(db, {
    slotId: 2,
    name: 'Ada Example',
    email: 'ada@example.test',
  });
  assert.deepEqual(result, { status: 201, body: { id: 7, slotId: 2 } });
});
