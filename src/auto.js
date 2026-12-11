'use strict';

const { PATHS, readJson, writeJson } = require('./config');
const { say, pace, sleep, randInt, isDryRun, readLines, out } = require('./util');
const { inbox, threadIdFor, sendText, preview } = require('./dm');
const { followers, followedLongAgo, unfollow, resolveUser } = require('./social');

function loadState() {
  return readJson(PATHS.autoState, { replied: [], welcomed: [], lastRun: null });
}

function saveState(state) {
  state.lastRun = new Date().toISOString();
  writeJson(PATHS.autoState, state);
}

function matchKeyword(text, keywords) {
  if (!keywords?.length) return true;
  const body = String(text || '').toLowerCase();
  return keywords.some((keyword) => body.includes(String(keyword).toLowerCase()));
}

function pickReply(replies) {
  if (!replies?.length) return null;
  return replies[randInt(0, replies.length - 1)];
}

// Replies once per matching incoming message, remembers what it answered.
async function autoReply(ig, { keywords = [], replies = [], max = 10, scanThreads = 15, delays } = {}) {
  const state = loadState();
  const seen = new Set(state.replied);
  const viewer = String(ig.state.cookieUserId);
  const threads = await inbox(ig, { limit: scanThreads });
  const actions = [];

  for (const thread of threads) {
    if (actions.length >= max) break;
    let messages;
    try {
      const feed = ig.feed.directThread({ thread_id: thread.threadId });
      messages = await feed.items();
    } catch (err) {
      say.warn(`thread ${thread.threadId}: ${err.message}`);
      continue;
    }

    for (const item of messages.slice(0, 10)) {
      if (actions.length >= max) break;
      if (String(item.user_id) === viewer) continue;
      if (item.item_type !== 'text') continue;
      if (seen.has(item.item_id)) continue;
      if (!matchKeyword(item.text, keywords)) continue;

      const reply = pickReply(replies);
      if (!reply) break;

      const action = { threadId: thread.threadId, itemId: item.item_id, trigger: item.text, reply };
      if (isDryRun()) {
        actions.push({ ...action, dryRun: true });
        continue;
      }
      await pace(delays);
      await sendText(ig, thread.threadId, reply);
      seen.add(item.item_id);
      state.replied = [...seen];
      saveState(state);
      actions.push(action);
      say.ok(`replied in ${thread.threadId} → "${reply.slice(0, 40)}"`);
    }
  }

  if (!isDryRun()) saveState(state);
  return actions;
}

// DMs anyone who started following since the last run.
async function autoWelcome(ig, { message, max = 20, delays, scan = 200 } = {}) {
  if (!message) throw new Error('--message required');
  const state = loadState();
  const known = new Set(state.welcomed || []);
  const snapshot = new Set(state.followers || []);
  const current = await followers(ig, { limit: scan });

  const newcomers = current.filter((user) => !snapshot.has(user.username));
  const targets = newcomers.filter((user) => !known.has(user.username)).slice(0, max);
  const sent = [];

  for (const user of targets) {
    if (isDryRun()) {
      sent.push({ username: user.username, dryRun: true });
      continue;
    }
    try {
      await pace(delays);
      await sendText(ig, user.pk, message);
      known.add(user.username);
      state.welcomed = [...known];
      saveState(state);
      sent.push({ username: user.username, sent: true });
      say.ok(`welcomed @${user.username}`);
    } catch (err) {
      sent.push({ username: user.username, error: err.message });
      say.warn(`@${user.username}: ${err.message}`);
    }
  }

  state.followers = current.map((user) => user.username);
  if (!isDryRun()) saveState(state);
  return { newcomers: newcomers.length, sent };
}

async function autoDm(ig, { file, message, limit = 20, delays, names }) {
  if (!message) throw new Error('--message required');
  const targets = names?.length ? names : readLines(file);
  const queue = targets.slice(0, limit);
  const sent = [];

  for (const name of queue) {
    try {
      const user = await resolveUser(ig, name);
      if (isDryRun()) {
        sent.push({ username: user.username, dryRun: true });
        continue;
      }
      await pace(delays);
      await sendText(ig, user.pk, message);
      sent.push({ username: user.username, sent: true });
      say.ok(`dm @${user.username}`);
    } catch (err) {
      sent.push({ username: name, error: err.message });
      say.warn(`@${name}: ${err.message}`);
    }
  }
  return sent;
}

async function autoUnfollow(ig, { days = 3, limit = 30, delays } = {}) {
  const old = await followedLongAgo(days);
  const queue = old.slice(0, limit);
  if (!queue.length) return { total: old.length, unfollowed: [] };
  const results = [];
  for (const entry of queue) {
    try {
      const [result] = await unfollow(ig, [entry.username], { delays });
      results.push({ ...result, followedAt: entry.followedAt });
      say.ok(`unfollowed @${entry.username} (followed ${entry.followedAt.slice(0, 10)})`);
    } catch (err) {
      results.push({ username: entry.username, error: err.message });
      say.warn(`@${entry.username}: ${err.message}`);
    }
  }
  return { total: old.length, unfollowed: results };
}

// One daemon for the three passive loops. Interval in seconds.
async function autoRun(ig, config, { interval = 90 } = {}) {
  const settings = config.auto || {};
  const keywords = settings.keywords || [];
  const replies = settings.replies || [];
  const welcome = settings.welcomeMessage || null;
  const state = loadState();
  state.lastRun = new Date().toISOString();
  saveState(state);

  say.head(`autopilot on — every ${interval}s`);
  say.dim(
    `reply: ${replies.length} template(s), ${keywords.length ? `keywords ${keywords.join('|')}` : 'all messages'} · welcome: ${welcome ? 'on' : 'off'}`,
  );

  let stopping = false;
  const stop = () => {
    stopping = true;
    say.info('autopilot stopping');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping) {
    try {
      if (replies.length) {
        const actions = await autoReply(ig, {
          keywords,
          replies,
          max: settings.replyMax || 5,
          delays: { min: settings.replyDelay?.[0] || 8000, max: settings.replyDelay?.[1] || 25000 },
        });
        if (actions.length) say.info(`replied to ${actions.length} message(s)`);
      }
      if (welcome) {
        const result = await autoWelcome(ig, {
          message: welcome,
          max: settings.welcomeMax || 10,
          delays: { min: 10000, max: 30000 },
        });
        if (result.newcomers) say.info(`${result.newcomers} new follower(s), welcomed ${result.sent.length}`);
      }
    } catch (err) {
      say.err(`autopilot tick: ${err.message}`);
    }
    for (let i = 0; i < interval * 4 && !stopping; i += 1) await sleep(250);
  }
  return { stopped: true };
}

module.exports = {
  loadState,
  saveState,
  autoReply,
  autoWelcome,
  autoDm,
  autoUnfollow,
  autoRun,
};
