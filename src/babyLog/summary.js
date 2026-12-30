// 8pm daily summary for parents and followers.
//
// Covers the notebook day that just ended (7pm yesterday to 7pm today) and
// compares it with the week before and with typical ranges for the baby's age.
// Every number and every comparison is worked out here; Gemini only turns them
// into friendly sentences. "Things to keep an eye on" is written here, not by
// the AI, and only goes to parents.

import { addDays, currentRowDateStr, clock, dayLabel } from './format.js';
import { ageDaysOf } from './brief.js';
import { callGemini } from '../services/claude.js';
import { goalFor, sessionMinutes } from './tummyTime.js';

// "1h 5m", "45m", "2h"
const hrs = (min) => {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
};

const avg = (rows, key) => {
  const xs = rows.map(r => r[key]).filter(v => typeof v === 'number');
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
};

// Typical ranges. Sources: NHS (feeds, nappies, formula per kg) and the
// US National Sleep Foundation (total sleep per 24 hours).
export function typicalFor(ageDays, weightKg) {
  if (ageDays == null) return {};
  const months = ageDays / 30.4;
  return {
    sleepHours: months < 4 ? [14, 17] : months < 12 ? [12, 15] : [11, 14],
    feeds:      ageDays < 42 ? [8, 12] : null,
    wetAtLeast: ageDays >= 5 && months < 6 ? 6 : null,
    dirtyAtLeast: ageDays >= 5 && ageDays <= 42 ? 2 : null,
    formulaMl:  weightKg && months < 6 ? [Math.round(150 * weightKg), Math.round(200 * weightKg)] : null,
  };
}

function ageText(ageDays) {
  if (ageDays == null) return null;
  if (ageDays < 14) return `${ageDays} days old`;
  if (ageDays < 91) return `${Math.floor(ageDays / 7)} weeks old`;
  return `${Math.floor(ageDays / 30.4)} months old`;
}

