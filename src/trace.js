'use strict';

// Request recorder — the reverse-engineering layer.
//
// Every call instagram-private-api makes passes through `request.send`. This
// module wraps that single seam and records the shape of each tool call:
//
//   method, wire route (ids and tokens normalised to :id / :token),
//   endpoint class (read / write / dm / upload / login),
//   query keys, body keys, device fingerprint, status, error type, latency.
//
// Values are never stored — only key names — so a trace can be read, diffed and
// pasted into an issue without leaking a password or a session token.
//
// The same wrapper hands the call to pacing.wait() before it leaves the phone and
// reports the answer to pacing.observe(). That is the bypass: limits are learned
// from real answers and applied before the next request, instead of after a 429.
//
// Files:
//   trace.json   last 400 calls, newest last
//   routes.json  aggregated map: one row per method + normalised route

const crypto = require('crypto');
const path = require('path');

const { PATHS, readJson, writeJson } = require('./config');
const { table, say, isJson } = require('./util');
const pacing = require('./pacing');

const TRACE = path.join(PATHS.root, 'trace.json');
const ROUTES = path.join(PATHS.root, 'routes.json');
const RING = 400;
const FLUSH_MS = 600;

const LOGIN_RE = /accounts\/login|accounts\/two_factor|accounts\/create|accounts\/check_confirmation|challenge|accounts\/send_password_reset|users\/lookup|account_recovery/i;
const UPLOAD_RE = /rupload|upload\/photo|upload\/video|media\/upload/i;
const DM_RE = /direct_v2|direct\/|direct_message/i;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let memory = { events: [], routes: {} };
let flushTimer = null;
let exitHook = false;

// --- normalisation -----------------------------------------------------------

function normalize(raw) {
  return String(raw || '')
    .replace(/^https?:\/\/[^/]+/i, '')
    .split('?')[0]
    .replace(/\/{2,}/g, '/')
    // Numeric media/user/thread ids collapse to one placeholder.
    .replace(/\/[0-9]{4,}(?=\/|$)/g, '/:id')
    // Shortcodes, upload ids and signed tokens collapse too.
    .replace(/\/[A-Za-z0-9_-]{16,}(?=\/|$)/g, '/:token')
    .replace(/\/$/, '');
}

function kindOf(route, method) {
  if (LOGIN_RE.test(route)) return 'login';
  if (UPLOAD_RE.test(route)) return 'upload';
  if (DM_RE.test(route)) return 'dm';
  if (WRITE_METHODS.has(method)) return 'write';
  return 'read';
}

function fingerprint(value) {
  if (!value) return null;
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

// Keys only. A signed body carries JSON after "<hmac>."; the keys inside are the
// useful shape and no values ever reach disk.
function bodyKeys(input) {
  if (!input) return [];
  if (typeof input === 'object') return Object.keys(input);

  const text = String(input);
  const keys = new Set();
  let signed = null;
  try {
    const params = new URLSearchParams(text);
    for (const [key, value] of params.entries()) {
      if (key === 'signed_body') {
        signed = value;
        keys.add('signed_body');
      } else if (key === 'ig_sig_key_version') {
        keys.add('ig_sig_key_version');
      } else {
        keys.add(key);
      }
    }
  } catch {
    /* not a form body — fall through to the JSON attempt */
  }

  const candidate = signed ?? text;
  const brace = candidate.indexOf('{');
  if (brace >= 0) {
    try {
      const parsed = JSON.parse(candidate.slice(brace));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of Object.keys(parsed)) keys.add(`body.${key}`);
      }
    } catch {
      /* truncated or encoded payload — key names above are enough */
    }
  }
  return [...keys].slice(0, 24);
}

function queryKeys(options) {
  if (options.qs && typeof options.qs === 'object') return Object.keys(options.qs);
  const raw = String(options.url || options.uri || '');
  const query = raw.split('?')[1];
  if (!query) return [];
  try {
    return [...new URLSearchParams(query).keys()];
  } catch {
    return [];
  }
}

function describe(options = {}) {
  const route = normalize(options.url || options.uri || 'unknown');
  const method = String(options.method || 'GET').toUpperCase();
  const headers = options.headers || {};
  const kind = kindOf(route, method);
  return {
    at: new Date().toISOString(),
    method,
    route,
    kind,
    query: queryKeys(options),
    body: bodyKeys(options.form ?? options.body),
    device: fingerprint(headers['X-IG-Device-ID'] || headers['x-ig-device-id']),
  };
}

function errorText(err) {
  const body = err?.response?.body;
  const detail = body?.message || body?.error_type || body?.error || err?.message || String(err || '');
  return String(detail).slice(0, 120);
}

// --- storage -----------------------------------------------------------------

function mergeRoute(into, event) {
  const key = `${event.method} ${event.route}`;
  const row = into[key] || {
    method: event.method,
    route: event.route,
    kind: event.kind,
    count: 0,
    ok: 0,
    fail: 0,
    avgMs: 0,
    lastStatus: null,
    lastError: null,
    lastAt: null,
  };
  row.count += 1;
  if (event.ok) row.ok += 1;
  else row.fail += 1;
  row.avgMs = Math.round(row.avgMs + ((event.ms || 0) - row.avgMs) / row.count);
  row.lastStatus = event.status;
  row.lastError = event.error || null;
  row.lastAt = event.at;
  row.kind = event.kind;
  into[key] = row;
  return row;
}

