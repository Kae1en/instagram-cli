'use strict';

// Resilience layer: everything that keeps a command alive when instagram pushes back.
//
//   429 / "Please wait a few minutes"  -> learned cooldown, proxy rotation, jitter
//   login_required / 401               -> callback to re-authenticate silently
//   challenge_required / checkpoint    -> challenge API solver (email, sms, "this was me")
//   media_needs_reupload / 500 upload  -> one clean retry after a re-transcode
//   network resets / timeouts          -> bounded retry with exponential backoff
//
// The ledger lives in resilience.json so a cooldown survives process restarts and
// a daemon does not hammer instagram after being told to wait.

const fs = require('fs');
const path = require('path');

const { PATHS, loadConfig, ensureDirs } = require('./config');
const { say, sleep, paint } = require('./util');

const LEDGER = path.join(PATHS.root, 'resilience.json');

const WRITE_PATTERNS =
  /like|follow|comment|publish|media\/configure|direct_v2\/threads|friendships|save|delete|edit|story|upload|configure/i;

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH']);

function emptyState() {
  return {
    cooldownUntil: 0,
    rateHits: [],
    proxyIndex: 0,
    proxiesTried: [],
    writesThisHour: [],
    challenges: [],
    lastBlock: null,
    stats: { requests: 0, retries: 0, rateLimits: 0, challengesSolved: 0, proxiesRotated: 0 },
  };
}

function load() {
  ensureDirs();
  try {
    const raw = fs.readFileSync(LEDGER, 'utf8');
    return { ...emptyState(), ...JSON.parse(raw) };
  } catch {
    return emptyState();
  }
}

