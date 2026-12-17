'use strict';

// Account recovery — the "forgot password" flow, driven end to end from the CLI.
//
// The endpoints here were read off live clients, not guessed:
//
//   1. POST /api/v1/users/lookup/                      who is this email/phone?
//      { q, skip_recovery: 1 } -> user.username, can_email_reset, can_sms_reset,
//      obfuscated_email, corrected_input
//
//   2. POST /api/v1/web/accounts/account_recovery_send_ajax/
//      { email_or_username, recaptcha_challenge_field } -> status, contact_point
//      (legacy host equivalent: /accounts/account_recovery_send_ajax/; the mobile
//       equivalents are /api/v1/accounts/send_password_reset/ and
//       /api/v1/accounts/send_recovery_flow_email/)
//
//   3. POST /api/v1/accounts/account_recovery_code_verify/
//      { recover_code, recovery_handle, recovery_handle_type, device_id, guid }
//      -> status, and on some accounts a challenge context
//
//   4. POST /api/v1/accounts/account_recovery_code_login/
//      { query, recover_code, source: 'account_recover_code', ... } -> challenge context
//
//   5. POST /api/v1/accounts/password_reset/           redeems the emailed link
//      { source: 'one_click_login_email', uidb36, token, device_id, guid }
//      -> uri, cni, nonce_code, challenge_context
//
//   6. POST /api/v1/bloks/apps/com.instagram.challenge.navigation.take_challenge/
//      { challenge_context, enc_new_password1, enc_new_password2, ... } -> the write
//
// The password envelope is `#PWD_INSTAGRAM:4:<ts>:<b64>`: AES-256-GCM session key
// sealed with the server's RSA key, as produced by the bundled library. Keys arrive
// on the `ig-set-password-encryption-*` response headers of any call, so a sync is
// enough to make `ig.account.encryptPassword` usable while logged out.
//
// The Bloks path (com.bloks.www.caa.ar.*) is the current app-side recovery UI and
// rides src/caa.js. It can return a *session* on a successful code submit, in which
// case there is no password write at all — the account is already logged in.

const crypto = require('crypto');

const { say } = require('./util');
const browser = require('./browser');
const caa = require('./caa');

const PATHS = {
  lookup: '/api/v1/users/lookup/',
  webSend: '/api/v1/web/accounts/account_recovery_send_ajax/',
  webSendLegacy: '/accounts/account_recovery_send_ajax/',
  codeVerify: '/api/v1/accounts/account_recovery_code_verify/',
  codeLogin: '/api/v1/accounts/account_recovery_code_login/',
  passwordReset: '/api/v1/accounts/password_reset/',
  mobileSend: '/api/v1/accounts/send_password_reset/',
  recoveryFlowEmail: '/api/v1/accounts/send_recovery_flow_email/',
  takeChallenge: '/api/v1/bloks/apps/com.instagram.challenge.navigation.take_challenge/',
  qeSync: '/api/v1/qe/sync/',
};

// Keys that carry identity or progress in a recovery reply. Screens moved between
// releases and the same value shows up under different names, so read by shape.
const CHALLENGE_KEYS = ['challenge_context', 'challengeContext'];
const CNI_KEYS = ['cni', 'nonce_code', 'nonceCode'];
const URI_KEYS = ['uri', 'url', 'navigation_uri'];
const CONTACT_KEYS = [
  'contact_point',
  'contactPoint',
  'obfuscated_email',
  'obfuscated_phone_number',
  'obfuscatedEmail',
  'email',
  'phone_number',
  'masked_contact_point',
];

const FAIL_MESSAGES = {
  no_users_found: 'Instagram does not know that username, email or phone.',
  user_not_found: 'Instagram does not know that username, email or phone.',
  rate_limit_error: 'rate limited — Instagram wants a pause before another code.',
  spam: 'Instagram flagged the attempt as spam. Wait, then try again.',
  checkpoint_required: 'a checkpoint opened — finish it, then log in normally.',
  recaptcha_required: 'Instagram wants a captcha for this identifier.',
  invalid_code: 'that code was refused — request a fresh one.',
  bad_password: 'Instagram refused the new password (too weak or already used).',
};

