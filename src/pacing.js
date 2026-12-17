'use strict';

// Adaptive request pacing: the layer that keeps a long automation run alive.
//
// Instagram never publishes its per-endpoint limits, so the client learns them.
// Every request belongs to a class (read, write, dm, upload, login) and waits at
// least that class's gap before it leaves the phone. A 429 or a spam-style
// refusal widens the gap; clean answers narrow it back toward the floor.
//
// Gaps live in pacing.json, so autopilot, the scheduler and a restarted shell
// all inherit what the last run learned instead of starting optimistic and
// getting blocked again.
//
// The write floor follows config.delays.max, so `insta config set delays.max 9000`
// slows the transport itself, not just the command that happened to call pace().

const fs = require('fs');
const path = require('path');

const { PATHS, loadConfig, ensureDirs } = require('./config');
const { sleep } = require('./util');

const LEDGER = path.join(PATHS.root, 'pacing.json');
const CEILING = 15 * 60 * 1000;
const CONFIG_TTL = 10000;

const FLOOR = {
  read: 700,
  write: 4500,
  dm: 7000,
  upload: 3000,
  login: 2500,
  other: 1200,
};

function empty() {
  return { classes: {}, updatedAt: null };
}

let cached = null;
let configCache = { at: 0, value: null };

function load() {
  if (cached) return cached;
  ensureDirs();
  try {
    cached = { ...empty(), ...JSON.parse(fs.readFileSync(LEDGER, 'utf8')) };
  } catch {
    cached = empty();
  }
  return cached;
}

function save(state = load()) {
  ensureDirs();
  state.updatedAt = new Date().toISOString();
  try {
    fs.writeFileSync(LEDGER, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* pacing is best effort — a failed write must never stop an action */
  }
  return state;
}

function configured() {
  if (!configCache.value || Date.now() - configCache.at > CONFIG_TTL) {
    configCache = { at: Date.now(), value: loadConfig() };
  }
  return configCache.value;
}

function settings(config = configured()) {
  const writeFloor = Math.max(FLOOR.write, Number(config?.delays?.max) || 0);
  const dmFloor = Math.max(FLOOR.dm, Number(config?.delays?.max) || 0);
  return {
    enabled: config?.safety?.pacing !== false,
    floor: { ...FLOOR, write: writeFloor, dm: dmFloor },
  };
}

function classOf(kind) {
  return Object.prototype.hasOwnProperty.call(FLOOR, kind) ? kind : 'other';
}

function entry(state, kind) {
  if (!state.classes[kind]) {
    state.classes[kind] = { gap: settings().floor[kind], hits: 0, lastAt: 0, ok: 0 };
  }
  return state.classes[kind];
}

// One wait at a time per process. Two concurrent commands must not both read
// the same lastAt, decide the gap is clear, and fire together.
let chain = Promise.resolve();

async function wait(kind) {
  const cls = classOf(kind);
  const task = chain.then(() => waitNow(cls));
  chain = task.catch(() => {});
  return task;
}

async function waitNow(cls) {
  const { enabled, floor } = settings();
  if (!enabled) return 0;
  const state = load();
  const slot = entry(state, cls);
  const gap = Math.max(floor[cls], Number(slot.gap) || 0);
  const target = (Number(slot.lastAt) || 0) + gap;
  const delay = Math.min(Math.max(0, target - Date.now()), gap);
  // Reserve the slot before sleeping so a queued caller sees the new time.
  slot.lastAt = Date.now() + delay;
  save(state);
  // A learned gap can reach the ceiling. A minute of silence is indistinguishable
  // from a hang — say what is happening before waiting it out.
  if (delay >= 5000) {
    const { say } = require('./util');
    say.dim(`pacing: ${cls} gap ${delay >= 60000 ? `${Math.round(delay / 60000)}m` : `${Math.round(delay / 1000)}s`} — waiting`);
  }
  if (delay > 0) await require('./util').sleep(delay);
  return delay;
}

async function noteLimit(kind) {
  const cls = classOf(kind);
  const { floor } = settings();
  const state = load();
  const slot = entry(state, cls);
  slot.gap = Math.min(CEILING, Math.max((Number(slot.gap) || floor[cls]) * 1.8, floor[cls] * 3));
  slot.hits = (Number(slot.hits) || 0) + 1;
  slot.lastAt = Date.now();
  return save(state);
}

async function noteSuccess(kind) {
  const cls = classOf(kind);
  const { floor } = settings();
  const state = load();
  const slot = entry(state, cls);
  slot.ok = (Number(slot.ok) || 0) + 1;
  const gap = Number(slot.gap) || floor[cls];
  // Clean answers earn back a little speed each time, never below the floor.
  slot.gap = Math.max(floor[cls], Math.round(gap * 0.96));
  return save(state);
}

// Called by the trace layer with the answer's status and error text.
function observe(kind, status, error = '') {
  const cls = classOf(kind);
  const text = `${status} ${error || ''}`;
  if (status === 429 || /please wait|rate.?limit|too many requests|spam|feedback_required|sentry|consent_required|action_blocked/i.test(text)) {
    return noteLimit(cls);
  }
  if (status >= 200 && status < 300) return noteSuccess(cls);
  return load();
}

function report() {
  const state = load();
  const { enabled, floor } = settings();
  const classes = Object.entries(state.classes).map(([kind, slot]) => ({
    kind,
    gapSeconds: Math.round((Number(slot.gap) || floor[kind] || 0) / 100) / 10,
    floorSeconds: Math.round((floor[kind] || 0) / 100) / 10,
    hits: Number(slot.hits) || 0,
    ok: Number(slot.ok) || 0,
    lastAt: slot.lastAt ? new Date(slot.lastAt).toISOString() : null,
  }));
  return { enabled, classes };
}

// Manual reset for `insta safety --reset-pacing`.
function reset() {
  cached = empty();
  configCache = { at: 0, value: null };
  return save(cached);
}

module.exports = {
  LEDGER,
  FLOOR,
  load,
  save,
  settings,
  classOf,
  wait,
  noteLimit,
  noteSuccess,
  observe,
  report,
  reset,
};
