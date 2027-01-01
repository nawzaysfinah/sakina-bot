// Owner tools: /health shows whether everything is working, and scheduled
// jobs that fail send the owner a message (at most one per job per hour).
// The owner is the Telegram user in ADMIN_USER_ID.

const startedAt = Date.now();
const recentErrors = [];

// Keep the last 15 errors in memory so /health can show them.
export function recordErrors() {
  const original = console.error;
  console.error = (...args) => {
    const text = args.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    recentErrors.push({ at: Date.now(), text: text.slice(0, 200) });
    if (recentErrors.length > 15) recentErrors.shift();
    original(...args);
  };
}

export const ownerId = () => (process.env.ADMIN_USER_ID ? Number(String(process.env.ADMIN_USER_ID).trim()) : null);

// Each check gets a few seconds; a slow one shows as a timeout instead of
// holding up the whole report.
const within = (ms, work, onTimeout) => Promise.race([
  Promise.resolve().then(work),
  new Promise(res => setTimeout(() => res(onTimeout), ms)),
]);
const TIMEOUT = { error: { message: 'no answer within 6s' } };

const lastAlert = new Map();
export async function alertOwner(bot, job, err) {
  console.error(`${job} failed:`, err);
  const id = ownerId();
  if (!id || Date.now() - (lastAlert.get(job) || 0) < 3600e3) return;
  lastAlert.set(job, Date.now());
  await bot.telegram.sendMessage(id, `⚠️ ${job} failed: ${(err?.message || String(err)).slice(0, 300)}\n\nSend /health for details.`).catch(() => {});
}

const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 60) return `${m}m ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};

// Daily jobs and the hour (SGT) they should have run by.
const DAILY = [
  ['overnight_report', 'Overnight report (7am)'],
  ['daily_summary', 'Daily summary (8pm)'],
  ['evening_reconcile', 'Evening review (8:30pm)'],
  ['family_morning', 'Family morning note (7am)'],
  ['weekly_story', 'Weekly story (Sun 10am)'],
];

export function registerHealth(bot, { supabase }) {
  bot.command('health', async (ctx) => {
    if (!ownerId()) {
      return ctx.reply(
        '/health is for whoever runs Sakina, and the owner isn\'t set yet.\n\n' +
        `Your Telegram ID is ${ctx.from.id}. In Render, open the bot's service, go to Environment, ` +
        `add ADMIN_USER_ID with the value ${ctx.from.id}, and save. The bot restarts on its own; then send /health again.`);
    }
    if (ctx.from.id !== ownerId()) return ctx.reply('Not authorised.');
    const progress = await ctx.reply('🩺 Checking…');
    try {
      const text = await healthReport(supabase);
      return ctx.telegram.editMessageText(ctx.chat.id, progress.message_id, undefined, text)
        .catch(() => ctx.reply(text));
    } catch (e) {
      return ctx.reply(`🩺 The health check itself failed: ${e.message}`);
    }
  });
}

async function healthReport(supabase) {
  const lines = [`🩺 Sakina health`, '', `Bot: up ${ago(startedAt).replace(' ago', '')}`];
  const timed = async (work) => { const t = Date.now(); const r = await within(6000, work, TIMEOUT); return { ...r, ms: Date.now() - t }; };
  const web = process.env.DASHBOARD_URL || 'https://sakina-dashboard.vercel.app';

  // All checks at once, so the slowest one sets the wait, not the sum.
  const [db, webStatus, last, fam, grp, jobs, tummySetup, tummyRun, napSetup, napRun] = await Promise.all([
    timed(() => supabase.from('users').select('id').limit(1)),
    (async () => {
      const t = Date.now();
      return fetch(`${web}/login`, { signal: AbortSignal.timeout(8000) })
        .then(r => (r.ok ? `✅ ${Date.now() - t}ms` : `❌ HTTP ${r.status}`), e => `❌ ${e.message}`);
    })(),
    timed(() => supabase.from('baby_events').select('created_at, source').order('created_at', { ascending: false }).limit(1)),
    timed(() => supabase.from('baby_followers').select('*', { count: 'exact', head: true })),
    timed(() => supabase.from('baby_followers').select('live_msg_id').lt('chat_id', 0)),
    timed(() => supabase.from('job_runs').select('job, ran_at')
      .in('job', [...DAILY.map(([j]) => j), 'notify']).order('ran_at', { ascending: false }).limit(200)),
    timed(() => supabase.from('users').select('tummy_reminders').limit(1)),
    timed(() => supabase.from('job_runs').select('ran_at').eq('job', 'tummy_nudge').order('ran_at', { ascending: false }).limit(1)),
    timed(() => supabase.from('users').select('nap_reminders').limit(1)),
    timed(() => supabase.from('job_runs').select('ran_at').eq('job', 'nap_heads_up').order('ran_at', { ascending: false }).limit(1)),
  ]);

  lines.push(db.error ? `Database: ❌ ${db.error.message}` : `Database: ✅ ${db.ms}ms`);
  lines.push(`Web app: ${webStatus}`);
  lines.push(`AI (Gemini): ${process.env.GEMINI_API_KEY ? 'key set' : '❌ GEMINI_API_KEY missing'}`);
  if (last.data?.[0]) lines.push(`Last entry saved: ${ago(new Date(last.data[0].created_at).getTime())}`);
  const timedOut = (r) => r.error === TIMEOUT.error;
  lines.push(fam.error ? `Family followers: ❌ ${timedOut(fam) ? fam.error.message : 'tables missing (run supabase_family.sql)'}` : `Family followers: ${fam.count}`);
  if (tummySetup.error) lines.push(`Tummy time: ❌ ${timedOut(tummySetup) ? tummySetup.error.message : 'run supabase_tummy.sql'}`);
  else lines.push(`Tummy time: last reminder ${tummyRun.data?.[0] ? ago(new Date(tummyRun.data[0].ran_at).getTime()) : 'none yet'}`);
  if (napSetup.error) lines.push(`Nap heads-up: ❌ ${timedOut(napSetup) ? napSetup.error.message : 'run supabase_wake.sql'}`);
  else lines.push(`Nap heads-up: last sent ${napRun.data?.[0] ? ago(new Date(napRun.data[0].ran_at).getTime()) : 'none yet'}`);
  if (grp.error) lines.push(`Group live cards: ❌ ${timedOut(grp) ? grp.error.message : 'run supabase_groups.sql'}`);
  else if (grp.data?.length) lines.push(`Group chats: ${grp.data.length} (${grp.data.filter(g => g.live_msg_id).length} with a live card)`);

  const runs = jobs.data;
  const lastRun = {};
  for (const r of runs || []) lastRun[r.job] ??= new Date(r.ran_at).getTime();
  lines.push('', 'Scheduled jobs (last run):');
  for (const [job, label] of DAILY) {
    const t = lastRun[job];
    lines.push(`${t && Date.now() - t < 26 * 3600e3 ? '✅' : '⚠️'} ${label}: ${t ? ago(t) : 'never'}`);
  }
  lines.push(`• Last family update sent: ${lastRun.notify ? ago(lastRun.notify) : 'none yet'}`);

  lines.push('', recentErrors.length ? `Recent errors (newest last):` : 'No errors since the bot started.');
  for (const e of recentErrors.slice(-6)) lines.push(`• ${ago(e.at)}: ${e.text}`);

  return lines.join('\n');
}
