// Wake windows in Telegram: the ☀️ screen (/wake), the line on /log and the
// family card, and the daytime "nap soon" heads-up.
// The numbers come from wakeWindow.js, shared with the web app.

import { Markup } from 'telegraf';
import { clock } from './format.js';
import { LEARN_DAYS, dur, headsUpDue, rangeText, wakeNow } from './wakeWindow.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

const notModified = (e) => /message is not modified/.test(e.description || e.message || '');

const TIRED_SIGNS = 'yawning, rubbing eyes, staring off, turning away or getting fussy';

// ── Data ─────────────────────────────────────────────────────────────────────

// Sleeps from the last week and a day, from the same view the web app reads,
// so both show the same window.
export async function loadSleeps(supabase, babyId, now = Date.now()) {
  const { data, error } = await supabase.from('baby_events_effective')
    .select('kind, start_at, end_at')
    .eq('baby_id', babyId).eq('kind', 'sleep')
    .gte('start_at', new Date(now - (LEARN_DAYS + 1) * DAY).toISOString())
    .lte('start_at', new Date(now).toISOString());
  if (error) throw error;
  return data || [];
}

export async function wakeFor(supabase, babyId, birthDate, now = Date.now()) {
  return wakeNow(await loadSleeps(supabase, babyId, now), { now, birthDate });
}

async function remindersOn(supabase, userId) {
  const { data, error } = await supabase.from('users').select('nap_reminders').eq('id', userId).maybeSingle();
  if (error) return null; // column missing: supabase_wake.sql not run yet
  return data?.nap_reminders !== false;
}

// ── Text ─────────────────────────────────────────────────────────────────────

// One line for the /log status, e.g. "💤 Next sleep ~3:10pm (usually awake 2h)".
export function statusText(w, now = Date.now()) {
  if (!w?.usual) return null;
  const usual = w.usual.learned ? `usually awake ${dur(w.usual.minutes)}` : `age guide ${rangeText(w.usual)} awake`;
  if (w.sleepAt > now) return `💤 Next sleep ~${clock(w.sleepAt)} (${usual})`;
  return `💤 Ready for sleep: awake ${dur(w.awake)}, ${usual}`;
}

// For the family card. A clock time only, so the card isn't edited every minute.
export function cardLine(babyName, w) {
  if (!w?.usual) return null;
  const why = w.usual.learned
    ? `${babyName} usually stays awake about ${dur(w.usual.minutes)} between sleeps`
    : `about ${rangeText(w.usual)} awake is typical at this age`;
  return `💤 Next sleep likely around ${clock(w.sleepAt)} (${why})`;
}

export function screen({ babyName, w, reminders, note = null, now = Date.now() }) {
  const lines = [`☀️ ${babyName}'s wake windows`, ''];
  if (!w) {
    lines.push('No wake window right now: either asleep, or the last sleep was a long time ago.',
      'Log sleeps with the time they start and end, and this fills in.');
  } else {
    lines.push(`Awake ${dur(w.awake)}, since ${clock(w.since)}`);
    if (w.usual) {
      lines.push(w.sleepAt > now ? `Next sleep around ${clock(w.sleepAt)}` : `Ready for sleep now (usual ${dur(w.usual.minutes)})`);
      lines.push('');
      if (w.usual.learned) {
        lines.push(`Usual: about ${dur(w.usual.minutes)} awake (most between ${rangeText(w.usual)}), from ${w.usual.samples} wake windows this week.`);
        if (w.usual.guide) lines.push(`Guide for this age: ${rangeText(w.usual.guide)}.`);
      } else {
        lines.push(`Guide for this age: ${rangeText(w.usual)} awake. After a few more days of logged sleeps this switches to ${babyName}'s own pattern.`);
      }
    }
  }
  lines.push('', `Tired signs beat the clock: ${TIRED_SIGNS}. Settling then is usually easier than waiting until overtired.`);
  if (note) lines.push('', `✓ ${note}`);

  const rows = [];
  if (reminders !== null) {
    rows.push([Markup.button.callback(reminders ? '🔔 Nap heads-up on' : '🔕 Nap heads-up off', `wake:remind:${reminders ? 'off' : 'on'}`)]);
  }
  rows.push([Markup.button.callback('← Back', 'tap:back')]);
  return { text: lines.join('\n'), kb: Markup.inlineKeyboard(rows) };
}

