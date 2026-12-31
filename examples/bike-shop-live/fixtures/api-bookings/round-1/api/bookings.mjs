// POST /api/bookings: book a workshop slot.
export async function createBooking(db, input) {
  const { rows } = await db.query(
    `insert into bookings (slot_id, bike_id, name, email)
     values ($1, $2, $3, $4) returning id`,
    [input.slotId, input.bikeId ?? null, input.name, input.email],
  );
  return { status: 201, body: { id: rows[0].id, slotId: input.slotId } };
}
