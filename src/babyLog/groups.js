// Family group chats.
//
// A group that follows a baby gets:
//   - one pinned "right now" card that the bot keeps editing (no new messages)
//   - a short good-morning note at 7am, the 8pm story, and the Sunday story
//   - a message when something worth celebrating happens
// and never gets per-entry pings, logging buttons or "things to keep an eye on".
//
// Telegram group and channel ids are negative; user ids are positive.

import { clock, span, currentRowDateStr } from './format.js';
import { ageDaysOf } from './brief.js';
import { fetchFeedWindow } from './feedWindow.js';
import { progressText, tummyToday } from './tummyTime.js';
import { cardLine, wakeFor } from './wake.js';

export const isGroupId = (chatId) => Number(chatId) < 0;
const MIN = 60 * 1000;
const GROUP_CMDS = new Set(['follow', 'unfollow', 'now']);
const SG_HOUR = (ms) => new Date(ms + 8 * 3600 * 1000).getUTCHours();

// ── Sending safely ───────────────────────────────────────────────────────────

// Sends to a follower chat, and tidies up when the chat has gone away:
// removed or blocked -> stop following; group upgraded -> move to the new id.
export async function sendTo(bot, supabase, chatId, text, extra = {}) {
  try {
    return await bot.telegram.sendMessage(chatId, text, extra);
  } catch (err) {
    const newId = err.parameters?.migrate_to_chat_id || err.response?.parameters?.migrate_to_chat_id;
    if (newId) {
      await supabase.from('baby_followers').update({ chat_id: newId, live_msg_id: null, live_text: null }).eq('chat_id', chatId);
      return bot.telegram.sendMessage(newId, text, extra);
    }
    if (err.code === 403 || /chat not found|kicked|not a member/i.test(err.description || '')) {
      await supabase.from('baby_followers').delete().eq('chat_id', chatId);
      return null;
    }
    throw err;
  }
}

export const quietHours = (now = Date.now()) => { const h = SG_HOUR(now); return h >= 22 || h < 7; };

// ── Keeping the group tidy ───────────────────────────────────────────────────

function commandOf(msg) {
  const m = /^\/([a-z0-9_]+)(?:@(\S+))?/i.exec(msg?.text || '');
  return m ? { name: m[1].toLowerCase(), to: m[2] } : null;
}

// Registered before every other handler. In a group the bot answers only its
// group commands and ignores everything else, so family chatter, replies to
// the card and stray /log commands never reach the logging or chat code.
export function groupGate(bot) {
  return async (ctx, next) => {
    const type = ctx.chat?.type;
    if (type === 'channel') return;
    if (type !== 'group' && type !== 'supergroup') return next();
    if (ctx.myChatMember || ctx.message?.migrate_to_chat_id) return next();

    const cmd = commandOf(ctx.message);
    if (!cmd) return; // ordinary chat
    if (cmd.to && cmd.to.toLowerCase() !== ctx.botInfo.username.toLowerCase()) return; // for another bot
    if (GROUP_CMDS.has(cmd.name)) return next();
    if (cmd.name === 'start' || cmd.name === 'help') return ctx.reply(groupHelp(ctx.botInfo.username));
    return ctx.reply(`In this group I only share updates. To log, open a private chat with me: t.me/${ctx.botInfo.username}`);
  };
}

const groupHelp = (botName) =>
  'Hi! I share the baby’s day with this group:\n\n' +
  '• a pinned card that always shows the latest (asleep or awake, last feed, last nappy)\n' +
  '• a good-morning note at 7am and the day’s story at 8pm\n' +
  '• a weekly story on Sundays\n\n' +
  'A parent connects this group by sending /follow here. ' +
  `Logging stays in the parents’ private chat with me (t.me/${botName}), so nothing here needs a reply.\n\n` +
  'To keep the card pinned, make me an admin with only the “Pin messages” permission.';

