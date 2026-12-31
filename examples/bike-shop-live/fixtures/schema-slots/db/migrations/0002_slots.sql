-- Service slots: one-hour workshop appointments customers can book.
create table service_slots (
  id integer primary key,
  starts_at timestamptz not null unique,
  minutes integer not null default 60 check (minutes between 15 and 240)
);

alter table service_slots enable row level security;
create policy service_slots_public_read on service_slots for select to shop_public using (true);
grant select on service_slots to shop_public;
