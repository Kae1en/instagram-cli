'use strict';

const fs = require('fs');
const path = require('path');
const { PATHS, ensureDirs } = require('./config');

const COLORS = {
  reset: '\u001b[0m',
  dim: '\u001b[2m',
  bold: '\u001b[1m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  magenta: '\u001b[35m',
  cyan: '\u001b[36m',
};

let jsonMode = false;
let dryRun = false;

function setJsonMode(value) {
  jsonMode = value;
}
function setDryRun(value) {
  dryRun = value;
}
function isJson() {
  return jsonMode;
}
function isDryRun() {
  return dryRun;
}

function paint(color, text) {
  if (process.env.NO_COLOR || !process.stdout.isTTY) return String(text);
  return `${COLORS[color]}${text}${COLORS.reset}`;
}

function out(data) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(data)}\n`);
    return;
  }
  if (typeof data === 'string') process.stdout.write(`${data}\n`);
  else process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function log(...parts) {
  if (jsonMode) return;
  process.stdout.write(`${parts.join(' ')}\n`);
}

const say = {
  info: (...p) => log(paint('cyan', '·'), ...p),
  ok: (...p) => log(paint('green', '✓'), ...p),
  warn: (...p) => log(paint('yellow', '!'), ...p),
  err: (...p) => log(paint('red', '✗'), ...p),
  dim: (...p) => log(paint('dim', p.join(' '))),
  step: (...p) => log(paint('magenta', '→'), ...p),
  head: (text) => log(paint('bold', text)),
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function jitter(range) {
  const [min, max] = Array.isArray(range) ? range : [range, range];
  return randInt(min, max);
}

async function pace(delays = {}) {
  const min = delays.min ?? 1500;
  const max = delays.max ?? 4500;
  const ms = randInt(min, Math.max(min, max));
  await sleep(ms);
  return ms;
}

// Exchange rate: one write per pace() call. Reads stay fast.
async function withPace(config, fn) {
  await pace(config?.delays);
  return fn();
}

function human(n) {
  const num = Number(n) || 0;
  if (num >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}K`;
  return String(num);
}

function bytes(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = Number(n) || 0;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(i === 0 ? 0 : 1)}${units[i]}`;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function shortcodeToPk(shortcode) {
  let id = 0n;
  for (const ch of shortcode) {
    const index = ALPHABET.indexOf(ch);
    if (index === -1) throw new Error(`invalid shortcode: ${shortcode}`);
    id = id * 64n + BigInt(index);
  }
  return id.toString();
}

function pkToShortcode(pk) {
  let id = BigInt(pk);
  if (id === 0n) return '0';
  let code = '';
  while (id > 0n) {
    code = ALPHABET[Number(id % 64n)] + code;
    id /= 64n;
  }
  return code;
}

// Accepts a pk, a shortcode, or any instagram URL and returns the numeric pk.
function resolveMediaPk(input) {
  if (!input) throw new Error('media id required');
  const raw = String(input).trim();
  if (/^\d+$/.test(raw)) return raw;
  const urlMatch = raw.match(/instagram\.com\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/);
  if (urlMatch) return shortcodeToPk(urlMatch[1]);
  if (/^[A-Za-z0-9_-]{5,15}$/.test(raw)) return shortcodeToPk(raw);
  throw new Error(`cannot resolve media: ${input}`);
}

function mediaShortcode(input) {
  const pk = /^\d+$/.test(String(input).trim()) ? String(input).trim() : resolveMediaPk(input);
  return pkToShortcode(pk);
}

function parseList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(parseList);
  return String(value)
    .split(',')
    .map((s) => s.trim().replace(/^@/, ''))
    .filter(Boolean);
}

function unique(items) {
  return [...new Set(items)];
}

// Local time, minute precision — matches what the user typed into --at.
function formatDate(ts) {
  if (!ts) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ago(ts) {
  const seconds = Math.floor(Date.now() / 1000) - Number(ts || 0);
  if (seconds < 60) return `${Math.max(seconds, 0)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

// Renderer only. Callers own JSON output so nothing prints twice.
function table(rows, columns) {
  if (jsonMode) return;
  const widths = columns.map((col) =>
    Math.max(col.label.length, ...rows.map((row) => String(col.value(row) ?? '').length)),
  );
  log(columns.map((col, i) => paint('bold', col.label.padEnd(widths[i]))).join('  '));
  log(columns.map((_, i) => '─'.repeat(widths[i])).join('  '));
  for (const row of rows) {
    log(columns.map((col, i) => String(col.value(row) ?? '').padEnd(widths[i])).join('  '));
  }
}

function ensureFile(file) {
  if (!fs.existsSync(file)) throw new Error(`no such file: ${file}`);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`not a file: ${file}`);
  return stat;
}

function readLines(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^@/, ''))
    .filter((line) => line && !line.startsWith('#'));
}

async function download(url, dest, headers = {}) {
  ensureDirs();
  const response = await fetch(url, {
    headers: {
      'user-agent':
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
      ...headers,
    },
  });
  if (!response.ok) throw new Error(`download failed ${response.status} ${url}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buffer);
  return { path: dest, size: buffer.length };
}

function guessExt(url) {
  const clean = String(url).split('?')[0];
  const match = clean.match(/\.(jpg|jpeg|png|webp|mp4|mov|webm)$/i);
  return match ? `.${match[1].toLowerCase()}` : '';
}

function formatError(err) {
  const message = err?.message || String(err);
  if (jsonMode) {
    process.stderr.write(`${JSON.stringify({ error: message, name: err?.name })}\n`);
    return;
  }
  say.err(paint('red', message));
  if (process.env.DEBUG) process.stderr.write(`${err?.stack || ''}\n`);
}

function chunk(items, size) {
  const outChunks = [];
  for (let i = 0; i < items.length; i += size) outChunks.push(items.slice(i, i + size));
  return outChunks;
}

function csvEscape(value) {
  const text = String(value ?? '').replace(/"/g, '""');
  return `"${text}"`;
}

module.exports = {
  PATHS,
  paint,
  out,
  log,
  say,
  sleep,
  randInt,
  jitter,
  pace,
  withPace,
  human,
  bytes,
  shortcodeToPk,
  pkToShortcode,
  resolveMediaPk,
  mediaShortcode,
  parseList,
  unique,
  formatDate,
  ago,
  table,
  ensureFile,
  readLines,
  download,
  guessExt,
  formatError,
  chunk,
  csvEscape,
  isJson,
  isDryRun,
  setJsonMode,
  setDryRun,
};
