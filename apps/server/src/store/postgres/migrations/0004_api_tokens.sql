-- GPTWEB-26: personal API tokens (read-only access for AI agents and scripts).
-- The raw token (gptdba_pat_ + 32 random bytes, base64url) is shown once and never stored: only its SHA-256.
create table api_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users on delete cascade,
  name         text not null check (char_length(name) between 1 and 100),
  token_hash   bytea not null unique check (octet_length(token_hash) = 32),
  prefix       text not null check (char_length(prefix) between 12 and 32), -- display only: 'gptdba_pat_' + 4 characters
  scopes       text[] not null default array['read'] check (scopes <@ array['read'] and cardinality(scopes) >= 1),
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null check (expires_at > created_at),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
create index api_tokens_user_idx on api_tokens (user_id, created_at desc);
