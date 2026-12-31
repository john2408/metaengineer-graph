-- Bookings: at most one booking per slot.
create table bookings (
  id integer generated always as identity primary key,
  slot_id integer not null unique references service_slots (id),
  bike_id text references bikes (id),
  name text not null check (length(name) between 1 and 100),
  email text not null check (email ~ '^[^@\s]+@[^@\s]+$'),
  created_at timestamptz not null default now()
);

-- Row-level security: the public may insert a booking but never read bookings back.
alter table bookings enable row level security;
create policy bookings_insert_only on bookings for insert to shop_public with check (true);
grant insert on bookings to shop_public;