function record(event) {
  memory.events.push(event);
  mergeRoute(memory.routes, event);
  scheduleFlush();
}

function scheduleFlush() {
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => {
      try {
        flush();
      } catch {
        /* nothing useful can be done while exiting */
      }
    });
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, FLUSH_MS);
  flushTimer.unref?.();
}

function flush() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!memory.events.length && !Object.keys(memory.routes).length) return;

  const diskEvents = readJson(TRACE, { events: [] }).events || [];
  const events = [...diskEvents, ...memory.events].slice(-RING);
  writeJson(TRACE, { events, updatedAt: new Date().toISOString() });

  const diskRoutes = readJson(ROUTES, { routes: {} }).routes || {};
  for (const [key, row] of Object.entries(memory.routes)) {
    const before = diskRoutes[key];
    if (!before) {
      diskRoutes[key] = row;
      continue;
    }
    const total = before.count + row.count;
    diskRoutes[key] = {
      ...row,
      count: total,
      ok: before.ok + row.ok,
      fail: before.fail + row.fail,
      avgMs: Math.round((before.avgMs * before.count + row.avgMs * row.count) / total),
      lastStatus: row.lastStatus,
      lastError: row.lastError,
      lastAt: row.lastAt,
    };
  }
  writeJson(ROUTES, { routes: diskRoutes, updatedAt: new Date().toISOString() });

  memory = { events: [], routes: {} };
}

// --- the seam ----------------------------------------------------------------

// Wraps request.send once per client. Returning the same client makes this safe
// to call from buildClient() for every command.
function attach(ig) {
  const request = ig?.request;
  if (!request?.send || request.__instaTrace) return ig;

  const original = request.send;
  request.send = async function traced(options, onlyCheckHttpStatus) {
    const event = describe(options);
    await pacing.wait(event.kind).catch(() => {});
    const started = Date.now();
    try {
      const response = await original.call(request, options, onlyCheckHttpStatus);
      event.status = response?.statusCode || 200;
      event.ms = Date.now() - started;
      event.ok = true;
      record(event);
      pacing.observe(event.kind, event.status, '');
      return response;
    } catch (err) {
      event.status = err?.response?.statusCode || 0;
      event.ms = Date.now() - started;
      event.ok = false;
      event.error = errorText(err);
      record(event);
      pacing.observe(event.kind, event.status, event.error);
      throw err;
    }
  };
  request.__instaTrace = true;
  return ig;
}

// --- reading -----------------------------------------------------------------

function summary() {
  const disk = readJson(ROUTES, { routes: {} }).routes || {};
  const merged = { ...disk };
  for (const [key, row] of Object.entries(memory.routes)) {
    const before = merged[key];
    if (!before) {
      merged[key] = row;
      continue;
    }
    const total = before.count + row.count;
    merged[key] = {
      ...row,
      count: total,
      ok: before.ok + row.ok,
      fail: before.fail + row.fail,
      avgMs: Math.round((before.avgMs * before.count + row.avgMs * row.count) / total),
    };
  }
  return Object.values(merged).sort((a, b) => b.count - a.count || a.route.localeCompare(b.route));
}

function recent(limit = 20, { errorsOnly = false } = {}) {
  const disk = readJson(TRACE, { events: [] }).events || [];
  const rows = [...disk, ...memory.events].filter((row) => !errorsOnly || !row.ok);
  return rows.slice(-Math.max(0, Number(limit) || 0));
}

function clear() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  memory = { events: [], routes: {} };
  writeJson(TRACE, { events: [], updatedAt: new Date().toISOString() });
  writeJson(ROUTES, { routes: {}, updatedAt: new Date().toISOString() });
  pacing.reset();
}

function print({ limit = 0, errorsOnly = false } = {}) {
  const routes = summary();
  if (isJson()) {
    return { routes, recent: limit ? recent(limit, { errorsOnly }) : [] };
  }
  if (!routes.length) {
    say.info('nothing recorded yet — run any command, then: insta trace');
    return null;
  }
  table(routes, [
    { label: 'METHOD', value: (row) => row.method },
    { label: 'ROUTE', value: (row) => row.route },
    { label: 'CLASS', value: (row) => row.kind },
    { label: 'CALLS', value: (row) => row.count },
    { label: 'OK', value: (row) => row.ok },
    { label: 'FAIL', value: (row) => row.fail },
    { label: 'AVG MS', value: (row) => row.avgMs },
    { label: 'LAST', value: (row) => (row.lastError ? `${row.lastStatus} ${row.lastError}`.slice(0, 46) : row.lastStatus) },
  ]);

  if (limit) {
    const events = recent(limit, { errorsOnly });
    if (events.length) {
      say.head(`last ${events.length} call(s)`);
      table(events, [
        { label: 'TIME', value: (row) => row.at.slice(11, 19) },
        { label: 'METHOD', value: (row) => row.method },
        { label: 'ROUTE', value: (row) => row.route },
        { label: 'STATUS', value: (row) => row.status },
        { label: 'MS', value: (row) => row.ms },
        { label: 'DETAIL', value: (row) => (row.ok ? (row.body || []).join(',') : row.error) },
      ]);
    }
  }
  return null;
}

module.exports = {
  TRACE,
  ROUTES,
  attach,
  describe,
  normalize,
  kindOf,
  bodyKeys,
  record,
  flush,
  summary,
  recent,
  clear,
  print,
};
