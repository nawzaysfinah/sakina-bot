// Tummy time in Telegram: the 🐢 screen (timer, quick log, reminder switch),
// /tummy, daytime nudges and the "is the timer still running?" check.
// The rules for goals and nudges live in tummyTime.js, shared with the web app.

import { Markup } from 'telegraf';
import { clock, span } from './format.js';
import { quietHours } from './groups.js';
import { STALE_TIMER_MIN, nudgeDue, progressText, sessionMinutes, sgtDayStart, tummyToday } from './tummyTime.js';

const MIN = 60 * 1000;
const UNIQUE_VIOLATION = '23505';
const QUICK = [3, 5, 10, 15];
const TIPS = [
  'Short and often works best. Stop when it stops being fun.',
  'Lying face to face, on a parent’s chest, counts as tummy time too.',
  'Get down at eye level, or put a mirror or a toy in front.',
  'Always awake and always watched. Back to sleep, tummy to play.',
  'Try it after a nappy change, when the baby is awake and not too full.',
];

const notModified = (e) => /message is not modified/.test(e.description || e.message || '');
const tip = (now) => TIPS[Math.floor(now / (24 * 60 * MIN)) % TIPS.length];

// ── Data ─────────────────────────────────────────────────────────────────────

export async function loadEvents(supabase, babyId, now = Date.now()) {
  const { data, error } = await supabase.from('baby_events')
    .select('id, kind, start_at, end_at, source, logged_by')
    .eq('baby_id', babyId).eq('source', 'tap').in('kind', ['tummy', 'sleep', 'feed', 'diaper'])
    .gte('start_at', new Date(Math.min(sgtDayStart(now), now - 26 * 60 * MIN)).toISOString())
    .order('start_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

async function remindersOn(supabase, userId) {
  const { data } = await supabase.from('users').select('tummy_reminders').eq('id', userId).maybeSingle();
  return data?.tummy_reminders !== false;
}

// A baby on the floor is awake: close an open sleep that started before `at`.
async function wakeAt(supabase, babyId, at) {
  await supabase.from('baby_events').update({ end_at: new Date(at).toISOString() })
    .eq('baby_id', babyId).eq('kind', 'sleep').eq('source', 'tap').is('end_at', null)
    .lt('start_at', new Date(at).toISOString());
}

export async function startTimer(supabase, babyId, userId, now = Date.now()) {
  const { error } = await supabase.from('baby_events').insert({
    baby_id: babyId, source: 'tap', logged_by: userId, precision_min: 1,
    kind: 'tummy', start_at: new Date(now).toISOString(), end_at: null,
  });
  if (error?.code === UNIQUE_VIOLATION) return 'Already running';
  if (error) throw error;
  await wakeAt(supabase, babyId, now);
  return `Started ${clock(now)}`;
}

// minutes = null stops now; otherwise the session ended that long after it began.
export async function stopTimer(supabase, babyId, minutes = null, now = Date.now()) {
  const { data: open } = await supabase.from('baby_events').select('id, start_at')
    .eq('baby_id', babyId).eq('kind', 'tummy').eq('source', 'tap').is('end_at', null).maybeSingle();
  if (!open) return 'No timer running';
  const start = new Date(open.start_at).getTime();
  const end = minutes ? Math.min(now, start + minutes * MIN) : now;
  const { error } = await supabase.from('baby_events').update({ end_at: new Date(end).toISOString() })
    .eq('id', open.id).is('end_at', null);
  if (error) throw error;
  return `${Math.max(1, Math.round(sessionMinutes({ start_at: open.start_at, end_at: new Date(end) }, now)))} min of tummy time ✓`;
}

// A session that just finished, `minutes` long.
export async function logSession(supabase, babyId, userId, minutes, now = Date.now()) {
  const start = now - minutes * MIN;
  const { error } = await supabase.from('baby_events').insert({
    baby_id: babyId, source: 'tap', logged_by: userId, precision_min: 1,
    kind: 'tummy', start_at: new Date(start).toISOString(), end_at: new Date(now).toISOString(),
  });
  if (error) throw error;
  await wakeAt(supabase, babyId, start);
  return `${minutes} min of tummy time ✓`;
}

// ── Screen ───────────────────────────────────────────────────────────────────

export function screen({ babyName, today, reminders, note = null, now = Date.now() }) {
  const lines = [`🐢 ${babyName}'s tummy time`, ''];
  if (today.running) {
    lines.push(`⏱ On tummy since ${clock(today.running.start_at)} (${span(now - new Date(today.running.start_at))})`);
  }
  lines.push(`Today: ${progressText(today)}${today.minutes >= today.goal ? ' 🎉' : ''}`);
  if (today.last && !today.running) {
    lines.push(`Last: ${clock(today.last.start_at)}, ${Math.round(sessionMinutes(today.last, now))} min`);
  }
  lines.push('', tip(now));
  if (note) lines.push('', `✓ ${note}`);

  const rows = today.running
    ? [[Markup.button.callback('⏹ Done', 'tummy:stop')],
       [Markup.button.callback('It ended earlier:', 'tummy:noop'),
        ...[5, 10, 15].map(n => Markup.button.callback(`${n}m`, `tummy:stop:${n}`))]]
    : [[Markup.button.callback('▶️ Start timer', 'tummy:start')],
       [Markup.button.callback('Just did:', 'tummy:noop'),
        ...QUICK.map(n => Markup.button.callback(`${n}m`, `tummy:log:${n}`))]];
  rows.push([
    Markup.button.callback(reminders ? '🔔 Reminders on' : '🔕 Reminders off', `tummy:remind:${reminders ? 'off' : 'on'}`),
    Markup.button.callback('← Back', 'tap:back'),
  ]);
  return { text: lines.join('\n'), kb: Markup.inlineKeyboard(rows) };
}

async function screenFor(supabase, baby, userId, note, now = Date.now()) {
  const [events, reminders] = await Promise.all([loadEvents(supabase, baby.id, now), remindersOn(supabase, userId)]);
  return screen({ babyName: baby.name, today: tummyToday(events, { now, birthDate: baby.birth_date }), reminders, note, now });
}

// ── Telegram ─────────────────────────────────────────────────────────────────

export function registerTummy(bot, { supabase, queries }) {
  async function show(ctx, note) {
    const baby = await queries.babyFor(ctx.from.id);
    if (!baby) return ctx.answerCbQuery?.('Set up a profile first with /newbaby');
    const { text, kb } = await screenFor(supabase, baby, ctx.from.id, note);
    if (ctx.callbackQuery) {
      try { await ctx.editMessageText(text, kb); } catch (e) { if (!notModified(e)) throw e; }
    } else {
      await ctx.reply(text, kb);
    }
  }

  // Runs the change, then redraws the screen with what happened.
  const act = (work) => async (ctx) => {
    const baby = await queries.babyFor(ctx.from.id);
    if (!baby) return ctx.answerCbQuery('Set up a profile first with /newbaby');
    let note;
    try {
      note = await work(ctx, baby);
    } catch (e) {
      console.error('tummy time failed', e);
      return ctx.answerCbQuery("Sorry, that didn't save. Try again?");
    }
    await ctx.answerCbQuery(note);
    await show(ctx, note);
  };

  bot.command('tummy', (ctx) => show(ctx));
  bot.action('tummy:open', async (ctx) => { await ctx.answerCbQuery(); await show(ctx); });
  bot.action('tummy:noop', (ctx) => ctx.answerCbQuery('Tap a number of minutes'));

  bot.action('tummy:start', act((ctx, baby) => startTimer(supabase, baby.id, ctx.from.id)));
  bot.action('tummy:stop', act((ctx, baby) => stopTimer(supabase, baby.id)));
  bot.action(/^tummy:stop:(\d+)$/, act((ctx, baby) => stopTimer(supabase, baby.id, Number(ctx.match[1]))));
  bot.action(/^tummy:log:(\d+)$/, act((ctx, baby) => logSession(supabase, baby.id, ctx.from.id, Number(ctx.match[1]))));

  bot.action(/^tummy:remind:(on|off)$/, act(async (ctx) => {
    const on = ctx.match[1] === 'on';
    const { error } = await supabase.from('users').update({ tummy_reminders: on }).eq('id', ctx.from.id);
    if (error) throw error;
    return on ? 'Reminders on' : 'Reminders off. Turn them on again here any time';
  }));

  // From a reminder: just tidy the message away.
  bot.action('tummy:later', async (ctx) => {
    await ctx.answerCbQuery('OK');
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
  });
}

// ── Reminders ────────────────────────────────────────────────────────────────

// Parents grouped by baby, with each one's reminder switch. Returns null if
// the tummy SQL hasn't been run yet, so nothing is sent before tummy time can
// be logged.
async function parentsByBaby(supabase) {
  const { data, error } = await supabase.from('users')
    .select('id, chat_id, baby_name, baby_dob, linked_user_id, tummy_reminders')
    .or('baby_name.not.is.null,linked_user_id.not.is.null');
  if (error) return null;
  const babies = new Map();
  for (const u of data.filter(x => x.baby_name && !x.linked_user_id)) {
    babies.set(String(u.id), { id: u.id, name: u.baby_name, birthDate: u.baby_dob, parents: [] });
  }
  for (const u of data) {
    const b = babies.get(String(u.linked_user_id || u.id));
    if (b) b.parents.push({ chatId: u.chat_id || u.id, on: u.tummy_reminders !== false });
  }
  return [...babies.values()];
}

async function nudgesSoFar(supabase, babyId, dayKey) {
  const { data } = await supabase.from('job_runs').select('ran_at')
    .eq('job', 'tummy_nudge').like('run_key', `${babyId}:${dayKey}:%`)
    .order('ran_at', { ascending: false });
  return { count: data?.length || 0, lastAt: data?.[0] ? new Date(data[0].ran_at).getTime() : null };
}

export function nudgeText(babyName, today, now = Date.now()) {
  const done = today.minutes
    ? `${babyName} has had ${progressText(today)} today${today.last ? `, last at ${clock(today.last.end_at)}` : ''}.`
    : `No tummy time yet today. The goal for ${babyName}'s age is about ${today.goal} min a day, in short goes.`;
  return `🐢 Time for some tummy time?\n\n${done}\n\nIf ${babyName} is awake and content, a few minutes on the floor now would help. ${tip(now)}`;
}

// Runs every few minutes. Every send is claimed in job_runs, so restarts and
// overlapping runs never repeat one.
export async function sendTummyReminders(bot, supabase, queries, now = Date.now()) {
  const babies = await parentsByBaby(supabase);
  if (!babies) return 0;
  const dayKey = new Date(sgtDayStart(now) + 8 * 60 * MIN).toISOString().slice(0, 10);
  let sent = 0;

  for (const baby of babies) {
    const events = await loadEvents(supabase, baby.id, now);
    const today = tummyToday(events, { now, birthDate: baby.birthDate });

    // A timer left running: ask once whoever started it.
    const r = today.running;
    if (r && now - new Date(r.start_at).getTime() >= STALE_TIMER_MIN * MIN && await queries.claimJob('tummy_stale', String(r.id))) {
      const to = r.logged_by || baby.parents[0]?.chatId;
      if (to) {
        await bot.telegram.sendMessage(to,
          `⏱ The tummy timer is still running: started ${clock(r.start_at)}, ${span(now - new Date(r.start_at))} ago. Is ${baby.name} still on the floor?`,
          { disable_notification: quietHours(now), ...Markup.inlineKeyboard([
            [Markup.button.callback('⏹ Stop now', 'tummy:stop')],
            [Markup.button.callback('It ended earlier:', 'tummy:noop'),
             ...[5, 10, 15].map(n => Markup.button.callback(`${n}m`, `tummy:stop:${n}`))],
          ]) }).then(() => { sent += 1; }, e => console.error('tummy stale check failed', e.description || e.message));
      }
    }

    const to = baby.parents.filter(p => p.on);
    if (!to.length) continue;
    const so = await nudgesSoFar(supabase, baby.id, dayKey);
    const due = nudgeDue({ events, birthDate: baby.birthDate, now, lastNudgeAt: so.lastAt, nudgesToday: so.count });
    if (!due || !(await queries.claimJob('tummy_nudge', `${baby.id}:${dayKey}:${so.count + 1}`))) continue;

    const kb = Markup.inlineKeyboard([[
      Markup.button.callback('▶️ Start timer', 'tummy:start'),
      Markup.button.callback('Not now', 'tummy:later'),
    ]]);
    for (const p of to) {
      await bot.telegram.sendMessage(p.chatId, nudgeText(baby.name, due, now), kb)
        .then(() => { sent += 1; }, e => console.error('tummy nudge failed for', p.chatId, e.description || e.message));
    }
  }
  return sent;
}
