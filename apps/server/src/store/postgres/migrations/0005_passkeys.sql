-- GPTWEB-38: passkeys (WebAuthn). Credentials, single-use challenges, and how a session was authenticated.
create table webauthn_credentials (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references users on delete cascade,
  credential_id bytea not null unique check (octet_length(credential_id) between 1 and 1023),
  public_key    bytea not null check (octet_length(public_key) > 0),
  counter       bigint not null default 0 check (counter >= 0),
  transports    text[] not null default '{}',
  device_type   text not null check (device_type in ('singleDevice', 'multiDevice')),
  backed_up     boolean not null default false,
  name          text not null check (char_length(name) between 1 and 100),
  aaguid        text,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);
create index webauthn_credentials_user_idx on webauthn_credentials (user_id, created_at, id);

-- Only the SHA-256 of a challenge is stored. A challenge is consumed once (used_at) and only within 5 minutes.
create table webauthn_challenges (
  challenge_hash bytea primary key check (octet_length(challenge_hash) = 32),
  purpose        text not null check (purpose in ('register', 'login')),
  user_id        uuid references users on delete cascade,
  expires_at     timestamptz not null,
  used_at        timestamptz,
  check ((purpose = 'register') = (user_id is not null))
);
create index webauthn_challenges_expires_idx on webauthn_challenges (expires_at);

-- Existing sessions came from a password login.
alter table sessions add column auth_method text not null default 'password' check (auth_method in ('password', 'passkey'));
-- The passkey a session was created with. Removing the passkey (self delete, admin reset, CLI) removes the session with it,
-- and a session cannot be issued for a passkey that is already gone (foreign key violation -> generic 401).
alter table sessions add column passkey_credential_id uuid references webauthn_credentials (id) on delete cascade;
create index sessions_passkey_credential_idx on sessions (passkey_credential_id) where passkey_credential_id is not null;
