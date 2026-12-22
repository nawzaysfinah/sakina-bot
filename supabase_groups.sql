-- Family group chats: lets the bot keep one pinned "right now" card per group.
-- Run once in Supabase: SQL Editor, New query, paste, Run. Safe to run again.
alter table baby_followers add column if not exists live_msg_id bigint;
alter table baby_followers add column if not exists live_text text;
