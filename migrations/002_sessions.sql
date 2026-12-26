create table if not exists clock_sessions (
  token text primary key,
  payload jsonb not null,
  expires_at bigint not null
);