export function buildFacts({ baby, rows, day, weightKg, tummyMin = 0, now = new Date() }) {
  const today = rows.find(r => r.row_date === day);
  if (!today || today.source === 'none') return null;
  const week = rows.filter(r => r.row_date < day && r.source !== 'none');
  const ageDays = ageDaysOf(baby, now);
  const typical = typicalFor(ageDays, weightKg);
  const milk = (r) => (r.formula_ml ?? 0) + (r.breast_ml ?? 0);
  const hasMl = today.formula_ml !== undefined;

  // Logs are often incomplete; only judge against ranges when enough was logged.
  const fewFeedsLogged = today.feeds < 5;
  const sleepUnderLogged = typical.sleepHours && today.sleep_min < typical.sleepHours[0] * 60 * 0.6;

  const trends = [];
  const vsWeek = (label, now_, then, unit, min) => {
    if (then == null || Math.abs(now_ - then) < min) return;
    trends.push(`${label} was ${unit(Math.abs(now_ - then))} ${now_ > then ? 'more' : 'less'} than the past week's average`);
  };
  if (week.length >= 3) {
    if (!sleepUnderLogged) vsWeek('Sleep', today.sleep_min, avg(week, 'sleep_min'), m => hrs(Math.round(m)), 60);
    vsWeek('The longest sleep stretch', today.longest_stretch_min, avg(week, 'longest_stretch_min'), m => hrs(Math.round(m)), 45);
    vsWeek('Feeds', today.feeds, avg(week, 'feeds'), n => `${Math.round(n)}`, 2);
    if (hasMl && milk(today) > 0) vsWeek('Milk from bottles', milk(today), avg(week.map(r => ({ m: milk(r) })), 'm'), n => `${Math.round(n)}ml`, 60);
    // Direction over the week, not just today vs average.
    const recent = rows.filter(r => r.source !== 'none').slice(-3), earlier = week.slice(0, -2);
    const a = avg(recent, 'longest_stretch_min'), b = avg(earlier, 'longest_stretch_min');
    if (earlier.length >= 3 && a != null && b != null && Math.abs(a - b) >= 30) {
      trends.push(`Over the week the longest sleep stretch has been getting ${a > b ? 'longer' : 'shorter'} (about ${hrs(Math.round(b))} → ${hrs(Math.round(a))})`);
    }
  }

  const watch = [];
  if (!fewFeedsLogged) {
    if (typical.wetAtLeast && today.wet != null && today.wet < typical.wetAtLeast) {
      watch.push(`Only ${today.wet} wet nappies were logged. Babies this age usually have at least ${typical.wetAtLeast} a day. If that's right and not just missed entries, keep an eye on it, and call your doctor or polyclinic if it stays low or ${baby.name} seems unusually sleepy or unwell.`);
    }
    if (typical.dirtyAtLeast && today.dirty != null && today.dirty < typical.dirtyAtLeast) {
      watch.push(`${today.dirty === 0 ? 'No' : 'Only one'} dirty nappy was logged. In the first six weeks most babies have at least ${typical.dirtyAtLeast} a day. Mention it to your doctor or nurse if it carries on.`);
    }
  }
  if (typical.feeds && today.feeds > 0 && today.feeds < typical.feeds[0] && !fewFeedsLogged) {
    watch.push(`${today.feeds} feeds were logged. Newborns usually feed ${typical.feeds[0]} to ${typical.feeds[1]} times a day, so check none were missed.`);
  }
  const allBottles = hasMl && today.latch_min === 0 && today.breast_ml === 0;
  if (typical.formulaMl && allBottles && today.formula_ml > 0 && today.formula_ml < typical.formulaMl[0] * 0.8 && !fewFeedsLogged) {
    watch.push(`${today.formula_ml}ml of formula was logged. For ${baby.name}'s last weight (${weightKg}kg) the usual guide is about ${typical.formulaMl[0]}–${typical.formulaMl[1]}ml a day. Worth checking at the next weigh-in.`);
  }

  return {
    babyName: baby.name,
    age: ageText(ageDays),
    period: '7pm yesterday to 7pm today',
    today: {
      sleep: sleepUnderLogged ? `${hrs(today.sleep_min)} logged (probably not every nap was logged)` : hrs(today.sleep_min),
      night_sleep: hrs(today.night_sleep_min),
      longest_stretch: hrs(today.longest_stretch_min),
      naps: today.naps,
      feeds: today.feeds,
      nursing: hasMl && today.latch_min ? hrs(today.latch_min) : null,
      formula_ml: hasMl ? today.formula_ml : null,
      breast_milk_ml: hasMl ? today.breast_ml : null,
      wet_nappies: today.wet,
      dirty_nappies: today.dirty,
      // Only when some was logged: a zero may just mean nobody logged it.
      tummy_time: tummyMin > 0 ? `${tummyMin}m (goal for this age: about ${goalFor(baby.birth_date, now.getTime())}m a day)` : null,
    },
    week_average: week.length >= 3 ? {
      days: week.length,
      sleep: hrs(Math.round(avg(week, 'sleep_min'))),
      feeds: Math.round(avg(week, 'feeds') * 10) / 10,
      wet_nappies: avg(week, 'wet') != null ? Math.round(avg(week, 'wet') * 10) / 10 : null,
    } : null,
    typical_for_age: {
      sleep: typical.sleepHours && `${typical.sleepHours[0]}–${typical.sleepHours[1]} hours a day`,
      feeds: typical.feeds && `${typical.feeds[0]}–${typical.feeds[1]} a day`,
    },
    trends,
    watch,
    fewFeedsLogged,
  };
}

const SYSTEM = `You write a short evening update about a baby's day for parents and grandparents, sent on Telegram.
Rules:
- Use only the facts given. Never invent or estimate a number, time or event.
- 70 to 120 words, plain sentences in one or two short paragraphs. No headings, no bullet points, no markdown.
- Warm and calm, like a friend who is good with numbers. Not gushing. At most one emoji.
- Mention the main numbers (sleep, feeds, milk if given, nappies) and compare one or two of them with the typical range for the baby's age and with the past week, when given.
- Mention any trend given. If none, don't make one up.
- Write every number as digits, the way it is given (14h, 2h 30m, 600ml, 9 feeds). Never spell numbers out.
- No medical advice, no diagnosis, no reassurance about health. Don't mention anything to watch out for; that is added separately.
- If a number is marked as probably incomplete, say so lightly.
- If tummy time is given, mention it in one short clause with its goal, encouragingly.
- Compare only sleep and feeds with the typical ranges. Report nappies as plain counts, with no comparison or judgement.
- Never use he, she, him, her, his or hers for the baby. Use the baby's name, or rephrase.`;

