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

const ownerId = () => (process.env.ADMIN_USER_ID ? Number(process.env.ADMIN_USER_ID) : null);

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
    if (!ownerId()) return ctx.reply(`Set ADMIN_USER_ID on the server to your Telegram ID (${ctx.from.id}) to use /health.`);
    if (ctx.from.id !== ownerId()) return ctx.reply('Not authorised.');

    const lines = [`🩺 Sakina health`, '', `Bot: up ${ago(startedAt).replace(' ago', '')}`];

    const t0 = Date.now();
    const { error: dbErr } = await supabase.from('users').select('id').limit(1);
    lines.push(dbErr ? `Database: ❌ ${dbErr.message}` : `Database: ✅ ${Date.now() - t0}ms`);

    const web = process.env.DASHBOARD_URL || 'https://sakina-dashboard.vercel.app';
    const t1 = Date.now();
    const webStatus = await fetch(`${web}/login`, { signal: AbortSignal.timeout(8000) })
      .then(r => (r.ok ? `✅ ${Date.now() - t1}ms` : `❌ HTTP ${r.status}`), e => `❌ ${e.message}`);
    lines.push(`Web app: ${webStatus}`);
    lines.push(`AI (Gemini): ${process.env.GEMINI_API_KEY ? 'key set' : '❌ GEMINI_API_KEY missing'}`);

    const { data: last } = await supabase.from('baby_events').select('created_at, source')
      .order('created_at', { ascending: false }).limit(1);
    if (last?.[0]) lines.push(`Last entry saved: ${ago(new Date(last[0].created_at).getTime())}`);

    const { count, error: famErr } = await supabase.from('baby_followers').select('*', { count: 'exact', head: true });
    lines.push(famErr ? 'Family followers: ❌ tables missing (run supabase_family.sql)' : `Family followers: ${count}`);
    const { data: groups, error: grpErr } = await supabase.from('baby_followers').select('live_msg_id').lt('chat_id', 0);
    if (grpErr) lines.push('Group live cards: ❌ run supabase_groups.sql');
    else if (groups?.length) lines.push(`Group chats: ${groups.length} (${groups.filter(g => g.live_msg_id).length} with a live card)`);

    const { data: runs } = await supabase.from('job_runs').select('job, ran_at')
      .in('job', [...DAILY.map(([j]) => j), 'notify']).order('ran_at', { ascending: false }).limit(200);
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

    return ctx.reply(lines.join('\n'));
  });
}
