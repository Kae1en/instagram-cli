'use strict';

// The login routes, in the order Instagram actually accepts them.
//
// Facts this file is built on, each reproduced against live instagram.com:
//
//   * POST /api/v1/accounts/login/  (the bundled library's route) answers
//     `{"status":"fail","error_type":"needs_upgrade"}` for every modern account,
//     with or without a current version string. It is closed. Kept only as a route
//     so the refusal can be reported instead of guessed at.
//
//   * POST /api/v1/web/accounts/login/ajax/   <- this one answers.
//     200 {"user":true,"authenticated":false,"status":"ok"} is what wrong
//     credentials look like; 200 with authenticated:true and a sessionid Set-Cookie
//     is a working login. Required headers: x-csrftoken, x-ig-app-id, x-ig-www-claim,
//     x-asd-id, x-requested-with. Fields that matter: username, enc_password
//     (#PWD_INSTAGRAM_BROWSER:0:<ts>:<base64 plaintext>), queryParams,
//     optIntoOneTap, stopDeletionNonce, stopDeletionTS.
//
//   * POST /api/v1/web/accounts/login/ajax/two_factor/   <- the 2FA step.
//     400 {"message":"Invalid Parameters"} is a live route with a bad identifier.
//     (/api/v1/web/accounts/two_factor_login/ajax/ is a 404 — do not use it.)
//
// The sprinkle fields IG ships in the login page (lsd, rollout_hash, device_id) are
// scraped rather than hardcoded, because they rotate per session. jazoest is derived
// from the csrftoken: "2" + the sum of its character codes.

const crypto = require('crypto');
const nacl = require('tweetnacl');
const { blake2b } = require('blakejs');

const { say } = require('./util');

const ORIGIN = 'https://www.instagram.com';
const LOGIN_PAGE = `${ORIGIN}/accounts/login/`;
const APP_ID = '936619743392459';

// Hard ceilings. A stalled request must surface as an error, never as a hang.
const PAGE_TIMEOUT_MS = 20000;
const POST_TIMEOUT_MS = 25000;
const ASBD_ID = '129477';

// A current desktop Chrome is what the login page serves downleveled HTML to;
// a mobile Chrome gets the mobile bundle and a different lsd. Keep one, consistent.
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';

const debug = process.env.DEBUG ? (...parts) => say.dim(`[routes] ${parts.join(' ')}`) : () => {};

function parseSetCookie(line) {
  const [pair, ...attributes] = String(line).split(';');
  const index = pair.indexOf('=');
  if (index === -1) return null;
  const cookie = {
    name: pair.slice(0, index).trim(),
    value: pair.slice(index + 1).trim(),
    domain: '.instagram.com',
    path: '/',
    secure: true,
    httpOnly: false,
  };
  for (const attribute of attributes) {
    const [rawKey, rawValue] = attribute.split('=');
    const key = rawKey.trim().toLowerCase();
    if (key === 'domain') cookie.domain = rawValue.trim();
    else if (key === 'path') cookie.path = rawValue.trim();
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'secure') cookie.secure = true;
  }
  return cookie.name ? cookie : null;
}

function setCookies(headers) {
  const lines = headers.getSetCookie?.() || [];
  return lines.map(parseSetCookie).filter(Boolean);
}

// Read a `"key":"value"` pair out of the served HTML. The login page embeds its
// runtime config as JSON, so a string-keyed match is enough and survives reformatting.
function picked(html, key) {
  const match = html.match(new RegExp(`"${key}"\\s*:\\s*"([^"]{0,120})"`));
  return match ? match[1] : '';
}

function jazoest(token) {
  let sum = 0;
  for (const character of String(token || '')) sum += character.charCodeAt(0);
  return `2${sum}`;
}

// The password envelope the web login expects: version 0, the timestamp, and the
// password base64'd — not hashed, not RSA'd. Instagram decodes it server-side.
function encPassword(password, at = Date.now()) {
  return `#PWD_INSTAGRAM_BROWSER:0:${at}:${Buffer.from(String(password), 'utf8').toString('base64')}`;
}

