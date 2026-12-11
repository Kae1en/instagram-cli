'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = process.env.INSTA_CONFIG_DIR || path.join(os.homedir(), '.config', 'instagram-cli');

const PATHS = {
  root: ROOT,
  config: path.join(ROOT, 'config.json'),
  session: path.join(ROOT, 'session.json'),
  schedule: path.join(ROOT, 'schedule.json'),
  followLog: path.join(ROOT, 'follow-log.json'),
  autoState: path.join(ROOT, 'auto-state.json'),
  capabilities: path.join(ROOT, 'capabilities.json'),
  trace: path.join(ROOT, 'trace.json'),
  routes: path.join(ROOT, 'routes.json'),
  pacing: path.join(ROOT, 'pacing.json'),
  downloads: path.join(ROOT, 'downloads'),
  tmp: path.join(ROOT, 'tmp'),
  log: path.join(ROOT, 'insta.log'),
};

const DEFAULTS = {
  // Delays between every API write. Human-ish pacing keeps accounts alive.
  delays: { min: 1500, max: 4500, jitter: 0.35 },
  // Hard ceiling for bulk operations unless a command overrides it.
  limits: { bulkFollow: 100, bulkUnfollow: 100, bulkDm: 50, feedScan: 30 },
  // Autopilot reply/engage defaults.
  auto: {
    keywords: [],
    replies: [],
    welcomeMessage: null,
    engageTags: [],
    engageComment: null,
    replyDelay: [8000, 25000],
    engageDelay: [5000, 15000],
    replyMax: 5,
    welcomeMax: 10,
    engageCount: 10,
    storiesLimit: 20,
    reelsCount: 10,
    reelsLikeChance: 0.1,
    viewStories: true,
    watchReels: true,
    unfollowDays: 0,
    unfollowLimit: 30,
    replyEvery: 1,
    welcomeEvery: 15,
    engageEvery: 30,
    storiesEvery: 20,
    reelsEvery: 45,
    unfollowEvery: 360,
  },
  download: { dir: PATHS.downloads },
  location: { lat: 0, lng: 0 },
  proxy: '',
  // Authenticator-app secret (RFC 6238, base32). When set, a TOTP 2FA prompt is
  // answered automatically instead of waiting for a human. Env: INSTA_TOTP_SECRET.
  totpSecret: '',
  // Keep-alive layer: retries, cooldowns, proxy pool, challenge handling.
  safety: {
    retries: 3,
    cooldownMinutes: 10,
    maxCooldownMinutes: 60,
    maxWritesPerHour: 0,
    proxyPool: [],
    rotateOnBlock: true,
    autoChallenge: true,
    pacing: true,
  },
  locale: 'en_US',
};

function ensureDirs() {
  for (const dir of [PATHS.root, PATHS.tmp, PATHS.downloads]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDirs();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function merge(base, extra) {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra || {})) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) && typeof base[key] === 'object'
      ? merge(base[key], value)
      : value;
  }
  return out;
}

function loadConfig() {
  ensureDirs();
  return merge(DEFAULTS, readJson(PATHS.config, {}));
}

function saveConfig(config) {
  writeJson(PATHS.config, config);
  return config;
}

function setConfigPath(dotted, rawValue) {
  const config = loadConfig();
  const keys = dotted.split('.');
  let node = config;
  for (const key of keys.slice(0, -1)) {
    if (typeof node[key] !== 'object' || node[key] === null) node[key] = {};
    node = node[key];
  }
  let value = rawValue;
  if (/^-?\d+(\.\d+)?$/.test(rawValue)) value = Number(rawValue);
  else if (rawValue === 'true' || rawValue === 'false') value = rawValue === 'true';
  node[keys[keys.length - 1]] = value;
  saveConfig(config);
  return { [dotted]: value };
}

function loadSession() {
  return readJson(PATHS.session, null);
}

function saveSession(state) {
  writeJson(PATHS.session, state);
}

function clearSession() {
  try {
    fs.unlinkSync(PATHS.session);
  } catch {
    /* nothing to clear */
  }
}

module.exports = {
  PATHS,
  DEFAULTS,
  ensureDirs,
  readJson,
  writeJson,
  loadConfig,
  saveConfig,
  setConfigPath,
  loadSession,
  saveSession,
  clearSession,
};
