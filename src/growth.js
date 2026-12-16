// Growth experiments.
//
// T1 — Start-link source tracking. Share links like
//        https://t.me/<bot>?start=ig_creator1
//      and every /start is recorded in start_events with its source tag,
//      so we can see which channel brings users in (view: user_first_source).
//
// T2 — /care fake door. Measures interest in a coordinated halal
//      confinement-lady + pantang meals package before anything is built.
//      Shown on demand via /care, and once (as a gentle prompt after the
//      morning briefing) to mums at Recover day 1–10 or Prepare week 34+.
//      The copy says plainly that it isn't available yet.
//
// Tables: supabase_growth.sql

import { Markup } from 'telegraf';
import { supabase } from './db.js';

// ── T1: start-link source tracking ─────────────────────────────────────────────

// Telegram allows A–Z a–z 0–9 _ - in start payloads (max 64 chars).
function cleanSource(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64);
  return s || 'direct';
}

// Never throws: tracking must not block onboarding.
export async function recordStart(ctx) {
  try {
    const source = cleanSource(ctx.payload ?? ctx.startPayload);
    const { data: existing } = await supabase
      .from('users').select('id').eq('id', ctx.from.id).maybeSingle();
    await supabase.from('start_events').insert({
      user_id:     ctx.from.id,
      source,
      is_new_user: !existing,
    });
  } catch (err) {
    console.warn('recordStart failed (non-fatal):', err.message);
  }
}

// ── T2: /care fake door ─────────────────────────────────────────────────────────

const BANDS = {
  under_3k:   'Under S$3,000',
  '3k_5k':    'S$3,000–5,000',
  '5k_8k':    'S$5,000–8,000',
  not_for_me: 'Not for me',
};

const OFFER_TEXT =
  `🤍 *An idea we're exploring*\n\n` +
  `Some families want help beyond the app: a trained, halal-observant confinement lady ` +
  `and pantang meals delivered daily, coordinated for you as one package for the 44 days.\n\n` +
  `_This isn't available yet._ If something like this existed, roughly what would feel ` +
  `right for your family? Your answer shapes what we build.`;

function bandKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback(BANDS.under_3k, 'care_band_under_3k')],
    [Markup.button.callback(BANDS['3k_5k'],  'care_band_3k_5k')],
    [Markup.button.callback(BANDS['5k_8k'],  'care_band_5k_8k')],
    [Markup.button.callback(BANDS.not_for_me, 'care_band_not_for_me')],
  ]);
}

async function saveCare(userId, fields) {
  const { error } = await supabase.from('care_interest').upsert(
    { user_id: userId, ...fields, updated_at: new Date().toISOString() },
    { onConflict: 'user_id' },
  );
  if (error) console.warn('care_interest upsert failed:', error.message);
}

async function getCare(userId) {
  const { data } = await supabase
    .from('care_interest').select('*').eq('user_id', userId).maybeSingle();
  return data;
}

// /care — open the offer directly.
export async function handleCare(ctx) {
  const prior = await getCare(ctx.from.id);
  await saveCare(ctx.from.id, {
    trigger:   prior?.trigger || 'command',
    tapped_at: new Date().toISOString(),
  });
  return ctx.reply(OFFER_TEXT, { parse_mode: 'Markdown', ...bandKeyboard() });
}

