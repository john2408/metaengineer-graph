// POST /api/bookings: book a workshop slot. Input is validated here, at the
// API boundary; a taken slot answers 409 instead of a second booking, a past
// slot 422.
const email = /^[^@\s]+@[^@\s]+$/;

function validate(input) {
  if (!input || typeof input !== 'object') return 'body must be a JSON object';
  // Postgres integer range: larger ids would fail in the database.
  if (
    !Number.isInteger(input.slotId) ||
    input.slotId < 1 ||
    input.slotId > 2_147_483_647
  )
    return 'invalid slotId';
  if (
    input.bikeId != null &&
    (typeof input.bikeId !== 'string' ||
      !/^[a-z0-9-]{1,80}$/.test(input.bikeId))
  )
    return 'invalid bikeId';
  if (
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 100
  )
    return 'invalid name';
  if (typeof input.email !== 'string' || !email.test(input.email))
    return 'invalid email';
  return null;
}

export async function createBooking(db, input) {
  const error = validate(input);
  if (error) return { status: 400, body: { error } };
  const slot = await db.query(
    `select s.id, (b.id is not null) as taken, (s.starts_at <= now()) as past
       from service_slots s left join bookings b on b.slot_id = s.id
      where s.id = $1`,
    [input.slotId],
  );
  if (!slot.rows.length)
    return { status: 404, body: { error: 'slot not found' } };
  if (slot.rows[0].past)
    return { status: 422, body: { error: 'slot is in the past' } };
  if (slot.rows[0].taken)
    return { status: 409, body: { error: 'slot already taken' } };
  // The unique slot_id constraint closes the race between the check and the
  // insert; the starts_at condition closes it for a slot that just passed.
  let rows;
  try {
    ({ rows } = await db.query(
      `insert into bookings (slot_id, bike_id, name, email)
     select id, $2, $3, $4 from service_slots where id = $1 and starts_at > now()
     on conflict (slot_id) do nothing returning id`,
      [input.slotId, input.bikeId ?? null, input.name.trim(), input.email],
    ));
  } catch (error) {
    // foreign_key_violation: the bike does not exist.
    if (error.code === '23503')
      return { status: 422, body: { error: 'unknown bike' } };
    throw error;
  }
  if (!rows.length)
    return { status: 409, body: { error: 'slot no longer available' } };
  return { status: 201, body: { id: rows[0].id, slotId: input.slotId } };
}
