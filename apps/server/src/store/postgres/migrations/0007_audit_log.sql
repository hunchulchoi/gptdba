-- GPTWEB-31: audit log. Append-only, enforced by the database (docs/decisions/gptweb-31-audit-log.md §2).
-- No foreign keys: a record must outlive the user and the connection it is about.
create table audit_log (
  id            bigint generated always as identity primary key,
  at            timestamptz not null default now(),
  action        text not null check (char_length(action) between 1 and 100),
  category      text not null check (category in ('read', 'write', 'auth', 'admin')),
  outcome       text not null check (outcome in ('success', 'denied', 'failure')),
  actor_user_id uuid,
  actor_login   text check (char_length(actor_login) <= 128),
  auth_method   text not null check (auth_method in ('password', 'passkey', 'token', 'none')),
  token_prefix  text check (char_length(token_prefix) <= 32),
  connection_id uuid,
  target        text check (char_length(target) <= 2048),
  method        text not null check (char_length(method) <= 16),
  route         text not null check (char_length(route) <= 512),
  status        int not null,
  ip            inet,
  user_agent    text check (char_length(user_agent) <= 256),
  details       jsonb check (jsonb_typeof(details) = 'object')
);
create index audit_log_at_idx on audit_log (at desc);
create index audit_log_actor_idx on audit_log (actor_user_id, at desc);
create index audit_log_connection_idx on audit_log (connection_id, at desc);
create index audit_log_action_idx on audit_log (action, at desc);
create index audit_log_login_idx on audit_log (lower(actor_login), at desc); -- login filter (case-insensitive)

-- UPDATE and TRUNCATE always fail. DELETE fails unless the retention function switched `gptdba.audit_purge` on for
-- the current transaction. (The table owner can still drop these triggers: see the runbook for the WORM limitation.)
create function audit_log_guard() returns trigger language plpgsql as
$$ begin
  if tg_op = 'DELETE' and coalesce(current_setting('gptdba.audit_purge', true), '') = 'on' then
    return old;
  end if;
  raise exception 'audit_log is append-only' using errcode = 'insufficient_privilege';
end $$;
create trigger audit_log_no_change before update or delete on audit_log
  for each row execute function audit_log_guard();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function audit_log_guard();

-- Retention: the only code path that deletes audit rows. Created with the schema name resolved now, so it works
-- whatever search_path the caller has.
do $do$
begin
  execute format($f$
    create function %1$I.audit_purge(cutoff timestamptz, batch int) returns int
    language plpgsql as $fn$
    declare removed int;
    begin
      perform set_config('gptdba.audit_purge', 'on', true);
      delete from %1$I.audit_log where id in (select id from %1$I.audit_log where at < cutoff order by id limit batch);
      get diagnostics removed = row_count;
      perform set_config('gptdba.audit_purge', 'off', true);
      return removed;
    end $fn$
  $f$, current_schema());
end
$do$;