export function headsUpText(babyName, w) {
  return `😴 Nap time soon?\n\n${babyName} has been awake ${dur(w.awake)}, since ${clock(w.since)}. ` +
    `This week ${babyName} has usually gone back to sleep after about ${dur(w.usual.minutes)} awake, so around ${clock(w.sleepAt)}.\n\n` +
    `Watch for tired signs: ${TIRED_SIGNS}.`;
}

// ── Telegram ─────────────────────────────────────────────────────────────────

export function registerWake(bot, { supabase, queries }) {
  async function show(ctx, note) {
    const baby = await queries.babyFor(ctx.from.id);
    if (!baby) return ctx.callbackQuery ? ctx.answerCbQuery('Set up a profile first with /newbaby') : ctx.reply('Set up a profile first with /newbaby');
    const [w, reminders] = await Promise.all([wakeFor(supabase, baby.id, baby.birth_date), remindersOn(supabase, ctx.from.id)]);
    const { text, kb } = screen({ babyName: baby.name, w, reminders, note });
    if (ctx.callbackQuery) {
      try { await ctx.editMessageText(text, kb); } catch (e) { if (!notModified(e)) throw e; }
    } else {
      await ctx.reply(text, kb);
    }
  }

  bot.command('wake', (ctx) => show(ctx));
  bot.action('wake:open', async (ctx) => { await ctx.answerCbQuery(); await show(ctx); });

  bot.action(/^wake:remind:(on|off)$/, async (ctx) => {
    const on = ctx.match[1] === 'on';
    const { error } = await supabase.from('users').update({ nap_reminders: on }).eq('id', ctx.from.id);
    if (error) {
      console.error('nap reminder switch failed', error);
      return ctx.answerCbQuery("Sorry, that didn't save. Try again?");
    }
    const note = on ? 'Nap heads-up on' : 'Nap heads-up off. Turn it on again with /wake';
    await ctx.answerCbQuery(note);
    // From the heads-up message itself: just drop the buttons.
    if (ctx.callbackQuery.message?.text?.startsWith('😴')) {
      return ctx.editMessageReplyMarkup(undefined).catch(() => {});
    }
    await show(ctx, note);
  });

  bot.action('wake:ok', async (ctx) => {
    await ctx.answerCbQuery('OK');
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  });
}

// ── Heads-up ─────────────────────────────────────────────────────────────────

// Parents grouped by baby, with each one's switch. null if supabase_wake.sql
// hasn't been run, so nothing is sent before it can be turned off.
async function parentsByBaby(supabase) {
  const { data, error } = await supabase.from('users')
    .select('id, chat_id, baby_name, baby_dob, linked_user_id, nap_reminders')
    .or('baby_name.not.is.null,linked_user_id.not.is.null');
  if (error) return null;
  const babies = new Map();
  for (const u of data.filter(x => x.baby_name && !x.linked_user_id)) {
    babies.set(String(u.id), { id: u.id, name: u.baby_name, birthDate: u.baby_dob, parents: [] });
  }
  for (const u of data) {
    const b = babies.get(String(u.linked_user_id || u.id));
    if (b) b.parents.push({ chatId: u.chat_id || u.id, on: u.nap_reminders !== false });
  }
  return [...babies.values()];
}

// Runs every few minutes. One heads-up per wake window (claimed in job_runs
// by the wake-up time), so restarts and overlapping runs never repeat it.
export async function sendNapHeadsUps(bot, supabase, queries, now = Date.now()) {
  const babies = await parentsByBaby(supabase);
  if (!babies) return 0;
  let sent = 0;
  for (const baby of babies) {
    const to = baby.parents.filter(p => p.on);
    if (!to.length) continue;
    const w = headsUpDue(await loadSleeps(supabase, baby.id, now), { now, birthDate: baby.birthDate });
    if (!w || !(await queries.claimJob('nap_heads_up', `${baby.id}:${w.since}`))) continue;
    const kb = Markup.inlineKeyboard([[
      Markup.button.callback('😴 Log sleep', 'tap:sleep'),
      Markup.button.callback('OK', 'wake:ok'),
    ], [Markup.button.callback('🔕 Turn off nap heads-ups', 'wake:remind:off')]]);
    for (const p of to) {
      await bot.telegram.sendMessage(p.chatId, headsUpText(baby.name, w), kb)
        .then(() => { sent += 1; }, e => console.error('nap heads-up failed for', p.chatId, e.description || e.message));
    }
  }
  return sent;
}
