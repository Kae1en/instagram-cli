'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { CookieJar } = require('tough-cookie');

const { PATHS, ensureDirs } = require('./config');
const { say, paint, sleep } = require('./util');

const LOGIN_URL = 'https://www.instagram.com/accounts/login/';
const WEB_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const APP_ID = '936619743392459';
const COOKIE_WAIT_MS = 5 * 60 * 1000;
const POLL_MS = 1500;

const LINUX_BINARIES = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'microsoft-edge',
  'brave-browser',
  'brave',
];

const MAC_BINARIES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const WIN_BINARIES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

// Termux ships chromium as chromium-browser; PATH resolution covers plain `chromium`.
const TERMUX_BINARIES = [
  '/data/data/com.termux/files/usr/bin/chromium-browser',
  '/data/data/com.termux/files/usr/bin/chromium',
];

function which(binary) {
  if (path.isAbsolute(binary)) return fs.existsSync(binary) ? binary : null;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, binary);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function findChrome() {
  if (process.env.CHROME_PATH) {
    const found = which(process.env.CHROME_PATH);
    if (found) return found;
  }
  const list =
    process.platform === 'android'
      ? [...TERMUX_BINARIES, ...LINUX_BINARIES]
      : process.platform === 'darwin'
        ? [...MAC_BINARIES, ...LINUX_BINARIES]
        : process.platform === 'win32'
          ? [...WIN_BINARIES]
          : [...LINUX_BINARIES];
  for (const binary of list) {
    const found = which(binary);
    if (found) return found;
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForEndpoint(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  return false;
}

function launchChrome(binary, port) {
  ensureDirs();
  const profile = path.join(PATHS.root, 'browser-profile');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,MediaRouter',
    '--window-size=460,900',
    'about:blank',
  ];
  if (process.platform === 'android' || process.getuid?.() === 0) {
    args.unshift('--no-sandbox', '--disable-dev-shm-usage');
  }

  const child = spawn(binary, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

function isInstagramCookie(cookie) {
  return /(^|\.)instagram\.com$/i.test(String(cookie.domain || ''));
}

function pickSessionCookies(cookies) {
  const names = new Set([
    'sessionid',
    'ds_user_id',
    'csrftoken',
    'mid',
    'ig_did',
    'rur',
    'datr',
    'ig_nrcb',
    'wd',
  ]);
  return cookies.filter((cookie) => isInstagramCookie(cookie) && names.has(cookie.name));
}

async function readCookies(page) {
  const client = await page.createCDPSession();
  try {
    const { cookies } = await client.send('Network.getAllCookies');
    return cookies;
  } finally {
    await client.detach().catch(() => {});
  }
}

async function waitForLogin(page, { timeoutMs = COOKIE_WAIT_MS, quiet = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastNotice = 0;
  while (Date.now() < deadline) {
    const cookies = await readCookies(page).catch(() => []);
    const sessionid = cookies.find((cookie) => cookie.name === 'sessionid' && cookie.value);
    const userId = cookies.find((cookie) => cookie.name === 'ds_user_id' && cookie.value);
    if (sessionid && userId) {
      // Instagram writes the last cookies a beat after the redirect to the feed.
      await sleep(1500);
      return pickSessionCookies(await readCookies(page).catch(() => cookies));
    }
    if (!quiet && Date.now() - lastNotice > 15000) {
      lastNotice = Date.now();
      say.dim('still waiting for the login to finish in the browser…');
    }
    await sleep(POLL_MS);
  }
  throw new Error('timed out waiting for a login in the browser');
}

// Launches a private chrome profile, lets the human log in, harvests the cookies.
async function loginWithBrowser({ keepOpen = false, timeoutMs = COOKIE_WAIT_MS } = {}) {
  const binary = findChrome();
  if (!binary) {
    throw new Error(
      'no chrome/chromium found — install one (termux: pkg install chromium) or set CHROME_PATH, or use: insta login --sessionid <id>',
    );
  }
  const puppeteer = require('puppeteer-core');
  const port = await freePort();
  say.info(`launching ${path.basename(binary)} on debug port ${port}`);
  const child = launchChrome(binary, port);

  const ready = await waitForEndpoint(port);
  if (!ready) {
    try {
      process.kill(child.pid);
    } catch {
      /* already gone */
    }
    throw new Error('chrome started but never opened the debug port');
  }

  const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
  try {
    const page = await browser.newPage();
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.bringToFront().catch(() => {});
    say.head('log in in the window that just opened');
    say.dim('password, 2FA, checkpoint — anything instagram asks. the cli never sees the password.');
    const cookies = await waitForLogin(page, { timeoutMs });
    return { cookies, browser, page, port, keepOpen };
  } finally {
    if (!keepOpen) {
      await browser.close().catch(() => {});
      try {
        process.kill(child.pid);
      } catch {
        /* already gone */
      }
    }
  }
}

// Uses a browser the user already started with --remote-debugging-port.
async function loginWithAttachedBrowser({ port = 9222, timeoutMs = COOKIE_WAIT_MS } = {}) {
  const puppeteer = require('puppeteer-core');
  const ready = await waitForEndpoint(port, 4000);
  if (!ready) {
    throw new Error(
      `nothing listening on 127.0.0.1:${port} — start chrome with --remote-debugging-port=${port} then retry`,
    );
  }
  const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
  try {
    const pages = await browser.pages();
    let page = pages[0];
    if (!page) page = await browser.newPage();
    const existing = pickSessionCookies(await readCookies(page).catch(() => []));
    if (existing.some((cookie) => cookie.name === 'sessionid')) {
      return { cookies: existing, browser, page, port, attached: true };
    }
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    say.head('log in in that browser tab');
    const cookies = await waitForLogin(page, { timeoutMs });
    return { cookies, browser, page, port, attached: true };
  } finally {
    await browser.disconnect().catch(() => {});
  }
}

function parseCookieHeader(header) {
  return String(header)
    .split(';')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const index = pair.indexOf('=');
      if (index === -1) throw new Error(`bad cookie pair: ${pair}`);
      return { name: pair.slice(0, index).trim(), value: pair.slice(index + 1).trim(), domain: '.instagram.com' };
    });
}

// Cookies -> tough-cookie jar -> instagram client state. No password touched.
async function applyCookies(ig, cookies) {
  const jar = new CookieJar();
  for (const cookie of cookies) {
    const domain = cookie.domain?.startsWith('.') ? cookie.domain : `.${cookie.domain || 'instagram.com'}`;
    const line = [`${cookie.name}=${cookie.value}`, `Domain=${domain}`, 'Path=/'];
    if (cookie.secure) line.push('Secure');
    await new Promise((resolve, reject) => {
      jar.setCookie(line.join('; '), 'https://www.instagram.com', (err) => (err ? reject(err) : resolve()));
    });
  }

  const serialized = await new Promise((resolve, reject) => {
    jar.serialize((err, data) => (err ? reject(err) : resolve(data)));
  });
  const payload = typeof serialized === 'string' ? serialized : JSON.stringify(serialized);
  await ig.state.deserializeCookieJar(payload);

  const userId = ig.state.cookieUserId;
  if (!userId) throw new Error('cookies do not contain ds_user_id — did the login finish?');
  return { userId, cookies: cookies.length };
}

// sessionid alone is enough: pulls csrftoken from the homepage and the pk from
// the web current_user endpoint, so --sessionid needs one value, not three.
async function resolveSessionid(sessionid) {
  if (!sessionid) throw new Error('sessionid required');
  const headers = { cookie: `sessionid=${sessionid}`, 'user-agent': WEB_UA };

  const home = await fetch('https://www.instagram.com/', { headers });
  let csrf = null;
  for (const line of home.headers.getSetCookie?.() || []) {
    const match = line.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (match) csrf = match[1];
  }
  if (!csrf) {
    const body = await home.text();
    const match = body.match(/csrf_token\s*:\s*"([^"]+)"/);
    if (match) csrf = match[1];
  }

  const me = await fetch('https://www.instagram.com/api/v1/accounts/current_user/?edit=true', {
    headers: {
      cookie: `sessionid=${sessionid}${csrf ? `; csrftoken=${csrf}` : ''}`,
      'x-csrftoken': csrf || '',
      'x-ig-app-id': APP_ID,
      'user-agent': WEB_UA,
    },
  });
  if (!me.ok) throw new Error(`sessionid rejected by instagram (${me.status})`);
  const payload = await me.json().catch(() => ({}));
  const user = payload.user || {};
  if (!user.pk) throw new Error('sessionid rejected — instagram returned no user');
  return { userId: String(user.pk), username: user.username, csrf, fullName: user.full_name };
}

function sessionidCookies(sessionid, extra = {}) {
  const cookies = [{ name: 'sessionid', value: sessionid, domain: '.instagram.com', secure: true }];
  for (const [name, value] of Object.entries(extra)) {
    if (value) cookies.push({ name, value: String(value), domain: '.instagram.com', secure: true });
  }
  return cookies;
}

function describeCookies(cookies) {
  const found = cookies.map((cookie) => cookie.name).sort();
  return found.length ? found.join(', ') : 'none';
}

module.exports = {
  LOGIN_URL,
  findChrome,
  freePort,
  launchChrome,
  readCookies,
  waitForLogin,
  loginWithBrowser,
  loginWithAttachedBrowser,
  parseCookieHeader,
  resolveSessionid,
  applyCookies,
  sessionidCookies,
  describeCookies,
  pickSessionCookies,
};
