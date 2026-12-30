// Tummy time: daily goal by age, today's total, and when a nudge would help.
//
// Shared by sakina-bot (src/babyLog/tummyTime.js) and sakina-dashboard
// (lib/tummyTime.js). Keep the two copies identical.
//
// A session is a baby_events row with kind 'tummy': start_at, and end_at once
// it's done (null while the timer runs).
//
// Goals follow the usual build-up: a few minutes, a few times a day, for
// newborns; 15 to 30 minutes a day by 2 months (NIH Safe to Sleep); about an
// hour a day by 3 to 4 months (Pathways.org, University of Utah Health).

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const SGT = 8 * 60 * MIN;

export const MAX_SESSION_MIN = 60; // a forgotten timer never counts for more than this
export const STALE_TIMER_MIN = 30; // after this, ask whether the timer is still going

export const NUDGE = {
  fromHour: 9,      // SGT, first nudge of the day
  untilHour: 19,    // none from 7pm
  gapMin: 150,      // since the last session or the last nudge
  afterFeedMin: 20, // a full tummy on the floor tends to come back up
  recentLogMin: 360, // nothing logged for 6 hours: the family is out, stay quiet
  perDay: 3,
};

const t = (ts) => new Date(ts).getTime();

export function ageWeeks(birthDate, now = Date.now()) {
  if (!birthDate) return null;
  const born = t(`${String(birthDate).slice(0, 10)}T00:00:00+08:00`);
  const weeks = Math.floor((now - born) / (7 * DAY));
  return weeks >= 0 ? weeks : null;
}

// Minutes a day to build up to.
export function goalFor(birthDate, now = Date.now()) {
  const w = ageWeeks(birthDate, now);
  if (w === null) return 30;
  if (w < 4) return 10;
  if (w < 8) return 20;
  if (w < 12) return 30;
  if (w < 16) return 45;
  return 60;
}

export function sessionMinutes(e, now = Date.now()) {
  const end = e.end_at ? t(e.end_at) : now;
  return Math.min(MAX_SESSION_MIN, Math.max(0, (end - t(e.start_at)) / MIN));
}

// Midnight SGT: tummy time is a daytime thing, so "today" is the calendar day.
export function sgtDayStart(now = Date.now()) {
  return t(`${new Date(now + SGT).toISOString().slice(0, 10)}T00:00:00+08:00`);
}

const sgtHour = (now) => {
  const d = new Date(now + SGT);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
};

// `events` can hold any kinds; only 'tummy' rows are used.
export function tummyToday(events, { now = Date.now(), birthDate = null } = {}) {
  const start = sgtDayStart(now);
  const tummy = events.filter(e => e.kind === 'tummy' && t(e.start_at) <= now);
  const today = tummy.filter(e => t(e.start_at) >= start);
  const done = tummy.filter(e => e.end_at).sort((a, b) => t(b.end_at) - t(a.end_at));
  return {
    minutes: Math.round(today.reduce((s, e) => s + sessionMinutes(e, now), 0)),
    sessions: today.length,
    goal: goalFor(birthDate, now),
    running: tummy.find(e => !e.end_at) || null,
    last: done[0] || null,
  };
}

// Whether now is a good moment to suggest tummy time. Returns today's numbers
// when it is, or null. `events` should cover at least the last day: sleep, feed,
// nappy and tummy rows.
export function nudgeDue({ events, birthDate = null, now = Date.now(), lastNudgeAt = null, nudgesToday = 0 }) {
  const h = sgtHour(now);
  if (h < NUDGE.fromHour || h >= NUDGE.untilHour) return null;
  if (nudgesToday >= NUDGE.perDay) return null;
  if (lastNudgeAt && now - lastNudgeAt < NUDGE.gapMin * MIN) return null;

  const today = tummyToday(events, { now, birthDate });
  if (today.running || today.minutes >= today.goal) return null;
  if (today.last && now - t(today.last.end_at) < NUDGE.gapMin * MIN) return null;

  const past = events.filter(e => t(e.start_at) <= now);
  if (past.some(e => e.kind === 'sleep' && !e.end_at)) return null; // asleep
  const lastFeed = Math.max(0, ...past.filter(e => e.kind === 'feed').map(e => t(e.start_at)));
  if (now - lastFeed < NUDGE.afterFeedMin * MIN) return null;
  const lastLog = Math.max(0, ...past.map(e => Math.max(t(e.start_at), e.end_at ? t(e.end_at) : 0)));
  if (now - lastLog > NUDGE.recentLogMin * MIN) return null;

  return today;
}

// "12 of 30 min"
export const progressText = ({ minutes, goal }) => `${minutes} of ${goal} min`;