// All callback_data starting with care_
export async function handleCareCallback(ctx) {
  const data   = ctx.callbackQuery.data;
  const userId = ctx.from.id;

  if (data === 'care_open') {
    const prior = await getCare(userId);
    await saveCare(userId, { trigger: prior?.trigger || 'prompt', tapped_at: new Date().toISOString() });
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    return ctx.reply(OFFER_TEXT, { parse_mode: 'Markdown', ...bandKeyboard() });
  }

  if (data === 'care_dismiss') {
    await ctx.answerCbQuery('No problem 🌿');
    return ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
  }

  if (data.startsWith('care_band_')) {
    const band = data.replace('care_band_', '');
    if (!BANDS[band]) return ctx.answerCbQuery();
    const prior = await getCare(userId);
    await saveCare(userId, { trigger: prior?.trigger || 'command', price_band: band });
    await ctx.answerCbQuery('Thank you');
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});

    if (band === 'not_for_me') {
      return ctx.reply('Thank you for telling us. That helps just as much 🌿');
    }
    return ctx.reply(
      'Thank you 🌿 Can we message you here on Telegram if this becomes available?',
      Markup.inlineKeyboard([
        [Markup.button.callback('Yes, message me', 'care_contact_yes')],
        [Markup.button.callback('No thanks',       'care_contact_no')],
      ]),
    );
  }

  if (data === 'care_contact_yes' || data === 'care_contact_no') {
    const ok = data === 'care_contact_yes';
    const prior = await getCare(userId);
    await saveCare(userId, { trigger: prior?.trigger || 'command', contact_ok: ok });
    await ctx.answerCbQuery();
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
    return ctx.reply(ok
      ? "Noted. We'll only message you about this if it launches 🤍"
      : "Noted. We won't message you about this 🌿");
  }

  return ctx.answerCbQuery();
}

// ── Once-only prompt after the morning briefing ────────────────────────────────

function daysSince(dateStr) {
  return Math.floor((Date.now() - new Date(dateStr).getTime()) / 86400000);
}

// Recover day 1–10, or Prepare week 34+ (due within 6 weeks).
export function isCareEligible(user) {
  if (!user || user.baby_role === 'father') return false;
  if (user.mode === 'recover' && user.baby_dob) {
    const day = daysSince(user.baby_dob) + 1;
    return day >= 1 && day <= 10;
  }
  if (user.mode === 'prepare' && user.due_date) {
    const daysToDue = -daysSince(user.due_date);
    return daysToDue >= 0 && daysToDue <= 42;
  }
  return false;
}

// Never throws. Sends at most once per user (any care_interest row = already seen).
export async function maybeSendCarePrompt(telegram, user) {
  try {
    if (!isCareEligible(user)) return;
    if (await getCare(user.id)) return;
    await saveCare(user.id, { trigger: 'prompt', prompted_at: new Date().toISOString() });
    await telegram.sendMessage(
      user.chat_id,
      `🤍 One quick question, only this once: would a halal confinement lady + pantang meals, ` +
      `coordinated for you, make these weeks easier?`,
      Markup.inlineKeyboard([
        [Markup.button.callback('Tell me more', 'care_open')],
        [Markup.button.callback('Not now',      'care_dismiss')],
      ]),
    );
  } catch (err) {
    console.warn('maybeSendCarePrompt failed (non-fatal):', err.message);
  }
}

// ── /growth — owner-only experiment readout ────────────────────────────────────

const isOwner = ctx =>
  process.env.ADMIN_USER_ID && ctx.from.id === Number(process.env.ADMIN_USER_ID);

export async function handleGrowth(ctx) {
  if (!isOwner(ctx)) return ctx.reply('Not authorised.');

  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const [{ data: starts }, { data: care }] = await Promise.all([
    supabase.from('start_events').select('source, is_new_user').gte('created_at', since),
    supabase.from('care_interest').select('trigger, prompted_at, tapped_at, price_band, contact_ok'),
  ]);

  const bySource = {};
  for (const s of starts || []) {
    const row = (bySource[s.source] ||= { starts: 0, newUsers: 0 });
    row.starts++;
    if (s.is_new_user) row.newUsers++;
  }
  const sourceLines = Object.entries(bySource)
    .sort((a, b) => b[1].newUsers - a[1].newUsers)
    .map(([src, r]) => `• ${src}: ${r.newUsers} new / ${r.starts} starts`)
    .join('\n') || '• none yet';

  const c = care || [];
  const prompted = c.filter(r => r.prompted_at).length;
  const tapped   = c.filter(r => r.tapped_at).length;
  const bands    = Object.keys(BANDS)
    .map(b => `${BANDS[b]}: ${c.filter(r => r.price_band === b).length}`).join(' · ');
  const contacts = c.filter(r => r.contact_ok).length;

  return ctx.reply(
    `📈 Growth, last 30 days\n\nStarts by source:\n${sourceLines}\n\n` +
    `/care fake door (all time):\n• prompted ${prompted}, opened ${tapped}\n• ${bands}\n• ok to contact: ${contacts}`,
  );
}
