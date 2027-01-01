-- Wake windows: a per-parent switch for the daytime "nap time soon?" heads-up.
-- Safe to run more than once. Until it runs, the bot sends no heads-ups and
-- the /wake screen shows no switch; everything else already works.

alter table users add column if not exists nap_reminders boolean not null default true;
