-- Tummy time: a new kind of entry, one running timer per baby, and a
-- per-person switch for the daytime reminders. Safe to run more than once.
-- Run it all at once in the Supabase SQL editor.

begin;

-- Replace the check on baby_events.kind (whatever it is called now) with one
-- that also allows 'tummy'. Every kind the bot already writes is kept.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'baby_events'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%kind%'
  loop
    execute format('alter table baby_events drop constraint %I', c.conname);
  end loop;
end $$;

alter table baby_events add constraint baby_events_kind_check
  check (kind in ('sleep', 'feed', 'diaper', 'note', 'pump', 'pd_question', 'tummy'));

-- Two people pressing Start at once still get one timer.
create unique index if not exists baby_events_one_open_tummy
  on baby_events (baby_id) where kind = 'tummy' and source = 'tap' and end_at is null;

-- Each parent can turn the reminders off with /tummy. On by default.
alter table users add column if not exists tummy_reminders boolean not null default true;

commit;
