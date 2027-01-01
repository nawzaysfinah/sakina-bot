/**
 * Sakina Telegram Bot — main entry point.
 *
 * Architecture:
 *   - Webhook-based (better for production/Railway than polling)
 *   - Falls back to polling when WEBHOOK_URL is not set (local dev)
 *   - Telegraf v4, ES modules
 */

import 'dotenv/config';
import { Telegraf } from 'telegraf';
import { message }  from 'telegraf/filters';
import { handleMessage }  from './handlers/message.js';
import { handleCallback } from './handlers/callbacks.js';
import {
  handleAbout, handleReset,
  handleUrgent, handleUndo, handleShare, handleView,
} from './handlers/commands.js';
import { initScheduler } from './scheduler.js';
import { supabase } from './db.js';
import { registerBabyLog } from './babyLog/index.js';
import { sendProInvoice, handlePreCheckout, handleSuccessfulPayment, handleGrantPro, handleCreateGift, handleRedeem } from './billing.js';
import { handleFeedback, handleAnnounce } from './feedback.js';
import { recordErrors, registerHealth, ownerId } from './health.js';
import { groupGate } from './babyLog/groups.js';
import http from 'http';

recordErrors();

// ── Bot setup ──────────────────────────────────────────────────────────────────

if (!process.env.BOT_TOKEN) {
  console.error('❌  BOT_TOKEN is required');
  process.exit(1);
}

const bot = new Telegraf(process.env.BOT_TOKEN);

// ── Middleware — global error handler ──────────────────────────────────────────

bot.catch((err, ctx) => {
  console.error(`Error handling update ${ctx.updateType}:`, err);
  ctx.reply('Something went wrong — please try again in a moment 🌿').catch(() => {});
});

// ── Family group chats: only group commands get through ───────────────────────

bot.use(groupGate(bot));

// ── Baby log — register BEFORE any other photo handler ─────────────────────────

const babyLog = registerBabyLog(bot, {
  supabase,
  miniAppUrl:     process.env.MINIAPP_URL,
  botToken:       process.env.BOT_TOKEN,
  miniAppBasePath: '/app',
});

registerHealth(bot, { supabase });

// ── Commands ───────────────────────────────────────────────────────────────────

bot.start(ctx    => handleMessage(ctx));
bot.help(ctx     => handleMessage(ctx));
bot.command('switch',    ctx => handleMessage(ctx));
bot.command('about',     ctx => handleAbout(ctx));
bot.command('reset',     ctx => handleReset(ctx));
bot.command('urgent',    ctx => handleUrgent(ctx));
bot.command('undo',      ctx => handleUndo(ctx));
// /log is registered by babyLog's registerTapLog (tap.js)
bot.command('share',     ctx => handleShare(ctx));
bot.command('view',      ctx => handleView(ctx));
bot.command('pro',       ctx => sendProInvoice(ctx));
bot.command('grantpro', ctx => handleGrantPro(ctx));
bot.command('giftpro',  ctx => handleCreateGift(ctx));
bot.command('redeem',   ctx => handleRedeem(ctx));
bot.command('feedback', ctx => handleFeedback(ctx));
bot.command('bug',      ctx => handleFeedback(ctx));
bot.command('announce', ctx => handleAnnounce(ctx, bot));
bot.command('help',      ctx => handleMessage(ctx));

// ── Text messages ──────────────────────────────────────────────────────────────

bot.on(message('text'), ctx => handleMessage(ctx));

// ── Inline button callbacks ────────────────────────────────────────────────────

bot.on('callback_query', ctx => handleCallback(ctx));

// ── Payments — Telegram Stars ──────────────────────────────────────────────────

bot.on('pre_checkout_query', ctx => handlePreCheckout(ctx));
bot.on(message('successful_payment'), ctx => handleSuccessfulPayment(ctx));

// ── Start bot ──────────────────────────────────────────────────────────────────

const WEBHOOK_URL = process.env.WEBHOOK_URL;
// Telegram keeps the last list it was given, so name every type we handle.
// my_chat_member tells us when the bot is added to or removed from a group.
const ALLOWED_UPDATES = ['message', 'callback_query', 'pre_checkout_query', 'my_chat_member'];
const PORT        = parseInt(process.env.PORT || '3000', 10);