const debug = process.env.DEBUG ? (...parts) => say.dim(`[recovery] ${parts.join(' ')}`) : () => {};

// --- reply reading -----------------------------------------------------------

// Depth-first search for the first value stored under any of `keys`. Recovery
// replies nest their state several levels deep and the nesting changed between
// app versions, so the key names are the only stable handle.
function findFirst(node, keys, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirst(item, keys, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const key of keys) {
    const value = node[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number') return String(value);
  }
  for (const value of Object.values(node)) {
    const found = findFirst(value, keys, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function readFlag(node, keys) {
  if (!node || typeof node !== 'object') return undefined;
  for (const key of keys) if (typeof node[key] === 'boolean') return node[key];
  return undefined;
}

// Every masked contact Instagram mentioned, in trust order.
function contacts(body) {
  const seen = new Set();
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, depth + 1));
      return;
    }
    for (const key of CONTACT_KEYS) {
      const value = node[key];
      if (typeof value === 'string' && value.includes('*') && !seen.has(value)) seen.add(value);
    }
    Object.values(node).forEach((value) => walk(value, depth + 1));
  };
  walk(body);
  return [...seen];
}

function identity(body) {
  const user = body?.user || {};
  return {
    username: user.username || findFirst(body, ['username']),
    userId: String(user.pk || user.id || body?.user_id || findFirst(body, ['user_id']) || '') || undefined,
    fullName: user.full_name || undefined,
    email: findFirst(body, ['obfuscated_email', 'email']),
    phone: findFirst(body, ['obfuscated_phone_number', 'phone_number']),
    canEmail: readFlag(body, ['can_email_reset', 'canEmailReset']),
    canSms: readFlag(body, ['can_sms_reset', 'canSmsReset']),
    canWhatsapp: readFlag(body, ['can_wa_reset', 'canWhatsappReset']),
    corrected: findFirst(body, ['corrected_input', 'correctedInput']),
    multiple: readFlag(body, ['multiple_users_found']),
  };
}

function progress(body) {
  return {
    challengeContext: findFirst(body, CHALLENGE_KEYS),
    cni: findFirst(body, CNI_KEYS),
    uri: findFirst(body, URI_KEYS),
    userId: findFirst(body, ['user_id', 'uid', 'pk']),
    contacts: contacts(body),
    action: findFirst(body, ['action', 'bloks_action']),
    status: typeof body?.status === 'string' ? body.status : undefined,
    message: typeof body?.message === 'string' ? body.message : undefined,
    errorType: findFirst(body, ['error_type', 'errorType']),
  };
}

// Turn a reply — or the error thrown by `request.send` when status !== 'ok' — into
// one readable line. Nothing here invents a diagnosis beyond what the reply said.
function describe(body) {
  if (!body) return '';
  const errorType = String(findFirst(body, ['error_type', 'errorType']) || '').toLowerCase();
  const message = typeof body.message === 'string' ? body.message : '';
  const lower = `${errorType} ${message}`.toLowerCase();
  for (const [needle, text] of Object.entries(FAIL_MESSAGES)) {
    if (lower.includes(needle.replace(/_/g, ' ')) || lower.includes(needle)) return text;
  }
  const masked = contacts(body);
  if (masked.length) return `Instagram sent it to ${masked.join(' / ')}`;
  if (message) return message;
  return '';
}

function mediaOf(error) {
  return error?.response?.body || error?.body || null;
}

// --- transport ---------------------------------------------------------------

function csrfToken(ig, fallback = '') {
  try {
    return ig.state.cookieCsrfToken || fallback;
  } catch {
    return fallback;
  }
}

