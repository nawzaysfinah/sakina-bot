// Evening reconciliation report — sent at 8:30pm SGT.
// 1. Feed merge candidates: same-type feeds 30–90 min apart that weren't auto-merged.
// 2. Likely unlogged sleeps, guessed from the feeds and nappies around them
//    (see sleepGuess.js). Guesses already answered in the web app are skipped.

import { guessSleeps, guessReason } from './sleepGuess.js';

const SG_OFFSET_MS = 8 * 3600 * 1000;

function currentSgtDate(now = new Date()) {
  return new Date(now.getTime() + SG_OFFSET_MS).toISOString().slice(0, 10);
}

function dayBoundsUtc(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return {
    start: new Date(Date.UTC(y, m - 1, d, -8, 0, 0, 0)).toISOString(),
    end:   new Date(Date.UTC(y, m - 1, d + 1, -8, 0, 0, 0)).toISOString(),
  };
}

function clockSgt(ts) {
  return new Date(ts).toLocaleString('en-SG', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Singapore',
  }).toLowerCase().replace(/ /g, '');
}

export async function sendReconciliationReport(bot, supabase, queries) {
  const caregivers = await queries.allCaregivers();
  const today      = currentSgtDate();

  for (const c of caregivers) {
    const { start, end } = dayBoundsUtc(today);

    // Two weeks of entries so the guesses can learn this baby's rhythm.
    const { data: recent } = await supabase.from('baby_events')
      .select('id, kind, start_at, end_at, detail, source')
      .eq('baby_id', c.babies.id)
      .eq('source', 'tap')
      .gte('start_at', new Date(Date.now() - 14 * 864e5).toISOString())
      .lt('start_at', end)
      .order('start_at', { ascending: true });
    const events = (recent || []).filter(e => new Date(e.start_at) >= new Date(start));
    const { data: skipped } = await supabase.from('sleep_guess_dismissed')
      .select('guess_key').eq('baby_id', c.babies.id);

    if (!events?.length) continue;

    // ── Feed merge candidates ────────────────────────────────────────────────
    // Same type, 30–90 min apart, both have amounts, neither already merged (no parts[])
    const feeds = events.filter(e => e.kind === 'feed' && e.detail?.amount_ml > 0);
    const mergeCandidates = [];
    for (let i = 1; i < feeds.length; i++) {
      const a = feeds[i - 1], b = feeds[i];
      const diffMin = (new Date(b.start_at) - new Date(a.start_at)) / 60000;
      if (
        diffMin > 30 && diffMin <= 90 &&
        a.detail.type === b.detail.type &&
        !a.detail.parts && !b.detail.parts
      ) {
        mergeCandidates.push({ a, b, diffMin: Math.round(diffMin) });
      }
    }

    // ── Likely unlogged sleeps ──────────────────────────────────────────────
    const sleepCandidates = guessSleeps(recent || [], {
      since: new Date(start).getTime(),
      dismissed: new Set((skipped || []).map(r => r.guess_key)),
    });

    const total = mergeCandidates.length + sleepCandidates.length;
    if (total === 0) continue;

    try {
      const babyName = c.babies.name;
      await bot.telegram.sendMessage(
        c.telegram_user_id,
        `🌙 *${babyName} — Evening review*\n\nFound ${total} item${total !== 1 ? 's' : ''} to check:`,
        { parse_mode: 'Markdown' },
      );

      for (const { a, b, diffMin } of mergeCandidates) {
        const icon      = a.detail.type === 'formula' ? '🍶' : '🍼';
        const typeLabel = a.detail.type === 'formula' ? 'Formula' : a.detail.type === 'breast' ? 'Breast' : 'Feed';
        const combined  = a.detail.amount_ml + b.detail.amount_ml;
        const msgText   = `${icon} *Merge feeds?*\n${clockSgt(a.start_at)} · ${a.detail.amount_ml}ml\n${clockSgt(b.start_at)} · ${b.detail.amount_ml}ml (${diffMin} min later)\n→ ${combined}ml as one ${typeLabel} feed`;
        await bot.telegram.sendMessage(c.telegram_user_id, msgText, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ Merge', callback_data: `rec:feed:${a.id}:${b.id}` },
              { text: '❌ Skip',  callback_data: 'rec:skip' },
            ]],
          },
        });
      }

      for (const g of sleepCandidates) {
        const h       = Math.floor(g.minutes / 60);
        const m       = g.minutes % 60;
        const durStr  = h > 0 ? `${h}h ${m}m` : `${m}m`;
        const msgText = `😴 *Asleep ${clockSgt(g.start)} – ${clockSgt(g.end)}?* (${durStr})\nNo sleep logged ${guessReason(g, clockSgt)}.`;
        await bot.telegram.sendMessage(c.telegram_user_id, msgText, {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ Log sleep',  callback_data: `rec:sleep:${g.start / 1000}:${g.end / 1000}` },
              { text: '❌ Not asleep', callback_data: `rec:sskip:${g.key}` },
            ]],
          },
        });
      }
    } catch (e) {
      console.error('reconciliation report failed for', c.telegram_user_id, e.description || e.message);
    }
  }
}