export function registerGroups(bot, { supabase, queries }) {
  // Added to a group, removed, or given admin rights.
  bot.on('my_chat_member', async (ctx) => {
    const chatId = ctx.chat.id;
    if (!isGroupId(chatId)) return;
    const { old_chat_member: was, new_chat_member: now } = ctx.myChatMember;
    if (['left', 'kicked'].includes(now.status)) {
      await supabase.from('baby_followers').delete().eq('chat_id', chatId);
      return;
    }
    if (['left', 'kicked'].includes(was.status)) {
      return ctx.reply(groupHelp(ctx.botInfo.username)).catch(() => {});
    }
    if (now.status === 'administrator' && now.can_pin_messages !== false) {
      // Just made admin: pin the card if there is one.
      const { data } = await supabase.from('baby_followers').select('live_msg_id').eq('chat_id', chatId).maybeSingle();
      if (data?.live_msg_id) await pin(bot, chatId, data.live_msg_id);
    }
  });

  // A group that becomes a supergroup gets a new id.
  bot.on('message', async (ctx, next) => {
    const to = ctx.message?.migrate_to_chat_id;
    if (!to) return next();
    await supabase.from('baby_followers').update({ chat_id: to, live_msg_id: null, live_text: null }).eq('chat_id', ctx.chat.id);
  });

  bot.command('now', async (ctx) => {
    if (!isGroupId(ctx.chat.id)) return ctx.reply('/now shows the live card in a family group. Here, use /log.');
    const { data, error } = await supabase.from('baby_followers').select('baby_id').eq('chat_id', ctx.chat.id).maybeSingle();
    if (error || !data) return ctx.reply('This group isn’t following a baby yet. A parent can send /follow here.');
    const ok = await refreshCard(bot, supabase, queries, ctx.chat.id, { repost: true });
    if (ok === 'unpinned') await ctx.reply('Tip: make me an admin with the “Pin messages” permission and I’ll keep this card pinned at the top.');
  });
}

// ── The live card ────────────────────────────────────────────────────────────

function feedText(d = {}) {
  if (d.type === 'latch') {
    const side = d.side === 'both' ? 'both sides' : d.side ? `${d.side} side` : '';
    return ['nursed', d.duration_min ? `${d.duration_min} min` : '', side].filter(Boolean).join(', ');
  }
  const milk = { formula: 'formula', breast: 'breast milk' }[d.type] || 'bottle';
  return d.amount_ml ? `${d.amount_ml}ml ${milk}` : milk;
}

const nappyText = (d = {}) => (d.wet && d.dirty ? 'wet and dirty' : d.dirty ? 'dirty' : 'wet');

