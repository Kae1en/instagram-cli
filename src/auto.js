'use strict';

const { PATHS, readJson, writeJson } = require('./config');
const { say, pace, sleep, randInt, isDryRun, readLines, out } = require('./util');
const { guard } = require('./resilience');
const { inbox, threadIdFor, sendText, preview } = require('./dm');
const { followers, followedLongAgo, unfollow, resolveUser } = require('./social');

function loadState() {
  return readJson(PATHS.autoState, { replied: [], welcomed: [], idle: [], inFlight: [], lastRun: null });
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
// A send that fails after leaving the phone is left "in flight", so the next run
// skips it instead of DMing the same person twice. A send that failed with an
// HTTP answer (rate limit, bad request) is retried normally.
async function autoReply(ig, { keywords = [], replies = [], max = 10, scanThreads = 15, delays } = {}) {
  const state = loadState();
  const seen = new Set(state.replied);
  const inFlight = new Set(state.inFlight || []);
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
      if (seen.has(item.item_id) || inFlight.has(item.item_id)) continue;
      if (!matchKeyword(item.text, keywords)) continue;

      const reply = pickReply(replies);
      if (!reply) break;

      const action = { threadId: thread.threadId, itemId: item.item_id, trigger: item.text, reply };
      if (isDryRun()) {
        actions.push({ ...action, dryRun: true });
        continue;
      }
      await pace(delays);
      inFlight.add(item.item_id);
      state.inFlight = [...inFlight];
      saveState(state);
      try {
        await sendText(ig, thread.threadId, reply);
      } catch (err) {
        // No HTTP answer means the DM may have landed — keep it in flight.
        if (err?.response) {
          inFlight.delete(item.item_id);
          state.inFlight = [...inFlight];
          saveState(state);
        }
        throw err;
      }
      inFlight.delete(item.item_id);
      seen.add(item.item_id);
      state.replied = [...seen];
      state.inFlight = [...inFlight];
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

// Continuous autopilot: every loop on its own cadence, errors never stop it.
// A failed task backs off, the rest of the cycle keeps running.
// Each task resolves the live client per run, so a silent re-login mid-flight
// swaps the session under the loop without restarting autopilot.
function buildTasks(current, config, options) {
  const settings = config.auto || {};
  const minutes = (value, fallback) => Math.max(1, Number(value ?? fallback)) * 60000;
  const tasks = [];

  const replies = options.replies?.length ? options.replies : settings.replies || [];
  const keywords = options.keywords?.length ? options.keywords : settings.keywords || [];
  if (replies.length) {
    const every = options.interval
      ? Math.max(20, Number(options.interval)) * 1000
      : minutes(settings.replyEvery, 1);
    tasks.push({
      name: 'reply',
      every,
      run: async () => {
        const ig = current();
        const actions = await autoReply(ig, {
          keywords,
          replies,
          max: settings.replyMax || 5,
          delays: {
            min: settings.replyDelay?.[0] || 8000,
            max: settings.replyDelay?.[1] || 25000,
          },
        });
        return actions.length ? `${actions.length} replied` : 'no new matching DMs';
      },
    });
  }

  if (settings.welcomeMessage) {
    tasks.push({
      name: 'welcome',
      every: minutes(settings.welcomeEvery, 15),
      run: async () => {
        const ig = current();
        const result = await autoWelcome(ig, {
          message: settings.welcomeMessage,
          max: settings.welcomeMax || 10,
          delays: { min: 10000, max: 30000 },
        });
        return result.sent.length ? `${result.sent.length} welcomed (${result.newcomers} new)` : 'no new followers';
      },
    });
  }

  const engageTags = options.engage?.length ? options.engage : settings.engageTags || [];
  if (engageTags.length) {
    let index = 0;
    tasks.push({
      name: 'engage',
      every: minutes(settings.engageEvery, 30),
      run: async () => {
        const { engageHashtag } = require('./feed');
        const ig = current();
        const tag = engageTags[index % engageTags.length];
        index += 1;
        const result = await engageHashtag(ig, {
          tag,
          count: settings.engageCount || 10,
          like: true,
          comment: options.comment || settings.engageComment || null,
          delays: {
            min: settings.engageDelay?.[0] || 5000,
            max: settings.engageDelay?.[1] || 15000,
          },
        });
        return `${tag}: ${result.filter((row) => !row.error).length}/${result.length} engaged`;
      },
    });
  }

  if (options.stories !== false && settings.viewStories !== false) {
    tasks.push({
      name: 'stories',
      every: minutes(settings.storiesEvery, 20),
      run: async () => {
        const { viewStories } = require('./feed');
        const ig = current();
        const result = await viewStories(ig, { limit: settings.storiesLimit || 20 });
        const viewed = result.reduce((sum, row) => sum + (row.viewed || 0), 0);
        return `${viewed} story item(s) across ${result.length} account(s)`;
      },
    });
  }

  if (options.reels !== false && settings.watchReels !== false) {
    tasks.push({
      name: 'reels',
      every: minutes(settings.reelsEvery, 45),
      run: async () => {
        const { watchReels } = require('./feed');
        const ig = current();
        const watched = await watchReels(ig, {
          count: options.reelsCount || settings.reelsCount || 10,
          likeChance: options.likeChance ?? settings.reelsLikeChance ?? 0.1,
          dwell: [3000, 8000],
        });
        return `${watched.length} reel(s) watched`;
      },
    });
  }

  const unfollowDays = options.unfollowDays ?? settings.unfollowDays ?? 0;
  if (unfollowDays > 0) {
    tasks.push({
      name: 'unfollow',
      every: minutes(settings.unfollowEvery, 360),
      run: async () => {
        const ig = current();
        const result = await autoUnfollow(ig, {
          days: unfollowDays,
          limit: settings.unfollowLimit || 30,
          delays: { min: 5000, max: 14000 },
        });
        const done = result.unfollowed.filter((row) => row.unfollowed).length;
        return done ? `${done} unfollowed` : 'nothing old enough';
      },
    });
  }

  return tasks;
}

async function autoRun(ig, config, options = {}) {
  const interval = Math.max(20, Number(options.interval || 60));
  let active = ig;
  const current = () => active;
  const tasks = buildTasks(current, config, { ...options, interval });
  if (!tasks.length) {
    throw new Error('nothing to automate — set auto.replies, auto.welcomeMessage, --engage, or --unfollow-days');
  }

  say.head(`autopilot on — ${tasks.length} loop(s)`);
  for (const task of tasks) {
    say.dim(`${task.name}: every ${Math.round(task.every / 60000)}m`);
    task.nextAt = Date.now();
    task.failures = 0;
    task.runs = 0;
  }

  // Every loop runs inside guard(): cooldowns, rate limits, soft blocks, proxy
  // rotation, challenge solving and a silent re-login all happen per task, so one
  // blocked loop never takes the others down with it.
  const runTask = (task) =>
    guard(active, () => task.run(), {
      config,
      label: `auto:${task.name}`,
      onAuthLost: async () => {
        if (!options.reauth) return false;
        const next = await options.reauth().catch(() => null);
        if (!next) return false;
        active = next;
        say.ok('session restored — autopilot continues');
        return true;
      },
    });

  let stopping = false;
  const stop = () => {
    stopping = true;
    say.info('autopilot stopping after the current task');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping) {
    for (const task of tasks) {
      if (stopping) break;
      if (Date.now() < task.nextAt) continue;
      try {
        const summary = await runTask(task);
        task.runs += 1;
        task.failures = 0;
        task.nextAt = Date.now() + task.every;
        if (summary) say.ok(`${task.name}: ${summary}`);
      } catch (err) {
        task.failures += 1;
        const backoff = Math.min(task.every * 2 ** Math.min(task.failures, 4), 30 * 60000);
        task.nextAt = Date.now() + backoff;
        say.err(`${task.name}: ${err.message} — retry in ${Math.round(backoff / 60000)}m`);
      }
    }
    if (options.once) break;

    const next = Math.min(...tasks.map((task) => task.nextAt));
    const waitFor = Math.max(1000, Math.min(next - Date.now(), 30000));
    for (let waited = 0; waited < waitFor && !stopping; waited += 250) await sleep(250);
  }

  return {
    stopped: true,
    tasks: tasks.map((task) => ({ name: task.name, runs: task.runs, failures: task.failures })),
  };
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
