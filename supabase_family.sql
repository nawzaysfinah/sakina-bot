-- Family followers, invite codes, and dismissed sleep guesses.
-- Run once in the Supabase SQL editor. Safe to run again.

-- People (grandparents, a parent at work) who get a quiet Telegram message
-- for each entry and the 8pm summary. They can't log or change anything.
create table if not exists baby_followers (
  baby_id     bigint not null,
  chat_id     bigint not null,
  name        text,
  is_caregiver boolean not null default false,
  created_at  timestamptz not null default now(),
  primary key (baby_id, chat_id)
);

-- Follow-only invite codes made with /family. Expire after 7 days.
create table if not exists baby_invites (
  code        text primary key,
  baby_id     bigint not null,
  created_by  bigint,
  expires_at  timestamptz not null
);

-- Sleep guesses someone said "not asleep" to, so neither the web app nor
-- the evening review offers them again.
create table if not exists sleep_guess_dismissed (
  baby_id     bigint not null,
  guess_key   text not null,
  created_at  timestamptz not null default now(),
  primary key (baby_id, guess_key)
);

alter table baby_followers        enable row level security;
alter table baby_invites          enable row level security;
alter table sleep_guess_dismissed enable row level security;
