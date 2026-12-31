// GET /api/bikes and GET /api/bikes/:id. Rows keep the shape of data/bikes.json.
const columns = `id, name, type, price, image, specs, in_stock as "inStock",
  featured, description, details`;

export async function listBikes(db) {
  const { rows } = await db.query(
    `select ${columns} from bikes order by featured desc, price, id`,
  );
  return { status: 200, body: rows };
}

export async function getBike(db, id) {
  if (!/^[a-z0-9-]{1,80}$/.test(id))
    return { status: 400, body: { error: 'invalid bike id' } };
  const { rows } = await db.query(
    `select ${columns} from bikes where id = $1`,
    [id],
  );
  return rows.length
    ? { status: 200, body: rows[0] }
    : { status: 404, body: { error: 'bike not found' } };
}