// A plain POST to the mobile API. Bodies here are unsigned (the app sends these
// paths unsigned too), so the library's `sign()` must not wrap them.
// `state.cookieUserId` throws when there is no session cookie, and every one of these
// calls runs logged out — so it is read defensively, never directly.
function cookieUserId(ig) {
  try {
    return ig.state.cookieUserId || '';
  } catch {
    return '';
  }
}

// `retries` exists for the one endpoint that answers logged out (`users/lookup`):
// Instagram rate-limits it per IP well before it rate-limits anything else, and a
// single 429 there used to kill the whole recover command.
async function post(ig, path, form, { retries = 0, baseDelay = 2000 } = {}) {
  const payload = {
    method: 'POST',
    url: path,
    // request-promise has no default timeout. Without one a stalled socket hangs the
    // whole command instead of failing — and the retry loop never gets to fire.
    timeout: 15000,
    form: {
      _csrftoken: csrfToken(ig),
      _uuid: ig.state.uuid,
      _uid: cookieUserId(ig),
      device_id: ig.state.deviceId,
      guid: ig.state.uuid,
      ...form,
    },
  };

  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await ig.request.send(payload);
      return response.body ?? {};
    } catch (error) {
      const status = error?.response?.statusCode || error?.response?.status;
      const retryable = status === 429 || status === 503;
      if (!retryable || attempt >= retries) throw error;
      const after = Number(error?.response?.headers?.['retry-after']);
      const wait = Number.isFinite(after) && after > 0 ? after * 1000 : baseDelay * 2 ** attempt;
      say.dim(`rate limited on ${path} — waiting ${Math.round(wait / 1000)}s`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 60000)));
    }
  }
}

// Existence check that does not touch `users/lookup`. Measured on the web ajax route:
// a handle that does NOT exist answers `200 {"user":true,"authenticated":false,"status":"ok"}`,
// while an existing account is pushed straight into the anti-scripting checkpoint
// (`400 {"message":"checkpoint_required","is_vetted":...}`). So the clean `ok` reply is
// the "no such account" signal, which is the opposite of what the field name suggests.
async function existenceViaLogin(query) {
  const loginroutes = require('./loginroutes');
  const session = await loginroutes.openLoginPage();
  const reply = await loginroutes.post(session, '/api/v1/web/accounts/login/ajax/', {
    username: query,
    enc_password: loginroutes.encPassword(`recovery-probe-${Date.now()}`),
    queryParams: '{}',
    optIntoOneTap: 'false',
    stopDeletionNonce: '',
    stopDeletionTS: '',
    lsd: session.lsd,
    jazoest: session.jazoest,
    _csrftoken: session.csrf,
  });
  const body = reply.body || {};
  const checkpoint = Boolean(body.checkpoint_url) || body.message === 'checkpoint_required';
  const cleanOk = body.status === 'ok' && !checkpoint;
  return { exists: checkpoint ? true : !cleanOk, checkpoint, body };
}

// --- 1. who is this ----------------------------------------------------------

async function lookup({ ig, query, retries = 2, oracle = null }) {
  const q = String(query || '').trim().replace(/^@/, '');
  if (!q) throw new Error('give me a username, email or phone number');
  const kind = q.includes('@') ? 'email' : /^\+?\d{6,}$/.test(q) ? 'phone' : 'username';
  debug(`lookup ${kind}`);

  try {
    const body = await post(ig, PATHS.lookup, { q, skip_recovery: '1' }, { retries });
    return { body, identity: identity(body), source: 'lookup', partial: false };
  } catch (error) {
    const status = error?.response?.statusCode || error?.response?.status;
    if (status !== 429) throw error;
    // Cooldown outlasted the retries. Answer the question that can still be answered.
    const probe = await (oracle || existenceViaLogin)(q);
    const identityBody = {
      user: { username: probe.exists ? q : undefined },
      exists: probe.exists,
      checkpoint_required: probe.checkpoint,
    };
    return {
      body: identityBody,
      identity: { username: probe.exists ? q : undefined, exists: probe.exists },
      source: 'web-oracle',
      partial: true,
      note: probe.exists
        ? 'users/lookup is rate limited — the web oracle confirms the account exists; retry later for masked email/phone'
        : 'users/lookup is rate limited, and the web oracle says no such username — if you passed an email or phone, retry later',
    };
  }
}

