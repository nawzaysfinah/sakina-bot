// Guesses unlogged sleeps from the feeds and nappies around them.
//
// How a day usually goes: baby wakes, gets changed, then fed, then drifts off.
// So a nappy change or feed is a sign baby had just woken, and the end of a
// feed is when the next sleep is likely to start. Entries close together are
// one awake spell; a sleep can only be guessed in the quiet between spells.
//
// The settle time (feed end to asleep) and lead time (waking to the next
// change or feed) are learned from sleeps the family has logged themselves.
//
// The same file lives in sakina-dashboard/lib/sleepGuess.js. Change both.

const MIN = 60 * 1000;

const BOTTLE_MIN      = 15;  // a bottle feed, start to finish
const LATCH_MIN       = 20;  // a latch when no duration was entered
const NAPPY_MIN       = 5;
const SAME_SPELL_MIN  = 20;  // entries closer than this are one awake spell
const CHANGE_THEN_FEED_MIN = 45; // a change, then a feed: awake in between
const SHORTEST_SLEEP  = 20;
const LONGEST_GAP_H   = 8;   // longer gaps probably mean missing entries

const DEFAULT_SETTLE = 15;   // minutes from end of a feed to asleep
const DEFAULT_LEAD   = { diaper: 5, feed: 10 }; // minutes awake before the next entry
const MIN_SAMPLES    = 4;

const t = (iso) => new Date(iso).getTime();

function busyUntil(e) {
  if (e.kind === 'diaper') return t(e.start_at) + NAPPY_MIN * MIN;
  const latch = e.detail?.type === 'latch';
  const mins = latch ? Number(e.detail?.duration_min) || LATCH_MIN : BOTTLE_MIN;
  return t(e.start_at) + mins * MIN;
}

// Group feeds and nappies into awake spells. Pumping and notes are about
// the parent, not the baby, so they never count.
export function awakeSpells(events) {
  const active = events
    .filter(e => (e.kind === 'feed' || e.kind === 'diaper') && e.source !== 'paper')
    .sort((a, b) => t(a.start_at) - t(b.start_at));
  const spells = [];
  for (const e of active) {
    const s = spells[spells.length - 1];
    const gap = s ? (t(e.start_at) - s.end) / MIN : Infinity;
    const changeThenFeed = s && s.last.kind === 'diaper' && e.kind === 'feed' && gap <= CHANGE_THEN_FEED_MIN;
    if (s && (gap <= SAME_SPELL_MIN || changeThenFeed)) {
      s.last = e;
      s.end = Math.max(s.end, busyUntil(e));
    } else {
      spells.push({ first: e, last: e, start: t(e.start_at), end: busyUntil(e) });
    }
  }
  return spells;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// Learn this baby's settle and lead times from sleeps the family logged.
export function learnTimings(events, spells = awakeSpells(events)) {
  const settle = [], lead = [];
  for (const s of events) {
    if (s.kind !== 'sleep' || s.source === 'paper' || !s.end_at) continue;
    const start = t(s.start_at), end = t(s.end_at);
    // A sleep closed automatically by a feed or nappy says nothing about waking.
    const autoClosed = spells.some(p => Math.abs(p.start - end) < MIN);
    const before = spells.filter(p => p.end <= start && start - p.end <= 3 * 60 * MIN).pop();
    const after  = spells.find(p => p.start >= end && p.start - end <= 3 * 60 * MIN);
    if (before) settle.push((start - before.end) / MIN);
    if (after && !autoClosed) lead.push((after.start - end) / MIN);
  }
  const clamp = (n, hi) => Math.max(0, Math.min(hi, Math.round(n)));
  return {
    settle: settle.length >= MIN_SAMPLES ? clamp(median(settle), 60) : DEFAULT_SETTLE,
    lead: lead.length >= MIN_SAMPLES ? { diaper: clamp(median(lead), 45), feed: clamp(median(lead), 45) } : DEFAULT_LEAD,
    learned: settle.length >= MIN_SAMPLES || lead.length >= MIN_SAMPLES,
  };
}

const roundTo5 = (ms, up) => {
  const step = 5 * MIN;
  return (up ? Math.ceil(ms / step) : Math.floor(ms / step)) * step;
};

// Returns likely unlogged sleeps, oldest first:
// { key, start, end, minutes, after: <entry>, before: <entry> }
// `key` stays the same as long as the entries either side don't change,
// so a dismissed guess stays dismissed.
export function guessSleeps(events, { now = Date.now(), since = 0, dismissed = new Set() } = {}) {
  const spells  = awakeSpells(events);
  const timing  = learnTimings(events, spells);
  const sleeps  = events.filter(e => e.kind === 'sleep');
  const guesses = [];

  for (let i = 1; i < spells.length; i++) {
    const a = spells[i - 1], b = spells[i];
    if (b.start < since || b.start > now) continue;
    if (b.start - a.end > LONGEST_GAP_H * 60 * MIN) continue;

    const start = roundTo5(a.end + timing.settle * MIN, true);
    const end   = roundTo5(b.start - timing.lead[b.first.kind] * MIN, false);
    if (end - start < SHORTEST_SLEEP * MIN) continue;

    const covered = sleeps.some(s => t(s.start_at) < b.start && (s.end_at ? t(s.end_at) : now) > a.end);
    if (covered) continue;

    const key = `${a.last.id}-${b.first.id}`;
    if (dismissed.has(key)) continue;
    guesses.push({ key, start, end, minutes: Math.round((end - start) / MIN), after: a.last, before: b.first });
  }
  return guesses;
}

// "after the 2:10pm feed, before the 4:05pm nappy change"
export function guessReason(g, clock) {
  const what = (e) => e.kind === 'diaper' ? 'nappy change'
    : e.detail?.type === 'latch' ? 'nursing' : 'feed';
  return `after the ${clock(g.after.start_at)} ${what(g.after)}, before the ${clock(g.before.start_at)} ${what(g.before)}`;
}