function save(state) {
  ensureDirs();
  try {
    fs.writeFileSync(LEDGER, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* ledger is best-effort, never fatal */
  }
  return state;
}

function settings(config = loadConfig()) {
  const safety = config.safety || {};
  return {
    retries: Number(safety.retries ?? 3),
    cooldownMinutes: Number(safety.cooldownMinutes ?? 10),
    proxyPool: Array.isArray(safety.proxyPool) ? safety.proxyPool.filter(Boolean) : [],
    rotateOnBlock: safety.rotateOnBlock !== false,
    autoChallenge: safety.autoChallenge !== false,
    maxWritesPerHour: Number(safety.maxWritesPerHour ?? 0),
    maxCooldownMinutes: Number(safety.maxCooldownMinutes ?? 60),
  };
}

function classify(err) {
  const body = err?.response?.body || {};
  const status = err?.response?.statusCode || 0;
  const message = String(body.message || body.error_type || err?.message || err || '');
  const errorType = String(body.error_type || '');
  const code = err?.code || '';
  const text = `${message} ${errorType}`;

  if (status === 429 || /please wait a few minutes|rate.?limit|too many requests/i.test(text)) {
    return { kind: 'rate', status, message, retryAfter: parseRetryAfter(err) };
  }
  if (status === 400 || status === 401) {
    if (/login_required|not logged in|user_has_logged_out|session/i.test(text)) {
      return { kind: 'auth', status, message };
    }
  }
  if (
    /challenge_required|checkpoint_required|challenge/i.test(text) ||
    body.error_type === 'checkpoint_challenge_required' ||
    (status === 403 && /challenge|checkpoint/i.test(text))
  ) {
    return { kind: 'challenge', status, message };
  }
  // Instagram's soft refusals: the action is flagged, not the session. Cooling
  // down and widening the class gap clears these; re-login does not.
  if (
    body.spam ||
    /feedback_required|sentry_block|consent_required|action_blocked|spam|try again later/i.test(text)
  ) {
    return { kind: 'softblock', status, message };
  }
  if (status === 403 && /not authorized to view user|private/i.test(text)) {
    return { kind: 'fatal', status, message: 'private account' };
  }
  if (/media_needs_reupload|transcode|upload failed|media_upload/i.test(text)) {
    return { kind: 'upload', status, message };
  }
  if (status >= 500 || TRANSIENT_CODES.has(code) || /socket hang up|network|timeout|aborted/i.test(text)) {
    return { kind: 'transient', status, message };
  }
  return { kind: 'fatal', status, message };
}

function parseRetryAfter(err) {
  const header = err?.response?.headers?.['retry-after'];
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const when = Date.parse(header);
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return null;
}

function backoffMs(attempt, base = 1200, cap = 5 * 60 * 1000) {
  const exp = Math.min(base * 2 ** (attempt - 1), cap);
  return Math.round(exp * (0.7 + Math.random() * 0.6));
}

function cooldownRemaining(state = load()) {
  return Math.max(0, state.cooldownUntil - Date.now());
}

// Waits out a persisted cooldown. Prints one line so a daemon never looks hung.
async function waitCooldown({ quiet = false } = {}) {
  const state = load();
  const remaining = cooldownRemaining(state);
  if (remaining <= 0) return 0;
  if (!quiet) {
    say.warn(`instagram cooling down — ${Math.ceil(remaining / 1000)}s left (from ${state.lastBlock || 'a 429'})`);
  }
  let left = remaining;
  while (left > 0) {
    await sleep(Math.min(left, 5000));
    left = cooldownRemaining(load());
  }
  return remaining;
}

function noteRateLimit({ retryAfter, cooldownMinutes, maxCooldownMinutes, message } = {}) {
  const state = load();
  const now = Date.now();
  state.rateHits = [...(state.rateHits || []), now].filter((at) => now - at < 60 * 60 * 1000);
  const hits = state.rateHits.length;
  // More 429s in the window means instagram wants a longer pause, not the same one.
  const scaled = Math.min(
    (cooldownMinutes ?? 10) * Math.max(1, hits) * 60000,
    (maxCooldownMinutes ?? 60) * 60000,
  );
  const wait = retryAfter && retryAfter > 0 ? retryAfter : scaled;
  state.cooldownUntil = Math.max(state.cooldownUntil || 0, now + wait);
  state.lastBlock = message || '429';
  state.stats.rateLimits = (state.stats.rateLimits || 0) + 1;
  return save(state);
}

// Token bucket for writes; only enforced when safety.maxWritesPerHour is set.
async function budgetWait(config = loadConfig(), { quiet = false } = {}) {
  const { maxWritesPerHour } = settings(config);
  if (!maxWritesPerHour) return 0;
  const state = load();
  const now = Date.now();
  const windowMs = 60 * 60 * 1000;
  state.writesThisHour = (state.writesThisHour || []).filter((at) => now - at < windowMs);
  if (state.writesThisHour.length >= maxWritesPerHour) {
    const wait = windowMs - (now - state.writesThisHour[0]) + 500;
    save(state);
    if (!quiet) say.info(`write budget spent (${maxWritesPerHour}/h) — waiting ${Math.ceil(wait / 1000)}s`);
    await sleep(wait);
    return wait;
  }
  state.writesThisHour.push(now);
  save(state);
  return 0;
}

function applyProxy(ig, config = loadConfig(), state = load()) {
  const { proxyPool } = settings(config);
  if (!proxyPool.length) {
    if (config.proxy) ig.state.proxyUrl = config.proxy;
    return ig.state.proxyUrl || null;
  }
  const index = (state.proxyIndex || 0) % proxyPool.length;
  ig.state.proxyUrl = proxyPool[index];
  return ig.state.proxyUrl;
}

function rotateProxy(ig, config = loadConfig()) {
  const { proxyPool } = settings(config);
  if (proxyPool.length < 2) return null;
  const state = load();
  state.proxyIndex = ((state.proxyIndex || 0) + 1) % proxyPool.length;
  state.stats.proxiesRotated = (state.stats.proxiesRotated || 0) + 1;
  save(state);
  const next = applyProxy(ig, config, state);
  say.info(`proxy rotated → ${describeProxy(next)}`);
  return next;
}

function describeProxy(url) {
  if (!url) return 'direct';
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return 'custom';
  }
}

function recordRequest() {
  const state = load();
  state.stats.requests = (state.stats.requests || 0) + 1;
  if (state.stats.requests % 25 === 0) save(state);
}

// --- challenge solving -------------------------------------------------------

function contactPoints(step) {
  const data = step?.step_data || {};
  const found = [];
  for (const key of ['email', 'phone_number', 'sms', 'contact_point']) {
    if (data[key]) found.push({ kind: key, value: String(data[key]) });
  }
  if (Array.isArray(data.choices)) {
    for (const choice of data.choices) {
      found.push({ kind: String(choice), value: String(choice) });
    }
  }
  return found;
}