// --- 2. send the code --------------------------------------------------------

// The web endpoint is the one that answers with a masked destination. It runs on a
// bare session (no login), so it gets its own cookie jar from browser.js.
async function sendCodeWeb({ query, session }) {
  const web = session || (await browser.createWebSession());
  const form = {
    email_or_username: String(query).trim().replace(/^@/, ''),
    recaptcha_challenge_field: '',
  };
  let reply = await web.post(PATHS.webSend, form);
  if (reply.status === 404 || reply.body?.raw) reply = await web.post(PATHS.webSendLegacy, form);
  const body = reply.body || {};
  const ok = body.status === 'ok' || body.status === true || body.status === '1';
  return {
    ok: Boolean(ok),
    transport: 'web',
    status: reply.status,
    body,
    contact: contacts(body)[0] || findFirst(body, CONTACT_KEYS),
    message: describe(body) || (body.raw ? String(body.raw).slice(0, 300) : ''),
  };
}

// Mobile fallbacks. `send_password_reset` answers `obfuscated_email`; the older
// `send_recovery_flow_email` answers `email_sent`/`email`.
async function sendCodeMobile({ ig, query }) {
  const identifier = String(query).trim().replace(/^@/, '');
  const attempts = [
    { path: PATHS.mobileSend, form: { username: identifier } },
    { path: PATHS.recoveryFlowEmail, form: { query: identifier, adid: '', guid: ig.state.uuid } },
  ];
  let last = null;
  for (const attempt of attempts) {
    try {
      const body = await post(ig, attempt.path, attempt.form);
      const contact =
        findFirst(body, CONTACT_KEYS) ||
        contacts(body)[0] ||
        '';
      return {
        ok: true,
        transport: 'mobile',
        status: 200,
        body,
        contact,
        message: contact ? `Instagram sent it to ${contact}` : '',
      };
    } catch (error) {
      const body = mediaOf(error);
      last = {
        ok: false,
        transport: 'mobile',
        status: error?.response?.statusCode || 0,
        body: body || {},
        contact: contacts(body || {})[0],
        message: describe(body || {}) || error.message,
      };
      debug(`${attempt.path} refused: ${last.message}`);
    }
  }
  return last;
}

async function sendCode({ ig, query, transport = 'auto', session }) {
  if (transport === 'web') return sendCodeWeb({ query, session });
  if (transport === 'app' || transport === 'mobile') return sendCodeMobile({ ig, query });
  const web = await sendCodeWeb({ query, session }).catch((error) => ({
    ok: false,
    transport: 'web',
    message: error.message,
    body: {},
  }));
  if (web.ok) return web;
  // A refused web send usually means the web surface is closed for this account,
  // not that the account is unknown — the app path is worth one try.
  const mobile = await sendCodeMobile({ ig, query });
  if (mobile?.ok) return mobile;
  return {
    ...(mobile || web),
    message: [web.message, mobile?.message].filter(Boolean).join(' · ') || web.message,
  };
}

// --- 3/4. verify the code ----------------------------------------------------

async function verifyCode({ ig, query, code, handle, handleType }) {
  const body = await post(ig, PATHS.codeVerify, {
    recover_code: String(code).replace(/[\s-]+/g, ''),
    ...(handle ? { recovery_handle: handle } : {}),
    ...(handleType ? { recovery_handle_type: handleType } : {}),
  }).catch((error) => ({ __error: true, ...(mediaOf(error) || {}), message: error.message }));
  if (body.__error) delete body.__error;
  return progress(body);
}

