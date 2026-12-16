-- Growth experiments: start-link source tracking (T1) and the /care fake door (T2).
-- Run in the Supabase SQL editor. Safe to re-run.

-- Every /start, with the source tag from links like t.me/<bot>?start=ig_creator1
-- No foreign key to users: a brand-new user's first /start is recorded before
-- onboarding creates their users row.
create table if not exists start_events (
  id          uuid primary key default gen_random_uuid(),
  user_id     bigint not null,               -- telegram user id
  source      text   not null default 'direct',
  is_new_user boolean not null default false,
  created_at  timestamptz not null default now()
);
create index if not exists start_events_source_idx on start_events (source, created_at);
create index if not exists start_events_user_idx   on start_events (user_id, created_at);

-- First source per user: the channel that actually brought them in.
create or replace view user_first_source as
  select distinct on (user_id) user_id, source, created_at
  from start_events
  order by user_id, created_at asc;

-- /care fake door: interest in a coordinated halal confinement-lady + pantang meals package.
-- One row per user; later answers overwrite earlier ones.
create table if not exists care_interest (
  user_id      bigint primary key references users(id) on delete cascade,
  trigger      text   not null,               -- 'command' | 'prompt'
  prompted_at  timestamptz,                   -- when the once-only prompt was shown
  tapped_at    timestamptz,                   -- when they opened the offer
  price_band   text,                          -- 'under_3k' | '3k_5k' | '5k_8k' | 'not_for_me'
  contact_ok   boolean,                       -- ok to message them on Telegram when ready
  updated_at   timestamptz not null default now()
);

alter table start_events  enable row level security;
alter table care_interest enable row level security;
