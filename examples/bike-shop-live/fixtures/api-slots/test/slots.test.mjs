import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listSlots } from '../api/slots.mjs';

test('lists slots with their taken flag', async () => {
  const rows = [
    { id: 1, startsAt: '2027-03-06T09:00:00.000Z', minutes: 60, taken: true },
    { id: 2, startsAt: '2027-03-06T10:00:00.000Z', minutes: 60, taken: false },
  ];
  const calls = [];
  const db = { query: async (sql) => (calls.push(sql), { rows }) };
  assert.deepEqual(await listSlots(db), { status: 200, body: rows });
  // Past slots are filtered in the database, against its clock.
  assert.match(calls[0], /where s\.starts_at > now\(\)/);
});