async function codeLogin({ ig, query, code }) {
  const body = await post(ig, PATHS.codeLogin, {
    query: String(query).trim().replace(/^@/, ''),
    recover_code: String(code).replace(/[\s-]+/g, ''),
    source: 'account_recover_code',
    waterfall_id: crypto.randomUUID(),
    phone_id: ig.state.phoneId,
  }).catch((error) => {
    const plain = mediaOf(error) || {};
    return { ...plain, message: plain.message || error.message };
  });
  return progress(body);
}

// --- 5. redeem the emailed link ----------------------------------------------

function parseLink(link) {
  const text = String(link).trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text.includes('://') ? text : `https://www.instagram.com/${text.replace(/^\/+/, '')}`);
  } catch {
    return null;
  }
  const param = (name) => parsed.searchParams.get(name) || '';
  const token = param('token');
  const uidb36 = param('uidb36') || param('uid');
  if (!token) return null;
  return {
    uidb36,
    token: token.split(':')[0],
    source: token.includes(':') ? token.split(':').slice(1).join(':') : param('s') || 'one_click_login_email',
    uid: param('uid') || '',
  };
}

async function redeemLink({ ig, link }) {
  const parsed = typeof link === 'object' ? link : parseLink(link);
  if (!parsed) throw new Error('that link has no token — paste the reset email link or pass --token');
  debug(`redeem link uidb36=${parsed.uidb36 || '(none)'}`);
  const body = await post(ig, PATHS.passwordReset, {
    source: parsed.source || 'one_click_login_email',
    uidb36: parsed.uidb36,
    token: parsed.token,
    waterfall_id: crypto.randomUUID(),
    phone_id: ig.state.phoneId,
  }).catch((error) => {
    const plain = mediaOf(error) || {};
    return { ...plain, message: plain.message || error.message };
  });
  return progress(body);
}

// --- 6. write the password ---------------------------------------------------

// The encryption keys ride response headers, so one authenticated-looking sync is
// what makes `encryptPassword` work on a logged-out client.
async function ensurePasswordKeys(ig) {
  if (ig.state.passwordEncryptionPubKey) return true;
  const tries = [
    async () => ig.qe?.syncLoginExperiments?.(),
    async () => ig.request.send({ method: 'POST', url: PATHS.qeSync, form: { id: ig.state.uuid, server_config_retrieval: '1' } }),
  ];
  for (const attempt of tries) {
    try {
      await attempt();
    } catch (error) {
      debug(`key sync failed: ${error.message}`);
    }
    if (ig.state.passwordEncryptionPubKey) {
      ig.state.passwordEncryptionKeyId ??= 1;
      return true;
    }
  }
  return false;
}

async function encrypt(ig, password) {
  const ready = await ensurePasswordKeys(ig);
  if (!ready) throw new Error('Instagram did not hand out a password encryption key — try again in a minute');
  const { encrypted, time } = ig.account.encryptPassword(password);
  return `#PWD_INSTAGRAM:4:${time}:${encrypted}`;
}

// take_challenge is the endpoint that actually stores the new password when the
// flow ends in a challenge. It wants the context back untouched.
async function takeChallenge({ ig, challengeContext, password, choice }) {
  if (!challengeContext) throw new Error('no challenge context — the code step has to succeed first');
  const sealed = await encrypt(ig, password);
  const bloksVersion = ig.state.bloksVersionId;
  const form = {
    _uuid: ig.state.uuid,
    _csrftoken: csrfToken(ig),
    challenge_context: challengeContext,
    has_follow_up_screens: '0',
    bk_client_context: JSON.stringify({ bloks_version: bloksVersion, styles_id: 'instagram' }),
    bloks_versioning_id: bloksVersion,
    enc_new_password1: sealed,
    enc_new_password2: sealed,
  };
  if (choice !== undefined) form.choice = String(choice);

  const response = await ig.request.send({
    method: 'POST',
    url: PATHS.takeChallenge,
    form,
  });
  const body = response.body ?? {};
  const action = findFirst(body, ['action', 'bloks_action']);
  return {
    ok: body.status === 'ok' && (!action || action === 'close' || String(action).includes('redirect')),
    body,
    action,
    message: describe(body),
  };
}

