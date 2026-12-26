create table if not exists clock_store (
  id integer primary key,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_photos (
  name text primary key,
  mime text not null,
  bytes bytea not null,
  updated_at timestamptz not null default now()
);
