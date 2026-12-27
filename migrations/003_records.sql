create table if not exists clock_meta (
  id integer primary key,
  revision integer not null,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_records (
  id text primary key,
  ord bigserial,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_hours_photos (
  id text primary key,
  ord bigserial,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_exemptions (
  id text primary key,
  ord bigserial,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_confirmations (
  id text primary key,
  ord bigserial,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_roster (
  id text primary key,
  ord bigserial,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_profiles (
  id text primary key,
  ord bigserial,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_notices (
  id text primary key,
  ord bigserial,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists clock_backups (
  id text primary key,
  kind text not null,
  record_id text,
  day date,
  payload jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists clock_backups_kind_created_idx
  on clock_backups (kind, created_at);

create index if not exists clock_backups_day_idx
  on clock_backups (day);
