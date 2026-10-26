-- GPTWEB-33: staged AI business classification (docs/decisions/gptweb-33-ai-classification.md §5).
-- One row per (connection, object): the latest recommendation and, apart from it, the person's decision.
-- Re-classifying only rewrites the recommendation columns; the decision columns are written by the decision API alone.
-- The object id survives recollection, so there is no foreign key to a collection; rows of objects that left the
-- latest collection are deleted after each publish. No prompt, input or model output text is stored: only the
-- normalized result, hashes and token counts.
create table ai_classifications (
  connection_id     uuid not null references connections on delete cascade,
  object_id         text not null check (char_length(object_id) between 1 and 2048),
  status            text not null check (status in ('pending', 'recommended', 'needs_review', 'unclassified', 'failed')),
  stage             smallint not null check (stage between 1 and 3),
  business          text,
  role              text check (role in ('master', 'transaction', 'history', 'code', 'mapping', 'log', 'config', 'staging', 'report', 'other')),
  tags              jsonb not null default '[]' check (jsonb_typeof(tags) = 'array'),
  summary           text not null default '',
  confidence        double precision check (confidence between 0 and 1),
  evidence          jsonb not null default '[]' check (jsonb_typeof(evidence) = 'array'),
  model             text not null default '',
  prompt_version    text not null default '',
  extractor_version int,
  source_hash       text,
  -- sha256 of what was sent at `stage` (prompt version, model, stage, extractor version, canonical input)
  input_hash        text check (input_hash ~ '^[0-9a-f]{64}$'),
  -- the same hash for the stage-1 input: tells cheaply whether the object changed since it was classified
  base_hash         text check (base_hash ~ '^[0-9a-f]{64}$'),
  usage             jsonb check (jsonb_typeof(usage) = 'object'),
  attempts          int not null default 0,
  error_code        text,
  next_attempt_at   timestamptz,
  -- a person asked for a (re-)analysis at this stage; cleared when a result of that stage is stored
  requested_stage   smallint check (requested_stage between 1 and 3),
  classified_at     timestamptz,
  decision          text check (decision in ('accepted', 'modified', 'rejected')),
  decided_values    jsonb check (jsonb_typeof(decided_values) = 'object'),
  decided_input_hash text,
  decided_by        uuid references users on delete set null,
  decided_at        timestamptz,
  version           int not null default 1,
  updated_at        timestamptz not null default now(),
  primary key (connection_id, object_id),
  check ((decision is null) = (decided_at is null))
);
create index ai_classifications_status_idx on ai_classifications (connection_id, status);