function hm(min) {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

// Text only changes when something is logged (all times are clock times, not
// "5 min ago"), so the card is edited a handful of times a day, not every minute.
export function cardText({ babyName, events, today, nextFeedMs, birthDate = null, wake = null, now = Date.now() }) {
  const latest = (pred) => events.filter(pred).sort((a, b) => new Date(b.start_at) - new Date(a.start_at))[0];
  const sleep = latest(e => e.kind === 'sleep');
  const feed = latest(e => e.kind === 'feed');
  const nappy = latest(e => e.kind === 'diaper');

  const lines = [`👶 ${babyName}, right now`, ''];
  if (sleep && !sleep.end_at) lines.push(`😴 Asleep since ${clock(sleep.start_at)}`);
  else if (sleep) {
    lines.push(`☀️ Awake since ${clock(sleep.end_at)} (slept ${span(new Date(sleep.end_at) - new Date(sleep.start_at))})`);
    // Only when it's about this same wake-up, in case the two lists disagree.
    const next = wake && wake.since === new Date(sleep.end_at).getTime() && cardLine(babyName, wake);
    if (next) lines.push(next);
  }
  if (feed) lines.push(`🍼 Last feed ${clock(feed.start_at)}, ${feedText(feed.detail)}`);
  if (nappy) lines.push(`🧷 Last nappy ${clock(nappy.start_at)}, ${nappyText(nappy.detail)}`);
  // Running: a clock time only, so the card isn't edited every minute.
  const tummy = tummyToday(events, { now, birthDate });
  if (tummy.running) lines.push(`🐢 On tummy time since ${clock(tummy.running.start_at)}`);
  else if (tummy.minutes) lines.push(`🐢 Tummy time today: ${progressText(tummy)}${tummy.minutes >= tummy.goal ? ' 🎉' : ''}`);
  if (lines.length === 2) lines.push('Nothing logged in the last two days.');
  if (nextFeedMs && nextFeedMs > now - 30 * MIN && feed) lines.push(`⏰ Next feed likely around ${clock(nextFeedMs)}`);

  const since = SG_HOUR(now) >= 19 ? 'Since 7pm' : 'Since 7pm yesterday';
  if (today && (today.feeds || today.sleep_min || today.wet || today.dirty)) {
    const bits = [];
    if (today.sleep_min) bits.push(`${hm(today.sleep_min)} sleep`);
    if (today.feeds) bits.push(`${today.feeds} feed${today.feeds === 1 ? '' : 's'}`);
    if (today.wet || today.dirty) bits.push(`${today.wet || 0} wet and ${today.dirty || 0} dirty nappies`);
    lines.push('', `${since}: ${bits.join(', ')}`);
  } else {
    lines.push('', `${since}: nothing logged yet`);
  }
  return lines.join('\n');
}

async function buildCard(supabase, queries, babyId, now = Date.now()) {
  const { data: owner } = await supabase.from('users').select('baby_name, baby_dob').eq('id', babyId).maybeSingle();
  const { data: events } = await supabase.from('baby_events')
    .select('kind, start_at, end_at, detail')
    .eq('baby_id', babyId).eq('source', 'tap').in('kind', ['sleep', 'feed', 'diaper', 'tummy'])
    .gte('start_at', new Date(now - 48 * 60 * MIN).toISOString())
    .lte('start_at', new Date(now).toISOString());
  const day = currentRowDateStr(new Date(now));
  const rows = await queries.days(babyId, day, day).catch(() => []);
  const lastFeed = (events || []).filter(e => e.kind === 'feed').sort((a, b) => new Date(b.start_at) - new Date(a.start_at))[0];
  let nextFeedMs = null;
  if (lastFeed) {
    nextFeedMs = await fetchFeedWindow(babyId, lastFeed.detail, lastFeed.start_at, supabase, owner?.baby_dob)
      .then(w => w.predictedMs).catch(() => null);
  }
  const wake = await wakeFor(supabase, babyId, owner?.baby_dob, now).catch(() => null);
  return cardText({ babyName: owner?.baby_name || 'Baby', events: events || [], today: rows?.find(r => r.row_date === day), nextFeedMs, birthDate: owner?.baby_dob, wake, now });
}

async function pin(bot, chatId, msgId) {
  try {
    await bot.telegram.pinChatMessage(chatId, msgId, { disable_notification: true });
    return true;
  } catch {
    return false; // not an admin with pin rights; the card still works unpinned
  }
}

const stamp = (now) => `\n\nUpdated ${clock(now)}. This message updates itself.`;

// Edits the group's card if the picture has changed. Posts (and pins) a new
// card the first time, after /now, or when the old one was deleted.
export async function refreshCard(bot, supabase, queries, chatId, { repost = false, now = Date.now() } = {}) {
  const { data: f, error } = await supabase.from('baby_followers')
    .select('baby_id, chat_id, live_msg_id, live_text').eq('chat_id', chatId).maybeSingle();
  if (error || !f) return null;
  const body = await buildCard(supabase, queries, f.baby_id, now);
  if (!repost && f.live_msg_id && body === f.live_text) return 'same';

  if (!repost && f.live_msg_id) {
    try {
      await bot.telegram.editMessageText(chatId, f.live_msg_id, undefined, body + stamp(now));
      await supabase.from('baby_followers').update({ live_text: body }).eq('chat_id', chatId);
      return 'edited';
    } catch (err) {
      if (/not modified/i.test(err.description || '')) {
        await supabase.from('baby_followers').update({ live_text: body }).eq('chat_id', chatId);
        return 'same';
      }
      if (!/not found|can't be edited|message to edit/i.test(err.description || '')) throw err;
      // The card was deleted: fall through and post a fresh one.
    }
  }

  const sent = await sendTo(bot, supabase, chatId, body + stamp(now), { disable_notification: true });
  if (!sent) return null;
  const target = sent.chat?.id ?? chatId;
  if (f.live_msg_id) {
    bot.telegram.unpinChatMessage(target, { message_id: f.live_msg_id }).catch(() => {});
    bot.telegram.deleteMessage(target, f.live_msg_id).catch(() => {});
  }
  await supabase.from('baby_followers').update({ live_msg_id: sent.message_id, live_text: body }).eq('chat_id', target);
  return (await pin(bot, target, sent.message_id)) ? 'posted' : 'unpinned';
}

export async function updateLiveCards(bot, supabase, queries, now = Date.now()) {
  const { data: groups, error } = await supabase.from('baby_followers').select('chat_id, live_msg_id').lt('chat_id', 0);
  if (error || !groups?.length) return 0;
  let changed = 0;
  for (const g of groups) {
    try {
      const r = await refreshCard(bot, supabase, queries, g.chat_id, { now });
      if (r && r !== 'same') changed += 1;
    } catch (e) {
      console.error('live card failed', g.chat_id, e.description || e.message);
    }
  }
  return changed;
}

// ── Celebrations ─────────────────────────────────────────────────────────────

// A new longest sleep, checked as each sleep ends. Needs a week of history so
// the first few days aren't all "records", and skips implausible sleeps that
// were probably a forgotten wake-up tap.
export async function celebrateRecords(bot, supabase, queries, now = Date.now()) {
  const { data: followers, error } = await supabase.from('baby_followers').select('baby_id, chat_id');
  if (error || !followers?.length) return 0;
  const babyIds = [...new Set(followers.map(f => f.baby_id))];
  const { data: ended } = await supabase.from('baby_events').select('id, baby_id, start_at, end_at')
    .in('baby_id', babyIds).eq('kind', 'sleep').eq('source', 'tap').not('end_at', 'is', null)
    .gte('end_at', new Date(now - 3 * 60 * MIN).toISOString()).lte('end_at', new Date(now - 2 * MIN).toISOString());

  let sent = 0;
  for (const s of ended || []) {
    if (!(await queries.claimJob('celebrate_sleep', String(s.id)))) continue;
    const mins = (new Date(s.end_at) - new Date(s.start_at)) / MIN;
    if (mins < 120 || mins > 8 * 60) continue;

    const since = new Date(new Date(s.start_at) - 30 * 24 * 60 * MIN).toISOString();
    const { data: before } = await supabase.from('baby_events').select('start_at, end_at')
      .eq('baby_id', s.baby_id).eq('kind', 'sleep').not('end_at', 'is', null)
      .gte('start_at', since).lt('start_at', s.start_at);
    const prior = (before || []).map(b => (new Date(b.end_at) - new Date(b.start_at)) / MIN).filter(m => m <= 8 * 60);
    const firstDay = (before || []).reduce((m, b) => Math.min(m, new Date(b.start_at).getTime()), Infinity);
    if (!prior.length || new Date(s.start_at) - firstDay < 7 * 24 * 60 * MIN) continue;
    const best = Math.max(...prior);
    if (mins < best + 10) continue;

    const { data: owner } = await supabase.from('users').select('baby_name').eq('id', s.baby_id).maybeSingle();
    const name = owner?.baby_name || 'Baby';
    const text = `🎉 New record! ${name} just slept ${hm(mins)} in one go (${clock(s.start_at)} – ${clock(s.end_at)}), ` +
      `the longest stretch in the past month. The previous best was ${hm(best)}.`;
    sent += await toEveryone(bot, supabase, queries, s.baby_id, text, { disable_notification: quietHours(now) });
  }
  return sent;
}

// Parents (private chats) and every follower, each chat once.
async function toEveryone(bot, supabase, queries, babyId, text, extra) {
  const caregivers = (await queries.allCaregivers()).filter(c => c.babies.id === babyId).map(c => String(c.telegram_user_id));
  const { data: followers } = await supabase.from('baby_followers').select('chat_id').eq('baby_id', babyId);
  const chats = [...new Set([...caregivers, ...(followers || []).map(f => String(f.chat_id))])];
  let n = 0;
  for (const id of chats) {
    await sendTo(bot, supabase, id, text, extra).then(r => { if (r) n += 1; },
      e => console.error('family message failed', id, e.description || e.message));
  }
  return n;
}

// ── 7am good morning for family ──────────────────────────────────────────────

export function milestoneToday(birthDate, now = new Date()) {
  const days = ageDaysOf({ birth_date: birthDate }, now);
  if (days == null || days <= 0) return null;
  if (days === 100) return '100 days old today 💯';
  if (days < 91 && days % 7 === 0) return `${days / 7} week${days === 7 ? '' : 's'} old today`;
  // Sent at 7am, when the notebook date is today's date.
  const [by, bm, bd] = birthDate.split('-').map(Number);
  const [ty, tm, td] = currentRowDateStr(now).split('-').map(Number);
  const months = (ty * 12 + tm) - (by * 12 + bm);
  if (days >= 91 && td === bd && months > 0 && months <= 24) return `${months} month${months === 1 ? '' : 's'} old today`;
  return null;
}

// Facts only, no AI: the overnight picture from 7pm to 7am.
export function morningText({ babyName, birthDate, events, now = new Date() }) {
  const end = now.getTime(), start = end - 12 * 60 * MIN;
  const inNight = (t) => { const ms = new Date(t).getTime(); return ms >= start && ms < end; };
  const sleeps = events.filter(e => e.kind === 'sleep' && e.end_at && inNight(e.start_at));
  const feeds = events.filter(e => e.kind === 'feed' && inNight(e.start_at));
  const lines = [`☀️ Good morning from ${babyName}!`];
  const milestone = milestoneToday(birthDate, now);
  if (milestone) lines.push(`🎂 ${babyName} is ${milestone}`);
  lines.push('');

  if (sleeps.length) {
    const durs = sleeps.map(s => ({ s, m: (new Date(s.end_at) - new Date(s.start_at)) / MIN }));
    const total = durs.reduce((a, d) => a + d.m, 0);
    const best = durs.sort((a, b) => b.m - a.m)[0];
    lines.push(`Overnight (7pm to 7am): ${hm(total)} of sleep logged. Longest stretch ${hm(best.m)}, from ${clock(best.s.start_at)} to ${clock(best.s.end_at)}.`);
  }
  if (feeds.length) lines.push(`${feeds.length} night feed${feeds.length === 1 ? '' : 's'}, at ${feeds.map(f => clock(f.start_at)).join(', ')}.`);
  if (!sleeps.length && !feeds.length) return milestone ? lines.slice(0, 2).join('\n') : null;
  return lines.join('\n');
}

export async function sendFamilyMornings(bot, supabase, queries, now = new Date()) {
  const { data: followers, error } = await supabase.from('baby_followers').select('baby_id, chat_id, is_caregiver');
  if (error || !followers?.length) return 0;
  let sent = 0;
  for (const babyId of new Set(followers.map(f => f.baby_id))) {
    const { data: owner } = await supabase.from('users').select('baby_name, baby_dob').eq('id', babyId).maybeSingle();
    const { data: events } = await supabase.from('baby_events').select('kind, start_at, end_at')
      .eq('baby_id', babyId).eq('source', 'tap').in('kind', ['sleep', 'feed'])
      .gte('start_at', new Date(now - 12 * 60 * MIN).toISOString());
    const text = morningText({ babyName: owner?.baby_name || 'Baby', birthDate: owner?.baby_dob, events: events || [], now });
    if (!text) continue;
    // Parents already get their own 7am report.
    for (const f of followers.filter(x => x.baby_id === babyId && !x.is_caregiver)) {
      await sendTo(bot, supabase, f.chat_id, text).then(r => { if (r) sent += 1; },
        e => console.error('morning note failed', f.chat_id, e.description || e.message));
    }
  }
  return sent;
}

