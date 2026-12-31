-- Bikes: the catalog, seeded from site/data/bikes.json (demo data).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'shop_public') then
    create role shop_public nologin;
  end if;
end
$$;

create table bikes (
  id text primary key check (id ~ '^[a-z0-9-]+$'),
  name text not null,
  type text not null check (type in ('road', 'mountain', 'gravel', 'city', 'ebike')),
  price integer not null check (price >= 0),
  image text not null,
  specs jsonb not null default '[]',
  in_stock boolean not null default true,
  featured boolean not null default false,
  description text not null default '',
  details jsonb not null default '{}'
);

-- Row-level security: anyone may read the catalog; nobody but the owner writes it.
alter table bikes enable row level security;
create policy bikes_public_read on bikes for select to shop_public using (true);
grant select on bikes to shop_public;
