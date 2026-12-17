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
  if (process.platform === 'android') {
    // Termux has no display for a windowed browser; headless=new still exposes the
    // DevTools port, so puppeteer can drive the same login page.
    args.unshift('--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage');
  } else if (process.getuid?.() === 0) {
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

const TWO_FACTOR_SELECTORS = [
  'input[name="verificationCode"]',
  'input[name="security_code"]',
  'input[autocomplete="one-time-code"]',
  'input[aria-label*="code" i]',
];

const CHECKPOINT_HINT =
  'instagram wants a checkpoint. finish it in the browser window (code from email/sms, "this was me") — waiting.';

// Polls cookies, but also drives 2FA: when the code field shows up the terminal
// asks for the code and types it into the page. Checkpoints are left to the human
// in the same window; nothing is retried blind.
async function waitForLogin(page, { timeoutMs = COOKIE_WAIT_MS, quiet = false, askCode = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastNotice = 0;
  let codeRequested = false;
  let checkpointAnnounced = false;

  while (Date.now() < deadline) {
    const cookies = await readCookies(page).catch(() => []);
    const sessionid = cookies.find((cookie) => cookie.name === 'sessionid' && cookie.value);
    const userId = cookies.find((cookie) => cookie.name === 'ds_user_id' && cookie.value);
    if (sessionid && userId) {
      // Instagram writes the last cookies a beat after the redirect to the feed.
      await sleep(1500);
      return pickSessionCookies(await readCookies(page).catch(() => cookies));
    }

    const url = page.url?.() || '';

    if (!checkpointAnnounced && /checkpoint|challenge/i.test(url)) {
      checkpointAnnounced = true;
      say.warn(CHECKPOINT_HINT);
    }

    if (askCode && !codeRequested) {
      const field = await findFirst(page, TWO_FACTOR_SELECTORS);
      if (field) {
        codeRequested = true;
        say.head('2FA required');
        const code = await askCode().catch(() => null);
        if (code) {
          await page.click(field).catch(() => {});
          await page.type(field, String(code).trim(), { delay: 40 }).catch(() => {});
          await submitForm(page);
          say.dim('code submitted — waiting for the session');
        }
      }
    }

    if (!quiet && Date.now() - lastNotice > 20000) {
      lastNotice = Date.now();
      say.dim('still waiting for the login to finish in the browser…');
    }
    await sleep(POLL_MS);
  }
  throw new Error('timed out waiting for a login in the browser');
}

async function findFirst(page, selectors) {
  for (const selector of selectors) {
    const handle = await page.$(selector).catch(() => null);
    if (handle) {
      const visible = await handle.isVisible?.().catch(() => true);
      if (visible !== false) return selector;
    }
  }
  return null;
}

async function submitForm(page) {
  const selectors = [
    'button[type="submit"]',
    'div[role="button"][tabindex="0"]',
    'button:not([disabled])',
  ];
  for (const selector of selectors) {
    const buttons = await page.$$(selector).catch(() => []);
    for (const button of buttons) {
      const text = (await button.evaluate((el) => el.textContent || '').catch(() => '')).toLowerCase();
      const visible = await button.isVisible?.().catch(() => true);
      if (visible === false) continue;
      if (!text || /log ?in|next|confirm|continue|submit|verify/.test(text)) {
        await button.click().catch(() => {});
        return true;
      }
    }
  }
  await page.keyboard.press('Enter').catch(() => {});
  return false;
}

// Launches a private chrome profile, lets the human log in, harvests the cookies.
async function loginWithBrowser({ keepOpen = false, timeoutMs = COOKIE_WAIT_MS, identifier, password, askCode } = {}) {
  const binary = findChrome();
  if (!binary) {
    throw new Error(
      'no chrome/chromium found — install one (termux: pkg install chromium) or set CHROME_PATH; the CLI will try the web login instead',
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
    await ensureLoginForm(page);

    const filled = await fillLogin(page, { identifier, password });
    if (filled.includes('password')) {
      say.ok(`submitted ${identifier} with the password — no typing needed`);
    } else if (filled.includes('username')) {
      say.dim(`filled in ${identifier} — type the password in that window`);
    } else {
      say.head('log in in the window that just opened');
    }
    if (!password) say.dim('password, 2FA, checkpoint — anything instagram asks.');
    const cookies = await waitForLogin(page, { timeoutMs, askCode });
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
async function loginWithAttachedBrowser({ port = 9222, timeoutMs = COOKIE_WAIT_MS, identifier, password, askCode } = {}) {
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
    await ensureLoginForm(page);
    const filled = await fillLogin(page, { identifier, password });
    if (!filled.length) say.head('log in in that browser tab');
    const cookies = await waitForLogin(page, { timeoutMs, askCode });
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


// A tiny web session for the logged-out endpoints (password recovery, lookups):
// grab the home page for cookies and csrftoken, then POST form bodies with the
// header set instagram.com expects from its own front-end.
async function createWebSession({ fetchImpl = fetch, userAgent = WEB_UA, home = LOGIN_URL } = {}) {
  const first = await fetchImpl(home, { headers: { 'user-agent': userAgent } });
  let cookies = extractSetCookies(first.headers);
  let csrf = cookies.find((cookie) => cookie.name === 'csrftoken')?.value || '';

  const cookieHeader = () => cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  const absorb = (incoming) => {
    for (const cookie of incoming) {
      const index = cookies.findIndex((existing) => existing.name === cookie.name);
      if (index === -1) cookies.push(cookie);
      else cookies[index] = cookie;
    }
    csrf = cookies.find((cookie) => cookie.name === 'csrftoken')?.value || csrf;
  };

  const headers = () => ({
    'user-agent': userAgent,
    'content-type': 'application/x-www-form-urlencoded',
    'x-csrftoken': csrf,
    'x-ig-app-id': APP_ID,
    'x-ig-www-claim': '0',
    'x-asbd-id': '129477',
    'x-requested-with': 'XMLHttpRequest',
    'x-instagram-ajax': '1',
    referer: 'https://www.instagram.com/accounts/login/',
    origin: 'https://www.instagram.com',
    cookie: cookieHeader(),
  });

  const read = async (response) => {
    absorb(extractSetCookies(response.headers));
    const text = await response.text().catch(() => '');
    let body = {};
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 2000) };
    }
    return { status: response.status, body, cookies: extractSetCookies(response.headers) };
  };

  return {
    get csrf() {
      return csrf;
    },
    get cookies() {
      return cookies;
    },
    cookieHeader,
    absorb,
    headers,
    async post(path, form = {}) {
      const response = await fetchImpl(`https://www.instagram.com${path}`, {
        method: 'POST',
        headers: headers(),
        body: new URLSearchParams(form).toString(),
      });
      return read(response);
    },
    async get(path) {
      const response = await fetchImpl(`https://www.instagram.com${path}`, { headers: headers() });
      return read(response);
    },
  };
}

function encPassword(password, at = Date.now()) {
  // instagram's web login expects the browser envelope, and the password inside it
  // is base64 — sending it raw is what makes the endpoint answer "login rejected".
  const stamp = Math.floor(at / 1000);
  const encoded = Buffer.from(String(password), 'utf8').toString('base64');
  return `#PWD_INSTAGRAM_BROWSER:0:${stamp}:${encoded}`;
}

// Turns instagram's refusal into the next thing to type, instead of "login rejected".
function loginFailure({ status = 0, body = {} } = {}) {
  const message = String(body.message || '');
  const type = String(body.error_type || '');
  const text = `${message} ${type}`.trim();

  if (body.checkpoint_url || /challenge|checkpoint/i.test(text)) {
    return new Error(
      `checkpoint required${body.checkpoint_url ? ` — open ${body.checkpoint_url} in the app` : ''} — ` +
        'clear it in the Instagram app, or log in with: insta login --sessionid <id>',
    );
  }
  if (status === 429 || /rate.?limit|too many requests|please wait/i.test(text)) {
    return new Error(
      'instagram rate limited the login — wait a few minutes and retry, or use: insta login --sessionid <id>',
    );
  }
  if (/bad_password|password/i.test(text)) {
    return new Error(
      'instagram says the password is wrong — check it and retry, or log in with: insta login --sessionid <id>',
    );
  }
  if (/invalid_user|not found|no user|unsupported_user/i.test(text)) {
    return new Error(
      'instagram does not know that handle/email — try the exact handle, or log in with: insta login --sessionid <id>',
    );
  }
  if (/spam|feedback_required|sentry|action_blocked/i.test(text)) {
    return new Error(
      'instagram flagged this login as automation — do it once in the app (or a browser), then: insta login --sessionid <id>',
    );
  }
  if (/two_factor/i.test(text) && !body.two_factor_required) {
    return new Error('2FA is on for this account — rerun and enter the code, or use: insta login --browser');
  }
  const reason = message || type || `http ${status}`;
  return new Error(
    `instagram rejected the login (${reason}) — try: insta login --browser, or insta login --sessionid <id>`,
  );
}

function parseSetCookie(line) {
  const [pair, ...attrs] = String(line).split(';');
  const index = pair.indexOf('=');
  if (index === -1) return null;
  const cookie = { name: pair.slice(0, index).trim(), value: pair.slice(index + 1).trim(), domain: '.instagram.com' };
  for (const attr of attrs) {
    const [key, ...rest] = attr.trim().split('=');
    const value = rest.join('=');
    if (/^domain$/i.test(key) && value) cookie.domain = value.startsWith('.') ? value : `.${value}`;
    if (/^secure$/i.test(key)) cookie.secure = true;
  }
  return cookie.name ? cookie : null;
}

function extractSetCookies(headers) {
  const lines = headers.getSetCookie?.() || [];
  return lines.map(parseSetCookie).filter(Boolean);
}

async function webLogin({ identifier, password, onTwoFactor }) {
  if (!identifier || !password) throw new Error('username/email and password required');

  const headers = { 'user-agent': WEB_UA };
  const home = await fetch('https://www.instagram.com/accounts/login/', { headers });
  const homeCookies = extractSetCookies(home.headers);
  const cookieHeader = homeCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  const csrf = homeCookies.find((cookie) => cookie.name === 'csrftoken')?.value || '';

  const baseHeaders = {
    'user-agent': WEB_UA,
    'content-type': 'application/x-www-form-urlencoded',
    'x-csrftoken': csrf,
    'x-ig-app-id': APP_ID,
    'x-ig-www-claim': '0',
    'x-asbd-id': '129477',
    'x-requested-with': 'XMLHttpRequest',
    'x-instagram-ajax': '1',
    referer: 'https://www.instagram.com/accounts/login/',
    origin: 'https://www.instagram.com',
    cookie: cookieHeader,
  };

  const post = async (url, form) => {
    const response = await fetch(`https://www.instagram.com${url}`, {
      method: 'POST',
      headers: baseHeaders,
      body: new URLSearchParams(form).toString(),
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body, cookies: extractSetCookies(response.headers) };
  };

  const attempt = await post('/api/v1/web/accounts/login/ajax/', {
    username: identifier,
    enc_password: encPassword(password),
    queryParams: '{}',
    optIntoOneTap: 'false',
    stopDeletionNonce: '',
    trustedDeviceRecords: '[]',
    _csrftoken: csrf,
  });

  const body = attempt.body || {};
  if (body.two_factor_required) {
    const info = body.two_factor_info || {};
    const identifierToken = info.two_factor_identifier;
    if (!identifierToken) throw new Error('2FA required but no identifier returned');
    const code = onTwoFactor ? await onTwoFactor(info) : null;
    if (!code) throw new Error('2FA code required — rerun with a terminal or use --browser');
    const second = await post('/api/v1/web/accounts/two_factor_login/ajax/', {
      username: info.username || identifier,
      verification_code: code,
      two_factor_identifier: identifierToken,
      trust_this_device: '1',
      _csrftoken: csrf,
    });
    if (!second.body?.authenticated && !second.body?.logged_in_user) {
      throw loginFailure({ status: second.status, body: second.body });
    }
    return {
      cookies: [...homeCookies, ...attempt.cookies, ...second.cookies],
      user: second.body.logged_in_user || attempt.body.logged_in_user || { username: identifier },
    };
  }

  if (body.checkpoint_url || body.message === 'challenge_required') {
    throw loginFailure({ status: attempt.status, body });
  }
  if (body.authenticated && (body.user || body.logged_in_user)) {
    return {
      cookies: [...homeCookies, ...attempt.cookies],
      user: body.logged_in_user || body.user || { username: identifier },
    };
  }

  throw loginFailure({ status: attempt.status, body });
}

// Fills handle/email and password, then submits. Returns which fields it filled.
async function fillLogin(page, { identifier, password } = {}) {
  const filled = [];
  if (identifier) {
    const userField = await findFirst(page, [
      'input[name="username"]',
      'input[name="email"]',
      'input[aria-label*="username" i]',
      'input[aria-label*="email" i]',
      'input[type="text"]',
    ]);
    if (userField) {
      await page.click(userField).catch(() => {});
      await page.type(userField, identifier, { delay: 35 }).catch(() => {});
      filled.push('username');
    }
  }
  if (password) {
    const passField = await findFirst(page, ['input[name="password"]', 'input[type="password"]']);
    if (passField) {
      await page.click(passField).catch(() => {});
      await page.type(passField, password, { delay: 35 }).catch(() => {});
      filled.push('password');
    }
  }
  if (filled.length === 2) {
    await sleep(400);
    await submitForm(page);
  }
  return filled;
}

// Login page can render as a modal on the feed; click through if the form is absent.
async function ensureLoginForm(page) {
  if (await findFirst(page, ['input[name="username"]', 'input[name="password"]'])) return true;
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(1200);
  if (await findFirst(page, ['input[name="username"]', 'input[name="password"]'])) return true;
  for (const selector of ['a[href*="login"]', 'button']) {
    const elements = await page.$$(selector).catch(() => []);
    for (const element of elements) {
      const text = (await element.evaluate((el) => el.textContent || '').catch(() => '')).toLowerCase();
      if (/log ?in|sign ?in/.test(text)) {
        await element.click().catch(() => {});
        await sleep(1500);
        if (await findFirst(page, ['input[name="username"]', 'input[name="password"]'])) return true;
      }
    }
  }
  return false;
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
  fillLogin,
  ensureLoginForm,
  submitForm,
  loginWithBrowser,
  loginWithAttachedBrowser,
  parseCookieHeader,
  encPassword,
  loginFailure,
  createWebSession,
  extractSetCookies,
  webLogin,
  resolveSessionid,
  applyCookies,
  sessionidCookies,
  describeCookies,
  pickSessionCookies,
};