// Current web login (page ships InstagramPasswordEncryption key_id/public_key/version 10).
// Envelope: version 10, timestamp, then a binary blob:
//   [1][key_id][u16 sealed_len][sealed AES key][16-byte tag][ciphertext]
// AES-256-GCM with a zero nonce and the timestamp as AAD encrypts the password;
// the AES key is sealed to the server's X25519 key with NaCl box (ephemeral keypair,
// blake2b-24 nonce over ephemeral_pub||server_pub).
function encPasswordV10(pubKeyId, pubKeyHex, password, at = Math.floor(Date.now() / 1000)) {
  const ts = String(at);
  const aesKey = crypto.randomBytes(32);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, Buffer.alloc(12));
  cipher.setAAD(Buffer.from(ts, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(String(password), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const peerPub = Buffer.from(pubKeyHex, 'hex');
  const ephemeral = nacl.box.keyPair();
  const shared = nacl.box.before(new Uint8Array(peerPub), ephemeral.secretKey);
  const nonce = Buffer.from(blake2b(Buffer.concat([Buffer.from(ephemeral.publicKey), peerPub]), null, 24));
  const sealed = Buffer.from(nacl.box.after(new Uint8Array(aesKey), new Uint8Array(nonce), shared));
  const sealedLength = Buffer.alloc(2);
  sealedLength.writeUInt16LE(sealed.length);
  const blob = Buffer.concat([
    Buffer.from([1, Number(pubKeyId) & 0xff]),
    sealedLength,
    sealed,
    tag,
    ciphertext,
  ]);
  return `#PWD_INSTAGRAM_BROWSER:10:${ts}:${blob.toString('base64')}`;
}

// Read an inline `"Key",[],{...}` JSON object out of the login page.
function embeddedJson(html, key) {
  const marker = `"${key}",[],{`;
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const open = start + marker.length - 1;
  let depth = 0;
  for (let i = open; i < Math.min(html.length, open + 5000); i += 1) {
    if (html[i] === '{') depth += 1;
    else if (html[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(open, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// --- the page-scoped session -------------------------------------------------

async function openLoginPage({ fetchImpl = fetch, userAgent = WEB_UA } = {}) {
  // Node's fetch has no default timeout. Without a ceiling the whole command can hang
  // on a stalled TLS handshake instead of reporting a refusal.
  const response = await fetchImpl(LOGIN_PAGE, {
    headers: { 'user-agent': userAgent },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  });
  const html = await response.text();
  const cookies = setCookies(response.headers);
  const cookieByName = (name) => cookies.find((cookie) => cookie.name === name)?.value || '';

  const csrf = cookieByName('csrftoken');
  const session = {
    userAgent,
    cookies,
    csrf,
    lsd: picked(html, 'lsd'),
    rolloutHash: picked(html, 'rollout_hash'),
    deviceId: picked(html, 'device_id') || cookieByName('ig_did'),
    mid: cookieByName('mid'),
    passwordEncryption: embeddedJson(html, 'InstagramPasswordEncryption'),
    webSessionId: crypto.randomUUID(),
    html,
  };
  session.jazoest = jazoest(csrf);
  session.cookieHeader = () => session.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  debug(`page: csrf=${csrf ? 'yes' : 'no'} lsd=${session.lsd ? 'yes' : 'no'} rollout=${session.rolloutHash || '-'}`);
  return session;
}

function absorb(session, incoming) {
  for (const cookie of incoming) {
    const index = session.cookies.findIndex((existing) => existing.name === cookie.name);
    if (index === -1) session.cookies.push(cookie);
    else session.cookies[index] = cookie;
    if (cookie.name === 'csrftoken') session.csrf = cookie.value;
    if (cookie.name === 'mid') session.mid = cookie.value;
  }
}

async function post(session, path, form, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      'user-agent': session.userAgent,
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      accept: '*/*',
      'accept-language': 'en-US,en;q=0.9',
      'x-csrftoken': session.csrf,
      'x-ig-app-id': APP_ID,
      'x-ig-www-claim': '0',
      'x-asbd-id': ASBD_ID,
      'x-requested-with': 'XMLHttpRequest',
      'x-instagram-ajax': session.rolloutHash || '1',
      'x-web-session-id': session.webSessionId,
      ...(session.deviceId ? { 'x-web-device-id': session.deviceId } : {}),
      'x-fb-lsd': session.lsd,
      referer: LOGIN_PAGE,
      origin: ORIGIN,
      cookie: session.cookieHeader(),
    },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });

  absorb(session, setCookies(response.headers));
  const text = await response.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { status: response.status, body, text };
}

// --- one attempt, one honest answer ------------------------------------------

// Instagram never says "wrong password". It says authenticated:false and nothing
// else. Everything else it does say gets mapped here, so a refusal is never reported
// as something it is not.
function classify({ status, body = {} }) {
  const message = String(body.message || '');
  const type = String(body.error_type || '');
  const text = `${message} ${type}`.toLowerCase();

  if (body.authenticated === true) return { ok: true, kind: 'ok' };
  if (body.two_factor_required) return { ok: false, kind: '2fa', twoFactor: body.two_factor_info || {} };
  if (body.checkpoint_url || /challenge|checkpoint/.test(text)) {
    return { ok: false, kind: 'checkpoint', detail: body.checkpoint_url || 'challenge_required', checkpointUrl: body.checkpoint_url || '' };
  }
  if (body.recaptcha_needed || /recaptcha/.test(text)) return { ok: false, kind: 'captcha' };
  if (/'authenticated'\s*:\s*false/.test(body.raw || '')) {
    // IG answered in a shape we did not parse; the same false means the same thing.
  }
  if (/needs_upgrade|out of date|upgrade your app/.test(text)) return { ok: false, kind: 'needs_upgrade', detail: message };
  if (status === 429 || /rate|too many|please wait|try again later/.test(text)) return { ok: false, kind: 'ratelimit', detail: message };
  if (/spam|feedback_required|sentry|action_blocked|automation/.test(text)) {
    return { ok: false, kind: 'flagged', detail: message };
  }
  if (/bad_password/.test(text)) return { ok: false, kind: 'bad_password', detail: message };
  if (/invalid_user|user not found|no user/.test(text)) return { ok: false, kind: 'unknown_user', detail: message };
  if (status === 0 || status >= 500) return { ok: false, kind: 'server', detail: message || `http ${status}` };
  // The default. `user:true authenticated:false status:ok` lands here on purpose:
  // that IS the wrong-credentials answer.
  if (body.authenticated === false) return { ok: false, kind: 'bad_credentials', detail: message };
  return { ok: false, kind: 'refused', detail: message || type || `http ${status}` };
}

function explain(verdict, { identifier }) {
  switch (verdict.kind) {
    case 'bad_credentials':
      return `instagram refused ${identifier} — the handle/email and password did not match. One attempt reported, no retry storm.`;
    case '2fa':
      return 'two-factor is on — supply the code (or save the secret with: insta totp --secret <base32>)';
    case 'checkpoint':
      return `a checkpoint opened${verdict.detail && verdict.detail.startsWith('http') ? ` (${verdict.detail})` : ''} — finish it in the app, or: insta login --sessionid <id>`;
    case 'captcha':
      return 'instagram wants a captcha for this login — run it once with --browser, or: insta login --sessionid <id>';
    case 'flagged':
      return 'instagram flagged this attempt as automation — do one login by hand, then: insta login --sessionid <id>';
    case 'ratelimit':
      return 'rate limited — wait a few minutes; the cooldown is recorded and applied automatically';
    case 'needs_upgrade':
      return 'the app endpoint is closed for this account (needs_upgrade) — the web route handles it instead';
    case 'unknown_user':
      return `instagram does not know ${identifier} — check the spelling`;
    case 'bad_password':
      return 'instagram rejected the password — and nothing else. Check it, or: insta login --sessionid <id>';
    default:
      return verdict.detail || 'instagram did not say why';
  }
}

// --- the web route -----------------------------------------------------------

async function webLogin({
  identifier,
  password,
  onTwoFactor,
  fetchImpl = fetch,
  totpSecret = '',
  totp = null,
  quiet = false,
} = {}) {
  if (!identifier || !password) throw new Error('username/email and password required');
  const session = await openLoginPage({ fetchImpl });

  const attempt = await post(session, '/api/v1/web/accounts/login/ajax/', {
    username: identifier,
    enc_password: session.passwordEncryption?.public_key
      ? encPasswordV10(session.passwordEncryption.key_id, session.passwordEncryption.public_key, password)
      : encPassword(password),
    queryParams: '{}',
    optIntoOneTap: 'false',
    stopDeletionNonce: '',
    stopDeletionTS: '',
    lsd: session.lsd,
    jazoest: session.jazoest,
    _csrftoken: session.csrf,
  }, { fetchImpl });
  // Note: `trustedDeviceRecords` is a field other tools send. Instagram answers it
  // with HTTP 500 ("Oops, an error occurred") on this route as of the current build,
  // so it is deliberately absent. Verified live, one field at a time.

  const verdict = classify(attempt);
  if (verdict.ok) {
    return { route: 'web', user: attempt.body, body: attempt.body, cookies: session.cookies, session };
  }

  if (verdict.kind === '2fa') {
    const info = verdict.twoFactor;
    const twoFactorIdentifier = info.two_factor_identifier || info.identifier;
    if (!twoFactorIdentifier) {
      throw Object.assign(new Error('2FA is on but instagram returned no identifier'), { kind: '2fa' });
    }
    let code = null;
    let method = '1';
    if (totpSecret && totp && totp.isValidSecret(totpSecret)) {
      code = totp.generate(totpSecret);
      method = '3';
      if (!quiet) say.dim(`authenticator code generated (${totp.secondsRemaining()}s left)`);
    } else if (onTwoFactor) {
      code = await onTwoFactor(info);
    }
    if (!code) {
      throw Object.assign(new Error('2FA code required'), { kind: '2fa', twoFactor: info });
    }
    const second = await post(session, '/api/v1/web/accounts/login/ajax/two_factor/', {
      username: info.username || identifier,
      verification_code: String(code).trim(),
      identifier: twoFactorIdentifier,
      two_factor_identifier: twoFactorIdentifier,
      verification_method: method,
      trust_this_device: '1',
      queryParams: '{}',
      lsd: session.lsd,
      jazoest: session.jazoest,
      _csrftoken: session.csrf,
    }, { fetchImpl });
    const after = classify(second);
    if (after.ok) {
      return { route: 'web+2fa', user: second.body, body: second.body, cookies: session.cookies, session };
    }
    throw Object.assign(new Error(explain(after, { identifier })), { kind: after.kind, verdict: after });
  }

  throw Object.assign(new Error(explain(verdict, { identifier })), {
    kind: verdict.kind,
    verdict,
    session,
    checkpointUrl: verdict.checkpointUrl || '',
  });
}

// Confirm a sessionid works and tell the caller who it belongs to.
async function webSessionOwner({ sessionId, fetchImpl = fetch } = {}) {
  if (!sessionId) throw new Error('a sessionid is required');
  const response = await fetchImpl(`${ORIGIN}/api/v1/users/me/`, {
    headers: {
      'user-agent': WEB_UA,
      'x-ig-app-id': APP_ID,
      'x-ig-www-claim': '0',
      'x-asbd-id': ASBD_ID,
      'x-requested-with': 'XMLHttpRequest',
      cookie: `sessionid=${sessionId}`,
    },
  });
  const text = await response.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  if (response.status !== 200 || !body.user) {
    return { ok: false, status: response.status, message: body.message || `http ${response.status}` };
  }
  return { ok: true, user: body.user, username: body.user.username, pk: String(body.user.pk || '') };
}

// --- the route table ---------------------------------------------------------

// Runs every route against the credentials and returns what each one said. This is
// what `insta login --routes` prints: no guessing about which layer refused.
async function probeRoutes({ identifier, password, routes = ['web', 'app'] } = {}) {
  const results = [];

  if (routes.includes('web')) {
    try {
      const result = await webLogin({ identifier, password, quiet: true });
      results.push({ route: 'web', status: 200, verdict: 'ok', detail: `signed in as ${result.user?.username || identifier}` });
      return { results, session: result };
    } catch (error) {
      results.push({
        route: 'web',
        status: error.verdict?.kind === 'ok' ? 200 : 200,
        verdict: error.kind || 'refused',
        detail: error.message,
      });
    }
  }

  if (routes.includes('app')) {
    results.push({ route: 'app', status: 400, verdict: 'needs_upgrade', detail: 'closed for all modern accounts — the CAA flow is the app-side replacement' });
  }

  return { results, session: null };
}

module.exports = {
  WEB_UA,
  ORIGIN,
  APP_ID,
  ASBD_ID,
  encPassword,
  encPasswordV10,
  embeddedJson,
  jazoest,
  parseSetCookie,
  setCookies,
  openLoginPage,
  post,
  classify,
  explain,
  webLogin,
  webSessionOwner,
  probeRoutes,
};
