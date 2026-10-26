-- GPTWEB-34: AI classification cost control (docs/decisions/gptweb-34-ai-cost-control.md).
-- Two small additions to the rows of 0011 and a usage ledger. No prompt, input, source or model output text is stored.
alter table ai_classifications
  -- why the last analysis or enrichment was not sent (a token cap or budget); cleared by the next stored result
  add column hold_reason text check (hold_reason is null or hold_reason ~ '^[A-Z_]{2,40}$'),
  -- the latest collection a stage 2/3 result was verified against (same input hash => no request, only this is updated)
  add column checked_collection text,
  -- the latest collection an evaluation was ATTEMPTED for and held by a limit; unlike checked_collection it does not claim the stored hash is current
  add column held_collection text;

-- One row per (connection, UTC day, model, outcome, reason): counters only, so the ledger grows with days, not requests.
--   call       a request that returned usage: actual tokens as the provider reported them, plus the estimate made before it
--   cache_hit  identical input, no request: estimated_input_tokens is what would have been sent
--   failed     a request that failed (no usage)
--   held       not sent because of a limit; `reason` names it
create table ai_classification_usage (
  connection_id          uuid not null references connections on delete cascade,
  day                    date not null,
  model                  text not null,
  outcome                text not null check (outcome in ('call', 'cache_hit', 'failed', 'held')),
  reason                 text not null default '' check (reason = '' or reason ~ '^[A-Z_]{2,40}$'),
  requests               bigint not null default 0,
  estimated_input_tokens bigint not null default 0,
  input_tokens           bigint not null default 0,
  output_tokens          bigint not null default 0,
  cached_input_tokens    bigint not null default 0,
  -- in the configured currency; null when no unit price was configured when the calls were made
  cost                   numeric(20, 8),
  last_at                timestamptz not null default now(),
  primary key (connection_id, day, model, outcome, reason)
);