// Drives instagram's challenge flow: pick a contact point, send the code, verify it.
// `ask(question)` is injected so the same code works in the CLI and in tests.
async function solveChallenge(ig, { ask, onProgress = () => {} } = {}) {
  if (!ig?.challenge) throw new Error('client has no challenge repository');
  onProgress('reading challenge state');
  await ig.challenge.state().catch(() => null);

  let step = await ig.challenge.auto().catch(async () => ig.challenge.state());
  onProgress(`step: ${step?.step_name || 'unknown'}`);

  if (step?.step_name === 'delta_login_review') {
    // "This was me" — the safe answer, and it clears the block without a code.
    step = await ig.challenge.deltaLoginReview('1').catch(() => step);
    onProgress(`step: ${step?.step_name || 'cleared'}`);
  }

  if (step?.step_name === 'select_verify_method' || step?.step_name === 'submit_phone') {
    const points = contactPoints(step);
    const email = points.find((point) => /mail/i.test(point.kind) || String(point.value).includes('@'));
    const phone = points.find((point) => /phone|sms/i.test(point.kind));
    const pick = email ? 'email' : phone ? 'phone_number' : points[0]?.kind;
    if (pick && step.step_name === 'select_verify_method') {
      step = await ig.challenge.selectVerifyMethod(pick).catch(() => step);
      onProgress(`sent the code to ${email?.value || phone?.value || pick}`);
    } else if (step.step_name === 'submit_phone' && ask) {
      const number = await ask('phone number for the challenge (with country code): ');
      step = await ig.challenge.sendPhoneNumber(String(number).replace(/[^\d+]/g, ''));
      onProgress('phone submitted');
    }
  }

  const wantsCode = step?.step_name === 'verify_code' || step?.step_name === 'verify_email' || step?.step_name === 'verify';
  if (wantsCode) {
    const points = contactPoints(step);
    const where = points[0]?.value ? ` sent to ${points[0].value}` : '';
    if (!ask) throw new Error(`challenge needs a verification code${where}`);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const code = await ask(`verification code${where}: `);
      if (!code) throw new Error('no code entered');
      try {
        step = await ig.challenge.sendSecurityCode(String(code).trim());
        onProgress('code accepted');
        break;
      } catch (err) {
        if (attempt === 3) throw new Error(`challenge code rejected: ${err.message}`);
        onProgress(`code rejected (${err.message}) — try again`);
      }
    }
  }

  if (step?.step_name === 'captcha' || step?.action === 'show_captcha') {
    throw new Error('challenge is a captcha — clear it in the app or rerun: insta login --browser');
  }

  const state = load();
  state.stats.challengesSolved = (state.stats.challengesSolved || 0) + 1;
  state.challenges = [...(state.challenges || []).slice(-9), { at: new Date().toISOString(), step: step?.step_name || 'cleared' }];
  save(state);
  return step;
}

// --- the guard ---------------------------------------------------------------

