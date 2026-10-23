-- GPTWEB-28: team glossary (words -> domains -> terms) and approved naming exceptions (docs/decisions/gptweb-28-glossary.md §1, §4).
-- One glossary for the whole installation. Uniqueness is deferrable so a change that swaps two names inside one
-- transaction (an import) is judged at commit. Cross-row rules (synonyms that clash, a term's column name equal to its
-- words' abbreviations joined by "_") are enforced by the repository under the glossary_meta row lock.
create table glossary_words (
  id            uuid primary key default gen_random_uuid(),
  name          text not null check (char_length(name) between 1 and 200),
  abbreviation  text not null check (abbreviation ~ '^[A-Z0-9]{1,64}$'),
  english_name  text check (char_length(english_name) <= 200),
  description   text check (char_length(description) <= 2000),
  synonyms      text[] not null default '{}',
  is_class_word boolean not null default false,
  version       int not null default 1,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint glossary_words_name_key unique (name) deferrable initially deferred,
  constraint glossary_words_abbreviation_key unique (abbreviation) deferrable initially deferred
);

create table glossary_domains (
  id           uuid primary key default gen_random_uuid(),
  name         text not null check (char_length(name) between 1 and 200),
  domain_group text not null default '' check (char_length(domain_group) <= 200),
  data_type    text not null check (char_length(data_type) between 1 and 100),
  length       int check (length >= 0),
  scale        int check (scale >= 0),
  description  text check (char_length(description) <= 2000),
  version      int not null default 1,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint glossary_domains_name_key unique (name) deferrable initially deferred
);

create table glossary_terms (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 200),
  column_name text not null check (column_name = upper(column_name) and char_length(column_name) between 1 and 2000),
  word_ids    uuid[] not null check (cardinality(word_ids) > 0),
  domain_id   uuid references glossary_domains on delete set null,
  description text check (char_length(description) <= 2000),
  version     int not null default 1,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint glossary_terms_name_key unique (name) deferrable initially deferred,
  constraint glossary_terms_column_name_key unique (column_name) deferrable initially deferred
);
create index glossary_terms_domain_idx on glossary_terms (domain_id);

-- Single row. Every glossary change adds one; naming results are cached per (collection, glossary_version).
create table glossary_meta (
  id               boolean primary key default true check (id),
  glossary_version bigint not null default 0
);
insert into glossary_meta default values;

create table naming_exceptions (
  connection_id uuid not null references connections on delete cascade,
  column_id     text not null check (char_length(column_id) between 1 and 2048),
  rule          text not null check (rule in ('UNKNOWN_WORD', 'NON_STANDARD_WORD', 'DOMAIN_MISMATCH', 'UNREGISTERED_TERM')),
  reason        text not null check (char_length(reason) between 1 and 500),
  approved_by   uuid references users on delete set null,
  approved_at   timestamptz not null default now(),
  primary key (connection_id, column_id, rule)
);