async function start() {
  // Start scheduler (daily briefings + health checks)
  initScheduler(bot, { babyLog, supabase });

  // Register command menu inside start() so failures are caught and logged
  const commands = [
    { command: 'switch',    description: '🔄 Switch mode (Prepare / Recover / Tumbuh)' },
    { command: 'log',       description: '📔 Baby log: quick-tap feed / sleep / diaper' },
    { command: 'dashboard', description: '📊 Open the baby log dashboard' },
    { command: 'tummy',     description: '🐢 Tummy time: timer, today\'s goal, reminders' },
    { command: 'wake',      description: '☀️ Wake windows: time awake, next sleep, nap heads-up' },
    { command: 'newbaby',   description: '🤍 Set up a baby profile' },
    { command: 'urgent',    description: '🚨 Emergency danger signs & contacts' },
    { command: 'undo',      description: '↩️ Unmark last logged task' },
    { command: 'family',    description: '👨‍👩‍👧 Invite grandparents & family to follow the baby' },
    { command: 'follow',    description: '🔔 Follow a baby (with a code), or your own' },
    { command: 'unfollow',  description: '🔕 Stop baby updates' },
    { command: 'share',     description: '🔗 Share your journal with partner/doula' },
    { command: 'pro',        description: '⭐ Upgrade to Pro (feed predictions + overnight report)' },
    { command: 'addcombo',   description: '🍶🍼 Pro: save a formula+breast combo — /addcombo 90 60 Name' },
    { command: 'mycombos',   description: '🍶🍼 Pro: view & manage saved combos' },
    { command: 'redeem',     description: '🎁 Redeem a Pro gift code' },
    { command: 'kb',         description: '⌨️ Refresh the bottom keyboard' },
    { command: 'bug',        description: '🐞 Report a problem' },
    { command: 'feedback',   description: '📝 Send feedback or a feature request' },
    { command: 'about',     description: 'ℹ️ What is Sakina?' },
    { command: 'reset',     description: '⚠️ Reset your profile and start fresh' },
    { command: 'start',     description: '▶️ Restart onboarding' },
  ];
  await bot.telegram.setMyCommands(commands)
    .catch(err => console.warn('setMyCommands failed (non-fatal):', err.message));

  // The owner also sees /health in their menu; nobody else does.
  if (ownerId()) {
    await bot.telegram.setMyCommands([...commands, { command: 'health', description: '🩺 Owner: is everything working?' }],
      { scope: { type: 'chat', chat_id: ownerId() } })
      .catch(err => console.warn('owner commands failed (non-fatal):', err.message));
  }

  // Group chats see only the commands that work there.
  await bot.telegram.setMyCommands([
    { command: 'follow',   description: '🔔 Parents: connect this group to your baby' },
    { command: 'now',      description: '👶 Show the live card again' },
    { command: 'unfollow', description: '🔕 Parents: stop updates in this group' },
  ], { scope: { type: 'all_group_chats' } }).catch(err => console.warn('group commands failed (non-fatal):', err.message));

  if (WEBHOOK_URL) {
    // ── Webhook mode (production) ────────────────────────────────────────────
    const webhookPath = `/bot${process.env.BOT_TOKEN}`;
    const fullUrl = `${WEBHOOK_URL}${webhookPath}`;

    // drop_pending_updates clears any queued updates that failed while the
    // bot was down — prevents a flood of stale messages on restart.
    await bot.telegram.setWebhook(fullUrl, { drop_pending_updates: true, allowed_updates: ALLOWED_UPDATES });

    // Confirm Telegram accepted the webhook
    const info = await bot.telegram.getWebhookInfo();
    console.log(`✅ Webhook registered: ${info.url}`);
    if (info.last_error_message) {
      console.warn(`⚠️  Last webhook error: ${info.last_error_message} (${new Date(info.last_error_date * 1000).toISOString()})`);
    }

    const webhookHandler = bot.webhookCallback(webhookPath);
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ok: true }));
      }
      // Route /app/* to the Mini App handler; everything else to webhook
      if (babyLog.miniApp && req.url && (req.url === '/app' || req.url.startsWith('/app/'))) {
        return babyLog.miniApp(req, res, () => { res.statusCode = 404; res.end('Not found'); });
      }
      return webhookHandler(req, res);
    });
    server.listen(PORT, () => {
      console.log(`🤖 Sakina bot started via webhook on port ${PORT}`);
      console.log(`   Webhook: ${fullUrl}`);
      if (process.env.MINIAPP_URL) console.log(`   Mini App: ${process.env.MINIAPP_URL}`);
    });
  } else {
    // ── Polling mode (local dev / no WEBHOOK_URL) ────────────────────────────
    // Start HTTP server BEFORE bot.launch() — launch() never resolves, so
    // anything after an awaited launch() is unreachable.
    http.createServer((req, res) => {
      if (req.url === '/health') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ok: true }));
      }
      if (babyLog.miniApp && req.url && (req.url === '/app' || req.url.startsWith('/app/'))) {
        return babyLog.miniApp(req, res, () => { res.statusCode = 404; res.end('Not found'); });
      }
      res.statusCode = 404; res.end('Not found');
    }).listen(PORT, () => console.log(`   HTTP server on port ${PORT} (polling mode)`));

    bot.launch({ allowedUpdates: ALLOWED_UPDATES }).catch(err => console.error('Polling error:', err));
    console.log('🤖 Sakina bot started via polling (no WEBHOOK_URL set)');
  }

  // Graceful shutdown
  process.once('SIGINT',  () => bot.stop('SIGINT'));
  process.once('SIGTERM', () => bot.stop('SIGTERM'));
}

start().catch(err => {
  console.error('Fatal error starting bot:', err);
  process.exit(1);
});
