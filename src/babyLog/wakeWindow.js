// Wake windows: how long the baby stays awake between one sleep and the next.
//
// The usual window is learned from this baby's own logged sleeps over the last
// week (the median, so a missed nap or a short stir doesn't pull it). Daytime
// and night are learned apart: night wakes are mostly a feed and straight back
// down. An age guide fills in until there's enough data, and is shown beside
// the learned number for context. Guides are a starting point, not a rule;
// tired signs matter more than the clock.
//
// Copy of sakina-dashboard/lib/wakeWindow.js. Change both.

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

export const DAY_FROM = 7;       // SGT hours: waking in [7am, 7pm) is a daytime window
export const DAY_UNTIL = 19;
export const SHORTEST = 20;      // minutes; shorter than this was a stir, not a wake window
export const LONGEST = 300;      // minutes; longer than this a sleep probably wasn't logged
export const LEARN_DAYS = 7;
export const MIN_SAMPLES = 5;
export const HEADS_UP_MIN = 15;  // "tired signs soon" starts this long before the usual window ends

// [under this many weeks, low, high] in minutes. Sources: Cleveland Clinic,
// Sleep Foundation, The Bump (ranges differ between sources; these sit in the middle).
const GUIDE = [
  [4, 30, 60],
  [8, 45, 90],
  [12, 60, 90],
  [16, 75, 120],
  [22, 90, 150],
  [30, 120, 180],
  [52, 150, 240],
];

const t = (iso) => new Date(iso).getTime();
const sgtHour = (ms) => new Date(ms + 8 * 60 * MIN).getUTCHours();
export const isDaytime = (ms) => { const h = sgtHour(ms); return h >= DAY_FROM && h < DAY_UNTIL; };
const round5 = (n) => Math.max(5, Math.round(n / 5) * 5);

export function guideFor(birthDate, now = Date.now()) {
  if (!birthDate) return null;
  const weeks = (now - t(birthDate)) / (7 * DAY);
  if (weeks < 0) return null;
  const row = GUIDE.find(([w]) => weeks < w);
  return row ? { low: row[1], high: row[2] } : null;
}

// Each gap between a finished sleep and the next sleep's start.
export function wakeGaps(events) {
  const sleeps = events.filter(e => e.kind === 'sleep').sort((a, b) => t(a.start_at) - t(b.start_at));
  const out = [];
  for (let i = 1; i < sleeps.length; i++) {
    const prev = sleeps[i - 1];
    if (!prev.end_at) continue;
    const from = t(prev.end_at), to = t(sleeps[i].start_at);
    const minutes = (to - from) / MIN;
    if (minutes < SHORTEST || minutes > LONGEST) continue;
    out.push({ from, to, minutes, day: isDaytime(from) });
  }
  return out;
}

const quantile = (sorted, p) => sorted[Math.floor((sorted.length - 1) * p)];

// Summary of a list of window lengths: median and the middle half.
export function spread(minutes) {
  if (!minutes.length) return null;
  const s = [...minutes].sort((a, b) => a - b);
  return { minutes: Math.round(quantile(s, 0.5)), low: Math.round(quantile(s, 0.25)), high: Math.round(quantile(s, 0.75)), samples: s.length };
}

// The usual window for waking at this time of day, or null if there's
// nothing to go on (at night there is no age guide to fall back to).
export function usualWindow(events, { now = Date.now(), birthDate = null, daytime = true } = {}) {
  const since = now - LEARN_DAYS * DAY;
  const xs = wakeGaps(events).filter(g => g.to >= since && g.to <= now && g.day === daytime).map(g => g.minutes);
  const guide = guideFor(birthDate, now);
  if (xs.length >= MIN_SAMPLES) {
    const s = spread(xs);
    return { minutes: round5(s.minutes), low: round5(s.low), high: round5(s.high), samples: s.samples, learned: true, guide };
  }
  if (daytime && guide) {
    return { minutes: round5((guide.low + guide.high) / 2), low: guide.low, high: guide.high, samples: xs.length, learned: false, guide };
  }
  return null;
}

// Right now: awake since when, and when the next sleep is likely.
// null while asleep, with no sleeps logged, or when the last wake-up is so
// long ago that a sleep was probably not logged.
export function wakeNow(events, { now = Date.now(), birthDate = null } = {}) {
  const sleeps = events.filter(e => e.kind === 'sleep' && t(e.start_at) <= now)
    .sort((a, b) => t(b.start_at) - t(a.start_at));
  const last = sleeps[0];
  if (!last?.end_at) return null;
  const since = t(last.end_at);
  const awake = Math.round((now - since) / MIN);
  if (awake < 0 || awake > LONGEST) return null;
  const usual = usualWindow(events, { now, birthDate, daytime: isDaytime(since) });
  if (!usual) return { since, awake, usual: null, sleepAt: null, status: null };
  return { since, awake, usual, sleepAt: since + usual.minutes * MIN, status: statusFor(awake, usual) };
}

// ok: plenty of time; soon: tired signs likely; due: at the usual length; over: past the usual range.
export function statusFor(awake, usual) {
  if (!usual) return null;
  return awake < usual.minutes - HEADS_UP_MIN ? 'ok'
    : awake < usual.minutes ? 'soon'
    : awake <= usual.high + HEADS_UP_MIN ? 'due' : 'over';
}

// The Telegram heads-up: only in the day, only for a window learned from this
// baby's own sleeps, and only in the last few minutes before it usually ends.
export function headsUpDue(events, { now = Date.now(), birthDate = null } = {}) {
  if (!isDaytime(now)) return null;
  const w = wakeNow(events, { now, birthDate });
  if (!w?.usual?.learned || !isDaytime(w.since) || w.status !== 'soon') return null;
  return w;
}

// "1h 50m", "45m", "2h"
export function dur(minutes) {
  const m = Math.round(minutes);
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
}

export const rangeText = (w) => `${dur(w.low)}–${dur(w.high)}`;