export function templateSummary(f) {
  const t = f.today;
  const parts = [`${f.babyName} slept ${t.sleep} (longest stretch ${t.longest_stretch}) and had ${t.feeds} feeds`];
  if (t.formula_ml || t.breast_milk_ml) parts.push(`with ${(t.formula_ml || 0) + (t.breast_milk_ml || 0)}ml from bottles`);
  let text = parts.join(' ') + `. Nappies: ${t.wet_nappies ?? '?'} wet, ${t.dirty_nappies ?? '?'} dirty.`;
  if (t.tummy_time) text += ` Tummy time: ${t.tummy_time}.`;
  if (f.typical_for_age.sleep) text += ` Babies ${f.age} usually sleep ${f.typical_for_age.sleep}.`;
  if (f.week_average) text += ` Over the past ${f.week_average.days} days the average was ${f.week_average.sleep} of sleep and ${f.week_average.feeds} feeds.`;
  if (f.trends.length) text += ` ${f.trends.join('. ')}.`;
  return text;
}

export async function writeSummary(facts) {
  const { watch, fewFeedsLogged, ...forAi } = facts;
  try {
    const text = await callGemini(SYSTEM, JSON.stringify(forAi, null, 2), { temperature: 0.5 });
    if (text && text.length > 80 && text.length < 1500) return text.replace(/[*_`#]/g, '');
  } catch (e) {
    console.error('daily summary AI failed, using template', e.message);
  }
  return templateSummary(facts);
}

export function composeMessage(facts, body, { forParents, rhythm = null }) {
  const lines = [`🌙 ${facts.babyName}'s day (${facts.period})`, '', body];
  if (rhythm) lines.push('', `🧭 Getting to know ${facts.babyName}'s rhythm`, rhythm);
  if (forParents && facts.watch.length) lines.push('', 'Things to keep an eye on:', ...facts.watch.map(w => `• ${w}`));
  lines.push('', 'Typical ranges: NHS and the US National Sleep Foundation. Every baby is different.');
  return lines.join('\n');
}

async function latestWeightKg(supabase, babyId) {
  const { data } = await supabase.from('baby_events').select('detail')
    .eq('baby_id', babyId).eq('kind', 'note').eq('detail->>type', 'weight')
    .order('start_at', { ascending: false }).limit(1);
  return data?.[0]?.detail?.kg || null;
}

export async function sendDailySummaries(bot, supabase, queries, now = new Date()) {
  const caregivers = await queries.allCaregivers();
  const { data: followers } = await supabase.from('baby_followers').select('baby_id, chat_id, is_caregiver');
  const day = addDays(currentRowDateStr(now), -1); // the 7pm–7pm line that just ended

  const babies = new Map();
  for (const c of caregivers) {
    if (!babies.has(c.babies.id)) babies.set(c.babies.id, { baby: c.babies, parents: new Set(), others: new Set() });
    babies.get(c.babies.id).parents.add(String(c.telegram_user_id));
  }
  for (const f of followers || []) {
    const b = babies.get(f.baby_id);
    if (b && !b.parents.has(String(f.chat_id))) b.others.add(String(f.chat_id));
  }

  let sent = 0;
  for (const { baby, parents, others } of babies.values()) {
    try {
      const [rows, weightKg, events, tummyMin] = await Promise.all([
        queries.days(baby.id, addDays(day, -7), day),
        latestWeightKg(supabase, baby.id),
        dayEvents(supabase, baby.id, day),
        tummyMinutes(supabase, baby.id, day),
      ]);
      const facts = buildFacts({ baby, rows: rows || [], day, weightKg, tummyMin, now });
      if (!facts) continue; // nothing logged today
      const body = await writeSummary(facts);
      const rhythm = rhythmNote({ babyName: baby.name, events, day });
      for (const [ids, forParents] of [[parents, true], [others, false]]) {
        const text = composeMessage(facts, body, { forParents, rhythm });
        for (const chatId of ids) {
          await bot.telegram.sendMessage(chatId, text).then(() => { sent += 1; },
            e => console.error('daily summary failed for', chatId, e.description || e.message));
        }
      }
    } catch (e) {
      console.error('daily summary failed for baby', baby.id, e.message);
    }
  }
  return sent;
}

// ── Getting to know the baby's rhythm ────────────────────────────────────────
//
// One short, data-backed observation a day, so whoever looks after the baby
// next (grandparents included) learns this baby's patterns, not an average
// baby's. A different topic each day; topics without enough data are skipped.
// Worked out here, not by the AI, and written without he/she.

const MIN = 60 * 1000;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

// The notebook day `day` runs 7pm the day before to 7pm on `day` (SGT).
export function dayBounds(day) {
  const end = new Date(`${day}T19:00:00+08:00`).getTime();
  return { start: end - 24 * 60 * MIN, end };
}

async function tummyMinutes(supabase, babyId, day) {
  const { start, end } = dayBounds(day);
  const { data } = await supabase.from('baby_events').select('start_at, end_at')
    .eq('baby_id', babyId).eq('source', 'tap').eq('kind', 'tummy').not('end_at', 'is', null)
    .gte('start_at', new Date(start).toISOString()).lt('start_at', new Date(end).toISOString());
  return Math.round((data || []).reduce((s, e) => s + sessionMinutes(e), 0));
}

async function dayEvents(supabase, babyId, day) {
  const { start, end } = dayBounds(day);
  const { data } = await supabase.from('baby_events').select('kind, start_at, end_at, detail')
    .eq('baby_id', babyId).eq('source', 'tap').in('kind', ['sleep', 'feed', 'diaper'])
    .gte('start_at', new Date(start - 3 * 60 * MIN).toISOString()).lt('start_at', new Date(end).toISOString());
  return (data || []).map(e => ({ ...e, t: new Date(e.start_at).getTime(), te: e.end_at ? new Date(e.end_at).getTime() : null }))
    .sort((a, b) => a.t - b.t);
}

// Feeds within 45 minutes of each other (a top-up, a second side) count as one.
function feedSessions(events) {
  const out = [];
  for (const f of events.filter(e => e.kind === 'feed')) {
    const busy = f.detail?.type === 'latch' ? (f.detail.duration_min || 20) : 15;
    const last = out[out.length - 1];
    if (last && f.t - last.t < 45 * MIN) last.end = Math.max(last.end, f.t + busy * MIN);
    else out.push({ t: f.t, end: f.t + busy * MIN });
  }
  return out;
}

const TOPICS = [
  function wakeWindow(name, ev, start) {
    const sleeps = ev.filter(e => e.kind === 'sleep' && e.te);
    const gaps = [];
    for (let i = 1; i < sleeps.length; i++) {
      const g = (sleeps[i].t - sleeps[i - 1].te) / MIN;
      if (sleeps[i].t >= start && g >= 20 && g <= 240) gaps.push(g);
    }
    if (gaps.length < 2) return null;
    return `Between sleeps today, ${name} stayed awake for about ${hrs(median(gaps))} at a time ` +
      `(${hrs(Math.min(...gaps))} to ${hrs(Math.max(...gaps))}). That stretch is called the wake window. ` +
      'Near the end of it, look for tired signs like yawning, rubbing eyes, staring into space or fussing. ' +
      'Settling down at that point is usually easier than waiting until overtired.';
  },
  function feedGap(name, ev, start) {
    const s = feedSessions(ev);
    const gaps = [];
    for (let i = 1; i < s.length; i++) {
      const g = (s[i].t - s[i - 1].t) / MIN;
      if (s[i].t >= start && g >= 60 && g <= 360) gaps.push(g);
    }
    if (gaps.length < 3) return null;
    return `Feeds today came about every ${hrs(median(gaps))} (${hrs(Math.min(...gaps))} to ${hrs(Math.max(...gaps))}), ` +
      'counted from the start of one feed to the start of the next. Hunger shows before crying does: ' +
      'turning the head to search, sucking on hands and smacking lips are early signs. Crying is a late one.';
  },
  function feedToSleep(name, ev, start) {
    const s = feedSessions(ev);
    const waits = [];
    for (const sl of ev.filter(e => e.kind === 'sleep' && e.t >= start)) {
      const f = s.filter(x => x.t <= sl.t && sl.t - x.t <= 120 * MIN).pop();
      const w = f && (sl.t - f.end) / MIN;
      if (f && w >= 0 && w <= 60) waits.push(w);
    }
    if (waits.length < 2) return null;
    return `After a feed today, ${name} usually fell asleep within about ${hrs(Math.max(5, median(waits)))}. ` +
      'A feed, a burp, then a calm and dim room is often the gentlest way into sleep.';
  },
  function nappyFirst(name, ev, start) {
    const s = feedSessions(ev).filter(x => x.t >= start);
    const nappies = ev.filter(e => e.kind === 'diaper');
    const first = s.filter(x => nappies.some(n => n.t <= x.t && x.t - n.t <= 30 * MIN)).length;
    if (s.length < 4 || first < 2) return null;
    return `${first} of today's ${s.length} feeds started with a nappy change. ` +
      `Changing ${name} before a feed helps with waking up a little, which often means a fuller feed.`;
  },
  function longStretch(name, ev, start) {
    const best = ev.filter(e => e.kind === 'sleep' && e.te && e.t >= start)
      .map(e => ({ e, m: (e.te - e.t) / MIN })).sort((a, b) => b.m - a.m)[0];
    if (!best || best.m < 90) return null;
    return `${name}'s longest sleep today started at ${clock(best.e.start_at)} and lasted ${hrs(best.m)}. ` +
      'Knowing when the long stretch tends to come makes it easier to plan a night of looking after the baby.';
  },
];

export function rhythmNote({ babyName, events, day }) {
  const { start } = dayBounds(day);
  const offset = Math.floor(start / (24 * 60 * MIN)) % TOPICS.length;
  for (let i = 0; i < TOPICS.length; i++) {
    const note = TOPICS[(offset + i) % TOPICS.length](babyName, events || [], start);
    if (note) return note;
  }
  return null;
}

// ── Sunday story ─────────────────────────────────────────────────────────────

const WEEKLY_SYSTEM = `You write a short Sunday update about a baby's past week for parents and grandparents, sent on Telegram.
Rules:
- Use only the facts given. Never invent or estimate a number, time or event.
- 90 to 150 words in two short paragraphs. No headings, bullet points or markdown.
- Warm, calm and a little celebratory, like a proud friend who is good with numbers. At most one emoji.
- First paragraph: what a typical day looked like this week. Second: what changed compared with the week before, using only the changes given, and the best night if given. If there are no changes, say the week was steady.
- Write every number as digits, as given (14h 20m, 8 feeds, 640ml). Never spell numbers out.
- No medical advice, no health judgements, no comparison with other babies.
- Never use he, she, him, her, his or hers for the baby. Use the baby's name, or rephrase.`;

export function weeklyFacts({ baby, rows, lastDay, now = new Date() }) {
  const logged = (r) => r.source !== 'none';
  const thisWeek = rows.filter(r => r.row_date > addDays(lastDay, -7) && r.row_date <= lastDay && logged(r));
  const lastWeek = rows.filter(r => r.row_date <= addDays(lastDay, -7) && logged(r));
  if (thisWeek.length < 4) return null;
  const milk = (r) => (r.formula_ml ?? 0) + (r.breast_ml ?? 0);
  const perDay = (rs) => ({
    sleep: avg(rs, 'sleep_min'), night: avg(rs, 'night_sleep_min'), longest: avg(rs, 'longest_stretch_min'),
    feeds: avg(rs, 'feeds'), milk: avg(rs.map(r => ({ m: milk(r) })), 'm'), wet: avg(rs, 'wet'), dirty: avg(rs, 'dirty'),
  });
  const a = perDay(thisWeek), b = lastWeek.length >= 4 ? perDay(lastWeek) : null;
  const best = [...thisWeek].sort((x, y) => (y.longest_stretch_min || 0) - (x.longest_stretch_min || 0))[0];

  const changes = [];
  const cmp = (label, x, y, fmt, min) => {
    if (x == null || y == null || Math.abs(x - y) < min) return;
    changes.push(`${label}: ${fmt(y)} a day the week before, ${fmt(x)} this week`);
  };
  if (b) {
    cmp('Sleep', a.sleep, b.sleep, m => hrs(Math.round(m)), 45);
    cmp('Night sleep', a.night, b.night, m => hrs(Math.round(m)), 30);
    cmp('Longest stretch (average)', a.longest, b.longest, m => hrs(Math.round(m)), 20);
    cmp('Feeds', a.feeds, b.feeds, n => `${Math.round(n * 10) / 10}`, 1);
    if (a.milk && b.milk) cmp('Milk from bottles', a.milk, b.milk, n => `${Math.round(n)}ml`, 50);
  }
  return {
    babyName: baby.name,
    age: ageText(ageDaysOf(baby, now)),
    days_logged: thisWeek.length,
    typical_day_this_week: {
      sleep: hrs(Math.round(a.sleep)),
      night_sleep: a.night != null ? hrs(Math.round(a.night)) : null,
      longest_stretch: hrs(Math.round(a.longest)),
      feeds: Math.round(a.feeds * 10) / 10,
      milk_from_bottles_ml: a.milk ? Math.round(a.milk) : null,
      wet_nappies: a.wet != null ? Math.round(a.wet * 10) / 10 : null,
      dirty_nappies: a.dirty != null ? Math.round(a.dirty * 10) / 10 : null,
    },
    best_night: best?.longest_stretch_min ? `${hrs(best.longest_stretch_min)} in one go, on the night ending ${dayLabel(best.row_date)}` : null,
    changes_from_week_before: b ? changes : null,
    range: `${dayLabel(thisWeek[0].row_date)} to ${dayLabel(lastDay)}`,
  };
}

export function templateWeekly(f) {
  const t = f.typical_day_this_week;
  let text = `A typical day for ${f.babyName} this week: ${t.sleep} of sleep, a longest stretch of about ${t.longest_stretch}, and ${t.feeds} feeds` +
    (t.milk_from_bottles_ml ? ` with ${t.milk_from_bottles_ml}ml from bottles` : '') + '.';
  if (f.best_night) text += ` Best night: ${f.best_night}.`;
  if (f.changes_from_week_before?.length) text += `\n\nCompared with the week before: ${f.changes_from_week_before.join('; ')}.`;
  else if (f.changes_from_week_before) text += '\n\nA steady week, much like the one before.';
  return text;
}

export async function sendWeeklyStories(bot, supabase, queries, now = new Date()) {
  const caregivers = await queries.allCaregivers();
  const { data: followers } = await supabase.from('baby_followers').select('baby_id, chat_id');
  const lastDay = addDays(currentRowDateStr(now), -1);
  const babies = new Map();
  for (const c of caregivers) {
    if (!babies.has(c.babies.id)) babies.set(c.babies.id, { baby: c.babies, chats: new Set() });
    babies.get(c.babies.id).chats.add(String(c.telegram_user_id));
  }
  for (const f of followers || []) babies.get(f.baby_id)?.chats.add(String(f.chat_id));

  let sent = 0;
  for (const { baby, chats } of babies.values()) {
    try {
      const rows = await queries.days(baby.id, addDays(lastDay, -13), lastDay);
      const facts = weeklyFacts({ baby, rows: rows || [], lastDay, now });
      if (!facts) continue;
      let body = null;
      try {
        const out = await callGemini(WEEKLY_SYSTEM, JSON.stringify(facts, null, 2), { temperature: 0.5 });
        if (out && out.length > 100 && out.length < 1800) body = out.replace(/[*_`#]/g, '');
      } catch (e) { console.error('weekly story AI failed, using template', e.message); }
      const text = `📖 ${baby.name}'s week (${facts.range})\n\n${body || templateWeekly(facts)}`;
      for (const id of chats) {
        await bot.telegram.sendMessage(id, text).then(() => { sent += 1; },
          e => console.error('weekly story failed for', id, e.description || e.message));
      }
    } catch (e) {
      console.error('weekly story failed for baby', baby.id, e.message);
    }
  }
  return sent;
}