// Wraps any API call. Retries what is retryable, solves what is solvable, and only
// gives up when the answer is genuinely fatal.
async function guard(ig, run, options = {}) {
  const { config = loadConfig(), label = 'request', onAuthLost, ask, quiet = false, budget = false } = options;
  const cfg = settings(config);
  const isWrite = budget || WRITE_PATTERNS.test(label);
  if (isWrite) await budgetWait(config, { quiet });
  await waitCooldown({ quiet });

  let attempt = 0;
  let lastError = null;

  while (attempt <= cfg.retries) {
    attempt += 1;
    try {
      recordRequest();
      return await run();
    } catch (err) {
      lastError = err;
      const { kind, message, retryAfter } = classify(err);

      if (kind === 'rate') {
        noteRateLimit({ retryAfter, cooldownMinutes: cfg.cooldownMinutes, maxCooldownMinutes: cfg.maxCooldownMinutes, message });
        if (cfg.rotateOnBlock) rotateProxy(ig, config);
        if (attempt > cfg.retries) break;
        const wait = Math.min(retryAfter || backoffMs(attempt, 5000), 15 * 60000);
        if (!quiet) say.warn(`${label}: rate limited — waiting ${Math.ceil(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }

      if (kind === 'auth') {
        if (onAuthLost) {
          if (!quiet) say.warn(`${label}: session lost — re-authenticating`);
          const restored = await onAuthLost(err);
          if (restored) continue;
        }
        throw new Error('session expired — run: insta login');
      }

      if (kind === 'challenge') {
        if (cfg.autoChallenge) {
          if (!quiet) say.warn(`${label}: instagram wants a challenge`);
          try {
            await solveChallenge(ig, { ask });
            if (!quiet) say.ok('challenge cleared');
            continue;
          } catch (challengeError) {
            if (onAuthLost) {
              const restored = await onAuthLost(challengeError).catch(() => false);
              if (restored) continue;
            }
            throw challengeError;
          }
        }
        throw new Error('challenge required — rerun with: insta unlock');
      }

      if (kind === 'softblock') {
        noteRateLimit({
          cooldownMinutes: Math.min(cfg.cooldownMinutes, 5),
          maxCooldownMinutes: cfg.maxCooldownMinutes,
          message,
        });
        const state = load();
        state.stats.softBlocks = (state.stats.softBlocks || 0) + 1;
        save(state);
        if (cfg.rotateOnBlock) rotateProxy(ig, config);
        if (attempt > cfg.retries) break;
        const wait = backoffMs(attempt, 4000, 5 * 60000);
        if (!quiet) say.warn(`${label}: action flagged (${message.slice(0, 50)}) — easing off ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }

      if (kind === 'upload' || kind === 'transient') {
        if (attempt > cfg.retries) break;
        const wait = backoffMs(attempt);
        if (!quiet) say.info(`${label}: ${kind} error, retry ${attempt}/${cfg.retries} in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        continue;
      }

      throw err;
    }
  }

  const { kind, message } = classify(lastError);
  if (kind === 'rate') {
    throw new Error(`rate limited by instagram — ledger says cool down, retry later (${message})`);
  }
  if (kind === 'softblock') {
    throw new Error(`instagram flagged this action (${message.slice(0, 60)}) — cooldown saved, retry later`);
  }
  throw lastError;
}

// --- device identity ---------------------------------------------------------

// Reusing a device fingerprint across logins is what stops instagram from treating
// every run as a brand new phone (the main source of "checkpoint required").
const DEVICES = path.join(PATHS.root, 'devices.json');

function loadDevices() {
  try {
    return JSON.parse(fs.readFileSync(DEVICES, 'utf8'));
  } catch {
    return {};
  }
}

function saveDevices(all) {
  ensureDirs();
  try {
    fs.writeFileSync(DEVICES, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

function rememberDevice(ig, username) {
  if (!username) return null;
  const all = loadDevices();
  all[String(username).toLowerCase()] = {
    deviceString: ig.state.deviceString,
    deviceId: ig.state.deviceId,
    uuid: ig.state.uuid,
    phoneId: ig.state.phoneId,
    adid: ig.state.adid,
    build: ig.state.build,
    savedAt: new Date().toISOString(),
  };
  saveDevices(all);
  return all[String(username).toLowerCase()];
}

function applyDevice(ig, username) {
  if (!username) return null;
  const saved = loadDevices()[String(username).toLowerCase()];
  if (!saved) return null;
  for (const key of ['deviceString', 'deviceId', 'uuid', 'phoneId', 'adid', 'build']) {
    if (saved[key]) ig.state[key] = saved[key];
  }
  return saved;
}

// generateDevice then immediately overwrite with the remembered identity. When
// nothing is remembered, the generated old Android sample is replaced with a
// current device, because a 2020-era app version is refused by the login API.
function generateDevice(ig, username) {
  ig.state.generateDevice(username || 'insta-session');
  const compat = require('./compat');
  compat.applyConstants();
  const saved = applyDevice(ig, username);
  if (!saved) compat.applyCurrentDevice(ig, username || 'insta-session');
  return saved;
}

// --- diagnostics -------------------------------------------------------------

function report(config = loadConfig()) {
  const state = load();
  const cfg = settings(config);
  const now = Date.now();
  const recentHits = (state.rateHits || []).filter((at) => now - at < 60 * 60 * 1000);
  return {
    cooldownSeconds: Math.ceil(cooldownRemaining(state) / 1000),
    cooldownUntil: state.cooldownUntil ? new Date(state.cooldownUntil).toISOString() : null,
    rateHitsLastHour: recentHits.length,
    lastBlock: state.lastBlock,
    proxy: describeProxy(igProxy(config, state)),
    proxyPoolSize: cfg.proxyPool.length,
    challengesSolved: state.stats.challengesSolved || 0,
    rateLimitsSeen: state.stats.rateLimits || 0,
    softBlocksSeen: state.stats.softBlocks || 0,
    requests: state.stats.requests || 0,
    writesLastHour: (state.writesThisHour || []).filter((at) => now - at < 3600000).length,
    writesBudget: cfg.maxWritesPerHour || 'unlimited',
    retries: cfg.retries,
    autoChallenge: cfg.autoChallenge,
    devices: Object.keys(loadDevices()).length,
  };
}

function igProxy(config, state) {
  const { proxyPool } = settings(config);
  if (!proxyPool.length) return config.proxy || null;
  return proxyPool[(state.proxyIndex || 0) % proxyPool.length];
}

function reset() {
  const fresh = emptyState();
  save(fresh);
  return fresh;
}

module.exports = {
  LEDGER,
  load,
  save,
  settings,
  classify,
  backoffMs,
  noteRateLimit,
  waitCooldown,
  cooldownRemaining,
  budgetWait,
  applyProxy,
  rotateProxy,
  describeProxy,
  solveChallenge,
  guard,
  generateDevice,
  rememberDevice,
  applyDevice,
  report,
  reset,
};