// --- the Bloks recovery screens (com.bloks.www.caa.ar.*) ---------------------

// The app-side recovery UI. A successful code submit can embed a full login
// response, in which case the account is logged in and no password is written.
async function bloksRecover({ ig, query, code, ask, password }) {
  const flow = new caa.CaaLogin(ig);
  try {
    await flow.prepare(query);
    const search = await flow.recoverySearch(query);
    const found = progress(search);
    const notFound = JSON.stringify(search).toLowerCase().includes('user_not_found');
    if (notFound) {
      return { status: 'error', message: FAIL_MESSAGES.user_not_found };
    }
    const contextData =
      findFirst(search, ['context_data', 'contextData', 'recovery_context']) || found.challengeContext;
    if (!contextData) {
      return { status: 'error', message: 'the recovery screen returned no context', body: search };
    }

    await flow.recoveryAuthenticationConfirmation(contextData).catch((error) => debug(`confirmation: ${error.message}`));
    await flow.recoverySendCode(contextData).catch((error) => debug(`send_code: ${error.message}`));
    say.dim(`  code sent${found.contacts.length ? ` to ${found.contacts[0]}` : ''}`);

    let submitted = code;
    if (!submitted && ask) submitted = await ask('code from the email or SMS: ');
    if (!submitted) return { status: 'code_required', method: 'caa', context: contextData };

    const reply = await flow.recoverySubmitCode(contextData, submitted);
    const session = caa.extractEmbeddedLogin(reply);
    if (session) return { status: 'session', method: 'caa', session, aac: flow.aac };

    const after = progress(reply);
    if (after.challengeContext && password) {
      const written = await takeChallenge({ ig, challengeContext: after.challengeContext, password });
      return { status: written.ok ? 'password_set' : 'error', method: 'caa', message: written.message, body: written.body };
    }
    return { status: after.challengeContext ? 'challenge' : 'error', method: 'caa', ...after, body: reply };
  } finally {
    flow.transport.close();
  }
}

// --- orchestration -----------------------------------------------------------

