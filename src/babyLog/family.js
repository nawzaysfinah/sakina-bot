// Family followers: grandparents (or a parent at work) who want to see the
// baby's day as it happens. They get a silent message for each entry and the
// 8pm summary, and can't log or change anything.
//
//   /family          caregivers: invite code + who's following
//   /follow CODE     anyone: start following with a code from /family
//   /follow          caregivers: follow your own baby (e.g. while at work)
//   /unfollow        stop
//
// In a family group chat the same commands connect the whole group; see
// groups.js for what a group receives.

import { Markup } from 'telegraf';
import { clock, span } from './format.js';
import { isGroupId, refreshCard } from './groups.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const INVITE_DAYS = 7;

const newCode = () => Array.from({ length: 8 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
const firstName = (from) => from.first_name || from.username || 'Someone';
// Telegram Markdown fails on a stray _ or * in a name.
const plain = (s) => String(s || 'Someone').replace(/[*_`\[\]]/g, '');
const NO_TABLES = 'Family sharing needs a one-time database setup (supabase_family.sql). Ask whoever runs Sakina to do it.';

export function registerFamily(bot, { supabase, queries }) {
  bot.command('family', async (ctx) => {
    const baby = await queries.babyFor(ctx.from.id);
    if (!baby) return ctx.reply('Only parents can invite family. Set up a baby first with /newbaby.');

    const code = newCode();
    const { error } = await supabase.from('baby_invites').insert({
      code, baby_id: baby.id, created_by: ctx.from.id,
      expires_at: new Date(Date.now() + INVITE_DAYS * 864e5).toISOString(),
    });
    if (error) { console.error('invite failed', error.message); return ctx.reply(NO_TABLES); }

    const { data: followers } = await supabase.from('baby_followers')
      .select('chat_id, name, is_caregiver').eq('baby_id', baby.id).order('created_at');
    const list = (followers || []).map(f => `• ${plain(f.name)}${isGroupId(f.chat_id) ? ' (group chat)' : f.is_caregiver ? ' (parent)' : ''}`).join('\n');

    await ctx.reply(
      `👨‍👩‍👧 *Invite family to follow ${plain(baby.name)}*\n\n` +
      `Forward the next message to them. They'll get a quiet message each time something is logged, plus a summary at 8pm. They can't log or change anything.\n\n` +
      `The code works for ${INVITE_DAYS} days.\n\n` +
      `*Family group chat:* add me to the group and send /follow there. The group gets one pinned card that updates itself, a morning note and the evening story, instead of a message per entry.` +
      (list ? `\n\n*Following now:*\n${list}` : ''),
      {
        parse_mode: 'Markdown',
        ...((followers || []).length
          ? Markup.inlineKeyboard((followers || []).map(f => [Markup.button.callback(`Remove ${f.name || 'Someone'}`, `fam:rm:${f.chat_id}`)]))
          : {}),
      });
    return ctx.reply(`Follow ${baby.name} on Sakina: open https://t.me/${ctx.botInfo.username} and send\n\n/follow ${code}`);
  });

  bot.command('follow', async (ctx) => {
    const code = ctx.message.text.replace(/^\/follow(@\S+)?\s*/i, '').trim().toUpperCase();
    let babyId, babyName, isCaregiver = false;

    if (code) {
      const { data: invite, error } = await supabase.from('baby_invites')
        .select('baby_id, expires_at').eq('code', code).maybeSingle();
      if (error) { console.error('follow lookup failed', error.message); return ctx.reply(NO_TABLES); }
      if (!invite || new Date(invite.expires_at) < new Date()) {
        return ctx.reply('That code has expired or is wrong. Ask the parents to send a new one with /family.');
      }
      babyId = invite.baby_id;
      const { data: owner } = await supabase.from('users').select('baby_name').eq('id', babyId).maybeSingle();
      babyName = owner?.baby_name || 'the baby';
    } else {
      const baby = await queries.babyFor(ctx.from.id);
      if (!baby) return ctx.reply('Send the code you were given, like this:\n\n/follow ABCD2345');
      babyId = baby.id; babyName = baby.name; isCaregiver = true;
    }

    if (isGroupId(ctx.chat.id)) return followAsGroup(ctx, babyId, babyName);

    const { error } = await supabase.from('baby_followers').upsert({
      baby_id: babyId, chat_id: ctx.chat.id, name: firstName(ctx.from), is_caregiver: isCaregiver,
    });
    if (error) { console.error('follow failed', error.message); return ctx.reply(NO_TABLES); }

    return ctx.reply(
      `You're following ${babyName} 🤍\n\n` +
      `Each feed, nappy change and sleep will arrive here quietly, without buzzing your phone. ` +
      `At 8pm you'll get a short summary of the day.\n\nTo stop, send /unfollow.`);
  });

  async function followAsGroup(ctx, babyId, babyName) {
    // A group is never treated as a parent, so watch-outs never reach it.
    const { error } = await supabase.from('baby_followers').upsert({
      baby_id: babyId, chat_id: ctx.chat.id, name: ctx.chat.title || 'Family group', is_caregiver: false,
    });
    if (error) { console.error('group follow failed', error.message); return ctx.reply(NO_TABLES); }
    await ctx.reply(
      `This group now follows ${babyName} 🤍\n\n` +
      `I’ll keep one card pinned here that updates itself whenever something is logged, so there’s no stream of messages. ` +
      `You’ll also get a good-morning note at 7am, the day’s story at 8pm, a weekly story on Sundays, and the odd celebration.`);
    const card = await refreshCard(bot, supabase, queries, ctx.chat.id, { repost: true })
      .catch(e => { console.error('first card failed', e.description || e.message); return 'failed'; });
    if (card === 'unpinned') {
      await ctx.reply('To keep the card pinned at the top: make me an admin of this group with only the “Pin messages” permission. I’ll pin it straight away.');
    } else if (card === 'failed' || card === null) {
      await ctx.reply('The live card needs a one-time database update (supabase_groups.sql). Everything else is working.');
    }
  }

  bot.command('unfollow', async (ctx) => {
    if (isGroupId(ctx.chat.id)) {
      const { data: f } = await supabase.from('baby_followers').select('baby_id').eq('chat_id', ctx.chat.id).maybeSingle();
      const baby = await queries.babyFor(ctx.from.id);
      if (f && baby?.id !== f.baby_id) return ctx.reply('Only a parent can stop updates here. Or remove me from the group.');
    }
    const { data, error } = await supabase.from('baby_followers').delete().eq('chat_id', ctx.chat.id).select('baby_id');
    if (error) return ctx.reply(NO_TABLES);
    return ctx.reply(data?.length ? 'Done. You won’t get any more updates. Send /follow with a new code to start again.' : 'You weren’t following anyone.');
  });

  bot.action(/^fam:rm:(-?\d+)$/, async (ctx) => {
    const baby = await queries.babyFor(ctx.from.id);
    if (!baby) return ctx.answerCbQuery('Only parents can do this');
    const { data } = await supabase.from('baby_followers').delete()
      .eq('baby_id', baby.id).eq('chat_id', ctx.match[1]).select('name');
    await ctx.answerCbQuery(data?.length ? `Removed ${data[0].name || ''}`.trim() : 'Already removed');
  });
}

// ── Live updates ─────────────────────────────────────────────────────────────

const MIN = 60 * 1000;
const SETTLE_MS = 2 * MIN;   // wait a moment so an entry that's immediately undone isn't sent
const LOOKBACK_MS = 30 * MIN;

function describe(e, babyName) {
  const d = e.detail || {};
  if (e.kind === 'diaper') {
    const what = d.wet && d.dirty ? 'wet and dirty' : d.dirty ? 'dirty' : 'wet';
    return `🧷 ${babyName} had a nappy change (${what}) · ${clock(e.start_at)}`;
  }
  if (e.kind === 'sleep') {
    return e.end_at
      ? `😴 ${babyName} slept ${clock(e.start_at)} – ${clock(e.end_at)} (${span(new Date(e.end_at) - new Date(e.start_at))})`
      : `😴 ${babyName} fell asleep · ${clock(e.start_at)}`;
  }
  if (d.type === 'latch') {
    const side = d.side === 'both' ? 'both sides' : d.side ? `${d.side} side` : '';
    return `🤱 ${babyName} nursed${d.duration_min ? ` for ${d.duration_min} min` : ''}${side ? `, ${side}` : ''} · ${clock(e.start_at)}`;
  }
  const milk = { formula: 'formula', breast: 'breast milk' }[d.type];
  return `🍼 ${babyName} had ${d.amount_ml ? `${d.amount_ml}ml of ` : ''}${milk || 'a feed'} · ${clock(e.start_at)}`;
}

// Runs every minute. Each entry is claimed once in job_runs, so restarts
// and overlapping runs never send anything twice.
export async function notifyFollowers(bot, supabase, queries, now = Date.now()) {
  // Groups get the live card instead of a message per entry.
  const { data: followers, error } = await supabase.from('baby_followers').select('baby_id, chat_id').gt('chat_id', 0);
  if (error || !followers?.length) return 0;

  const babyIds = [...new Set(followers.map(f => f.baby_id))];
  const cols = 'id, baby_id, kind, start_at, end_at, detail, logged_by, created_at';
  const settled = new Date(now - SETTLE_MS).toISOString();
  const [{ data: created }, { data: woke }] = await Promise.all([
    supabase.from('baby_events').select(cols)
      .in('baby_id', babyIds).eq('source', 'tap').in('kind', ['feed', 'diaper', 'sleep'])
      .gte('created_at', new Date(now - LOOKBACK_MS).toISOString()).lte('created_at', settled)
      .order('created_at'),
    supabase.from('baby_events').select(cols)
      .in('baby_id', babyIds).eq('source', 'tap').eq('kind', 'sleep').not('end_at', 'is', null)
      .gte('end_at', new Date(now - 3 * 60 * MIN).toISOString()).lte('end_at', settled).lte('created_at', settled)
      .order('end_at'),
  ]);

  const messages = [];
  for (const e of created || []) {
    if (!(await queries.claimJob('notify', String(e.id)))) continue;
    if (e.kind === 'sleep' && e.end_at) await queries.claimJob('notify_wake', String(e.id));
    messages.push({ e, who: e.logged_by, text: (name) => describe(e, name) });
  }
  for (const e of woke || []) {
    if (!(await queries.claimJob('notify_wake', String(e.id)))) continue;
    const slept = span(new Date(e.end_at) - new Date(e.start_at));
    messages.push({ e, who: e.detail?.ended_by, text: (name) => `☀️ ${name} woke up · ${clock(e.end_at)}, after ${slept}` });
  }
  if (!messages.length) return 0;

  const ids = [...new Set([...babyIds, ...messages.map(m => m.who).filter(Boolean)])];
  const { data: users } = await supabase.from('users').select('id, name, baby_name').in('id', ids);
  const byId = Object.fromEntries((users || []).map(u => [String(u.id), u]));

  let sent = 0;
  for (const m of messages) {
    const babyName = byId[String(m.e.baby_id)]?.baby_name || 'Baby';
    const by = m.who && byId[String(m.who)]?.name?.split(' ')[0];
    const text = m.text(babyName) + (by ? ` — ${by}` : '');
    for (const f of followers) {
      if (f.baby_id !== m.e.baby_id || String(f.chat_id) === String(m.who)) continue;
      try {
        await bot.telegram.sendMessage(f.chat_id, text, { disable_notification: true });
        sent += 1;
      } catch (err) {
        // They blocked the bot or deleted the chat: stop sending to them.
        if (err.code === 403) await supabase.from('baby_followers').delete().eq('chat_id', f.chat_id);
        else console.error('follower update failed', f.chat_id, err.description || err.message);
      }
    }
  }
  return sent;
}
