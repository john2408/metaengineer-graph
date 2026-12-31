// GET /api/slots: upcoming workshop slots (past ones left out) and whether
// each is already taken.
export async function listSlots(db) {
  const { rows } = await db.query(
    `select s.id, s.starts_at as "startsAt", s.minutes, (b.id is not null) as taken
       from service_slots s left join bookings b on b.slot_id = s.id
      where s.starts_at > now()
      order by s.starts_at`,
  );
  return { status: 200, body: rows };
}