async function recover({ ig, query, code, password, link, transport = 'auto', ask, quiet = false, session } = {}) {
  const log = (...parts) => {
    if (!quiet) say.info(...parts);
  };
  if (!ig) throw new Error('recover() needs a client');
  const identifier = String(query || '').trim().replace(/^@/, '');

  // 5. a pasted email link short-circuits everything: it already carries the token.
  if (link) {
    log('redeeming the reset link');
    const state = await redeemLink({ ig, link });
    if (!state.challengeContext) {
      return {
        status: 'error',
        step: 'link',
        message: state.message || describe(state) || 'the link was refused (already used or expired)',
        state,
      };
    }
    return finish({ ig, password, ask, state, quiet, method: 'link' });
  }

  if (!identifier && !code) throw new Error('give me a username, email or phone number');

  // 1. resolve the identifier so the operator sees which account this is.
  let who = null;
  if (identifier) {
    try {
      who = await lookup({ ig, query: identifier });
      const name = who.identity.username || who.identity.corrected;
      if (name) log(`account: ${name}${who.identity.canEmail === false && who.identity.canSms === false ? ' (no reset channels reported)' : ''}`);
      if (who.identity.email) log(`  email: ${who.identity.email}`);
    } catch (error) {
      debug(`lookup failed: ${error.message}`);
    }
  }

  // 2. send the code, unless one was handed in already.
  if (!code) {
    log('requesting a reset code');
    const sent = await sendCode({ ig, query: identifier, transport, session });
    if (!sent.ok) {
      // The app-side screens sometimes still answer when both REST paths refuse.
      if (transport !== 'caa') {
        log('rest path refused — trying the app recovery screens');
        const bloks = await bloksRecover({ ig, query: identifier, ask, quiet });
        if (bloks.status === 'session') return { status: 'session', method: 'caa', session: bloks.session };
        if (bloks.status === 'code_required') {
          return finish({ ig, password, ask, state: bloks, quiet, method: 'caa', context: bloks.context });
        }
      }
      return { status: 'error', step: 'send', message: sent.message || 'Instagram did not send a code', sent };
    }
    if (sent.contact) log(`  sent to ${sent.contact}`);
    else if (sent.message) log(`  ${sent.message}`);
  }

  // 3. the code. A TOTP secret does not help here — this is the recovery code.
  let submitted = code;
  if (!submitted && ask) submitted = await ask('code from the email or SMS: ');
  if (!submitted) return { status: 'code_required', method: transport, query: identifier };

  log('verifying the code');
  const verified = await verifyCode({ ig, query: identifier, code: submitted });
  let state = verified;

  // 4. no context from the verify call — the code-login call usually carries it.
  if (!state.challengeContext) {
    debug('verify returned no context — trying code_login');
    const logged = await codeLogin({ ig, query: identifier, code: submitted }).catch(() => null);
    if (logged?.challengeContext) state = logged;
    else if (state.status === 'fail' || state.message) {
      return { status: 'error', step: 'verify', message: state.message || describe(state) || 'the code was refused', state };
    }
  }

  if (!state.challengeContext) {
    const bloks = await bloksRecover({ ig, query: identifier, code: submitted, ask, quiet }).catch((error) => ({
      status: 'error',
      message: error.message,
    }));
    if (bloks.status === 'session') return { status: 'session', method: 'caa', session: bloks.session };
    if (bloks.status === 'password_set') return { status: 'password_set', method: 'caa', message: bloks.message };
    if (bloks.challengeContext) state = { ...state, challengeContext: bloks.challengeContext };
    else if (bloks.status === 'error') return { status: 'error', step: 'challenge', message: bloks.message };
  }

  if (!state.challengeContext) {
    return {
      status: 'error',
      step: 'challenge',
      message: 'the code was accepted but Instagram returned no challenge context — use the emailed link with --link',
      state,
    };
  }

  return finish({ ig, password, ask, state, quiet, method: 'code' });
}

// Ask for the password (twice), then write it.
async function finish({ ig, password, ask, state, quiet, method, context }) {
  const challengeContext = state.challengeContext || context;
  if (!challengeContext) return { status: 'error', step: 'challenge', message: 'no challenge context' };

  let chosen = password;
  if (!chosen && ask) {
    chosen = await ask('new password: ');
    const again = await ask('again: ');
    if (chosen !== again) return { status: 'error', step: 'password', message: 'the two passwords did not match' };
  }
  if (!chosen) return { status: 'code_required', method, challengeContext, message: 'code accepted — a new password is needed' };

  if (!quiet) say.info('setting the new password');
  const written = await takeChallenge({ ig, challengeContext, password: chosen });
  if (!written.ok) {
    return { status: 'error', step: 'password', message: written.message || 'Instagram refused the password change', body: written.body };
  }
  if (!quiet) say.ok('password set — log in with it now');
  return { status: 'password_set', method, message: written.message };
}

module.exports = {
  PATHS,
  lookup,
  sendCode,
  sendCodeWeb,
  sendCodeMobile,
  verifyCode,
  codeLogin,
  parseLink,
  redeemLink,
  ensurePasswordKeys,
  encrypt,
  takeChallenge,
  bloksRecover,
  recover,
  identity,
  progress,
  contacts,
  describe,
  findFirst,
};
