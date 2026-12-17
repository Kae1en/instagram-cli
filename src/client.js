'use strict';

const readline = require('readline/promises');
const { stdin, stdout } = require('process');
const {
  IgApiClient,
  IgLoginTwoFactorRequiredError,
  IgCheckpointError,
  IgLoginBadPasswordError,
  IgLoginInvalidUserError,
  IgResponseError,
} = require('instagram-private-api');

const { loadConfig, loadSession, saveSession, clearSession, PATHS } = require('./config');
const resilience = require('./resilience');
const trace = require('./trace');
const compat = require('./compat');
const caa = require('./caa');
const totp = require('./totp');
const browser = require('./browser');
const loginroutes = require('./loginroutes');
const { applyCookies } = browser;
const { say, paint, out, pace } = require('./util');

async function ask(question) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function askSecret(question) {
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
  const original = rl._writeToOutput?.bind(rl);
  rl._writeToOutput = (chunk) => {
    if (chunk.includes(question)) original(chunk);
    else original('*');
  };
  try {
    const answer = await rl.question(question);
    stdout.write('\n');
    return answer;
  } finally {
    rl.close();
  }
}

function buildClient(config = loadConfig()) {
  if (createClient) return createClient(config);
  const ig = new IgApiClient();
  // Proxy comes from the pool when one is configured, otherwise the single proxy.
  resilience.applyProxy(ig, config);
  if (config.locale) ig.state.language = config.locale;
  // The bundled library still announces a 2020-era Android app; Instagram answers
  // the legacy login with `needs_upgrade` for those. Modernise before any call.
  compat.modernise(ig);
  registerErrorChannels(ig);
  // Every call is recorded and paced from this point on: the trace map learns
  // endpoint shapes, the pacer applies what the last run learned about limits.
  trace.attach(ig);
  return ig;
}

// Swallow the library's unhandled error subjects; guard() owns error handling.
function registerErrorChannels(ig) {
  for (const channel of [ig.request?.error$, ig.request?.end$]) {
    if (channel?.subscribe) channel.subscribe({ next: () => {}, error: () => {} });
  }
}

// Test seam only; all callers still receive a fully configured client.
function setClientFactory(factory) {
  createClient = factory;
}

let createClient = null;

function restoreSession(ig) {
  const session = loadSession();
  if (!session?.state) return null;
  ig.state.deserialize(session.state);
  return session;
}

async function persistSession(ig, username) {
  // serialize() is async — awaiting it is what actually writes the cookie jar.
  const state = await ig.state.serialize();
  delete state.constants;
  const previous = loadSession();
  saveSession({
    username: username || previous?.username || null,
    savedAt: new Date().toISOString(),
    // Reused so a revived session looks like the same phone, not a new one.
    auth: previous?.auth || null,
    state,
  });
}

// Opt-in credential memory so a dead session can re-authenticate without a prompt.
// Stored 0600 in the session file, only when asked for.
function rememberCredentials({ username, password }) {
  if (!username || !password) return false;
  const session = loadSession() || {};
  saveSession({
    ...session,
    username,
    auth: { username, password, method: String(username).includes('@') ? 'web' : 'api', savedAt: new Date().toISOString() },
  });
  return true;
}

function forgetCredentials() {
  const session = loadSession();
  if (!session) return false;
  saveSession({ ...session, auth: null });
  return true;
}

async function reauthenticate(config = loadConfig()) {
  const session = loadSession();
  const auth = session?.auth;
  if (!auth?.username || !auth?.password) return null;
  try {
    const username = auth.username;
    const ig = buildClient(config);
    resilience.generateDevice(ig, username);
    let user;
    if (auth.method === 'web' || String(username).includes('@')) {
      const result = await browser.webLogin({ identifier: username, password: auth.password, onTwoFactor: async () => ask('2FA code: ') });
      const cookies = result.cookies;
      const pk = result.user?.pk;
      if (pk && !cookies.some((cookie) => cookie.name === 'ds_user_id')) {
        cookies.push({ name: 'ds_user_id', value: String(pk), domain: '.instagram.com', secure: true });
      }
      await applyCookies(ig, cookies);
      user = await ig.account.currentUser();
    } else {
      await compat.primePasswordKey(ig).catch(() => false);
      user = await ig.account.login(username, auth.password).catch(async (err) => {
        if (err instanceof IgCheckpointError) {
          await resilience.solveChallenge(ig, { ask });
          return ig.account.currentUser();
        }
        throw err;
      });
    }
    resilience.rememberDevice(ig, user.username || username);
    await persistSession(ig, user.username || username);
    rememberCredentials({ username, password: auth.password });
    return { ig, user };
  } catch (err) {
    return null;
  }
}

function totpSecret(config = loadConfig()) {
  return process.env.INSTA_TOTP_SECRET || config.totpSecret || '';
}

function needsUpgrade(err) {
  const body = err?.response?.body || {};
  const message = String(body.message || body.error_type || err?.message || '');
  return err?.response?.statusCode === 400 && /needs_upgrade|upgrade|out of date/i.test(message);
}

// The Android flow Instagram actually uses now: Bloks CAA, with a real device
// identity, attestation nonce and password encryption. Handles 2FA inline, and
// answers a TOTP prompt by itself when a secret is configured.
async function loginWithCaa({
  username,
  password,
  config = loadConfig(),
  ask: askFor = null,
  otpMethod,
  quiet = false,
} = {}) {
  if (!username || !password) throw new Error('username and password required for the android login');
  const ig = buildClient(config);
  resilience.generateDevice(ig, username);
  const flow = new caa.CaaLogin(ig);

  if (!quiet) say.info('android login (CAA): device identity, attestation, credentials');
  let result = await flow.login(username, password, { otpMethod });

  for (let step = 0; result.status === 'code_required' && step < 3; step += 1) {
    const secret = result.method === 'totp' ? totpSecret(config) : '';
    let code = '';
    if (secret && totp.isValidSecret(secret)) {
      code = totp.generate(secret);
      if (!quiet) say.dim(`authenticator code generated (${totp.secondsRemaining()}s left)`);
    } else if (askFor) {
      code = await askFor(result.message || 'verification code: ');
    }
    if (!code) throw new Error(result.message || 'verification code required');
    result = await flow.submitCode(String(code).trim());
  }

  if (result.status !== 'success') throw new Error(result.error || 'the android login did not complete');

  const me = await ig.account.currentUser();
  resilience.rememberDevice(ig, me.username || username);
  await persistSession(ig, me.username || username);
  return { ig, user: me, method: 'caa' };
}

// Print what each login route answers, without hiding behind one error message.
async function probeRoutes({ identifier, password, config = loadConfig() } = {}) {
  const ig = buildClient(config);
  resilience.generateDevice(ig, identifier);
  const probe = await loginroutes.probeRoutes({ identifier, password });
  return probe;
}

async function login({ username, password, config = loadConfig(), code }) {
  if (!username) throw new Error('username or email required: insta login -u <username|email>');
  const ig = buildClient(config);
  resilience.generateDevice(ig, username);

  let pass = password || process.env.INSTA_PASSWORD;
  if (!pass) pass = await askSecret(`password for ${username}: `);
  if (!pass) throw new Error('password required');

  // Emails go straight to the web endpoint. Handles try mobile first, but fall
  // through on checkpoint/device friction so the same terminal flow continues.
  if (String(username).includes('@')) {
    return loginWithWeb({ identifier: username, password: pass, config, code });
  }

  await ig.simulate.preLoginFlow().catch(() => {});
  // Without a password key the library's login() fires qe/sync first, which is 404 now.
  await compat.primePasswordKey(ig).catch(() => false);
  let result;
  try {
    result = await ig.account.login(username, pass);
  } catch (err) {
    if (err instanceof IgLoginTwoFactorRequiredError) {
      const info = err.response.body.two_factor_info || {};
      const identifier = info.two_factor_identifier || info.two_factor_identifier;
      if (!identifier) throw new Error('2FA required but identifier missing');
      const choices = info.two_factor_delivery_methods?.map((m) => `${m.contact_point}=${m.type}`).join(', ');
      if (choices) say.dim(`2FA delivery: ${choices}`);
      const secret = totpSecret(config);
      const code = secret && totp.isValidSecret(secret) ? totp.generate(secret) : await ask('2FA code: ');
      if (secret) say.dim(`authenticator code generated (${totp.secondsRemaining()}s left)`);
      result = await ig.account.twoFactorLogin({
        username,
        verificationCode: code,
        twoFactorIdentifier: identifier,
        verificationMethod: '1',
        trustThisDevice: '1',
      });
    } else if (needsUpgrade(err)) {
      // The legacy endpoint is closed for this account — go through the app flow,
      // and if the app flow cannot finish, the web endpoint is the last word.
      say.warn('instagram wants the app login flow — switching to it');
      try {
        return await loginWithCaa({ username, password: pass, config, ask: (message) => ask(`${message}: `) });
      } catch (caaError) {
        say.warn(`app login refused (${caaError.message.slice(0, 80)}) — trying the web endpoint`);
        return loginWithWeb({ identifier: username, password: pass, config, code });
      }
    } else if (err instanceof IgCheckpointError) {
      try {
        return await loginWithCaa({ username, password: pass, config, ask: (message) => ask(`${message}: `) });
      } catch {
        say.warn('app login could not complete — trying the web login');
        return loginWithWeb({ identifier: username, password: pass, config, code });
      }
    } else if (err instanceof IgLoginBadPasswordError) {
      throw new Error('bad password');
    } else if (err instanceof IgLoginInvalidUserError) {
      // Handle rejected — could be an email, a renamed account, or a typo. Try web.
      return loginWithWeb({ identifier: username, password: pass, config, code });
    } else {
      throw err;
    }
  }

  process.nextTick(() => ig.simulate.postLoginFlow().catch(() => {}));
  resilience.rememberDevice(ig, result.username || username);
  await persistSession(ig, result.username || username);
  await ig.account.currentUser().catch(() => null);
  return { ig, user: result };
}

// Completes a checkpoint by sending the code Instagram mailed/texted.
async function verifyCheckpoint({ username, code, config = loadConfig() }) {
  const session = loadSession();
  if (!session?.state) throw new Error('no pending login — run insta login first');
  const name = username || session.username;
  if (!name) throw new Error('username required: insta verify -u <username>');
  const ig = buildClient(config);
  resilience.generateDevice(ig, name);
  ig.state.deserialize(session.state);
  await ig.challenge.auto(true).catch(() => {});
  if (code) {
    const state = await ig.challenge.sendSecurityCode(code);
    if (state?.logged_in_user) {
      await persistSession(ig, name);
      return { ok: true, user: state.logged_in_user.username };
    }
    throw new Error(`checkpoint still open: ${state?.message || state?.challenge?.challenge_type || 'unknown'}`);
  }
  const state = await ig.challenge.state();
  return { ok: false, state };
}

// Browser cookies -> working session. No password, no API login, no checkpoint.
async function loginWithCookies({ cookies, username, config = loadConfig() }) {
  if (!cookies?.length) throw new Error('no cookies captured');
  const ig = buildClient(config);
  resilience.generateDevice(ig, username || 'insta-session');
  const info = await applyCookies(ig, cookies);
  const me = await ig.account.currentUser();
  resilience.rememberDevice(ig, me.username || username || null);
  await persistSession(ig, me.username || username || null);
  return { ig, user: me, userId: info.userId, cookieCount: info.cookies };
}

// Web login path: works with a username *or* an email, returns cookies, no device
// registration call, no checkpoint in the common case.
// Instagram's new web checkpoint: POST returns {checkpoint_url: /auth_platform/?apc=...}.
// The page is a Relay shell; the real challenge (email/SMS code) is fetched and
// answered over GraphQL. One code from the account's own inbox finishes it.
async function finishWebCheckpoint({ identifier, error, code }) {
  const platform = require('./authplatform');
  const checkpointUrl = error.checkpointUrl || error.verdict?.checkpointUrl;
  if (!checkpointUrl || !checkpointUrl.includes('auth_platform')) {
    throw error;
  }
  const state = await platform.openCheckpoint({ checkpointUrl, session: error.session });
  const challenge = await platform.viewChallenge(state);
  let content = challenge.data || {};
  if (challenge.kind === 'picker') {
    const choices = Array.isArray(content.challenge_options) ? content.challenge_options : [];
    throw new Error(`instagram wants a challenge choice: ${choices.map((c) => c.challenge_name).join(', ') || 'none offered'}`);
  }
  if (!content.challenge_name && content.error_message) {
    throw new Error(`checkpoint refused: ${content.error_message}`);
  }
  const channel = content.challenge_name || 'unknown';
  say.dim(`${content.screen_content_heading || 'Verification code'}: ${channel}${content.resend_code_cooldown ? ` (resend cooldown ${content.resend_code_cooldown}s)` : ''}`);

  let value = String(code || process.env.INSTA_CODE || '').trim();
  if (!value) {
    if (!stdin.isTTY) {
      throw Object.assign(new Error(`verification code required for ${channel} — pass --code <code> or set INSTA_CODE`), { kind: 'checkpoint', checkpointUrl });
    }
    value = String(await ask('verification code: ')).trim();
  }
  if (!value) throw new Error('no verification code supplied');

  const submitted = await platform.submitCode(state, value);
  if (submitted.error_message || submitted.error_style) {
    throw Object.assign(new Error(`verification code rejected: ${submitted.error_message || submitted.error_style}`), {
      kind: 'checkpoint',
      checkpointUrl,
    });
  }
  const redirectUri = submitted.redirect_uri || '/';
  const landed = await platform.followRedirect(state, redirectUri);
  if (!landed.sessionid) {
    throw new Error(`checkpoint accepted the code but no sessionid was issued (last hop ${landed.url || '?'} ${landed.status || ''})`);
  }
  const cookies = landed.cookies.map(({ name, value: v }) => ({ name, value: v, domain: '.instagram.com', secure: true }));
  if (!cookies.some((c) => c.name === 'ds_user_id')) {
    const owner = await loginroutes.webSessionOwner({ sessionId: landed.sessionid });
    if (!owner.ok) throw new Error(`sessionid issued but /users/me refused it: ${owner.message}`);
    cookies.push({ name: 'ds_user_id', value: String(owner.pk), domain: '.instagram.com', secure: true });
  }
  return { cookies, user: { username: identifier.includes('@') ? undefined : identifier }, route: 'web+auth_platform', checkpointUrl };
}

async function loginWithWeb({ identifier, password, config = loadConfig(), onTwoFactor, code }) {
  if (!identifier) throw new Error('username or email required');
  let pass = password || process.env.INSTA_PASSWORD;
  if (!pass) pass = await askSecret(`password for ${identifier}: `);

  const config_ = config;
  let result;
  try {
    result = await loginroutes.webLogin({
      identifier,
      password: pass,
      onTwoFactor: onTwoFactor || (async () => ask('2FA code: ')),
      totpSecret: totpSecret(config_),
      totp,
    });
  } catch (error) {
    if (error.kind === 'checkpoint' && String(error.checkpointUrl || error.verdict?.checkpointUrl || '').includes('auth_platform')) {
      result = await finishWebCheckpoint({ identifier, error, code });
    } else {
      throw error;
    }
  }

  let cookies = result.cookies;
  const pk = result.user?.pk || result.body?.userId;
  if (pk && !cookies.some((cookie) => cookie.name === 'ds_user_id')) {
    cookies = [...cookies, { name: 'ds_user_id', value: String(pk), domain: '.instagram.com', secure: true }];
  }

  const ig = buildClient(config);
  resilience.generateDevice(ig, result.user?.username || String(identifier).split('@')[0]);
  await applyCookies(ig, cookies);
  const me = await ig.account.currentUser();
  resilience.rememberDevice(ig, me.username);
  await persistSession(ig, me.username);
  return { ig, user: me, method: result.route || 'web' };
}

function getClient({ config = loadConfig(), requireSession = true } = {}) {
  const session = loadSession();
  if (!session?.state) {
    if (!requireSession) return buildClient(config);
    throw new Error('not logged in — run: insta login -u <username>');
  }
  const ig = buildClient(config);
  ig.state.deserialize(session.state);
  return ig;
}

function sessionInfo() {
  const session = loadSession();
  if (!session) return null;
  return { username: session.username, savedAt: session.savedAt, file: PATHS.session };
}

async function logout() {
  const session = loadSession();
  if (session) {
    try {
      const ig = getClient();
      await ig.account.logout();
    } catch {
      /* session may already be dead */
    }
  }
  clearSession();
  return true;
}

// Normalizes library errors into messages a terminal user can act on.
function explainError(err) {
  if (err instanceof IgResponseError) {
    const status = err.response?.statusCode;
    const body = err.response?.body || {};
    const message = body.message || body.error_type || err.message;
    if (status === 429 || body.message === 'Please wait a few minutes before you try again.') {
      return new Error(`rate limited by instagram (${message}) — slow down, drop delays.min/max in config`);
    }
    if (status === 400 && /login_required/i.test(message)) {
      return new Error('session expired — run: insta login -u <username>');
    }
    if (status === 403 && /challenge/i.test(message)) {
      return new Error('challenge required — log in through the app, then: insta login');
    }
    return new Error(`instagram ${status}: ${message}`);
  }
  return err;
}

// Every command runs through here: config, client, uniform error surface.
// Every command runs through here: config, client, guard, uniform error surface.
// guard() owns retries, cooldowns, proxy rotation, challenge solving and silent
// re-authentication, so individual commands never carry that weight.
async function withClient(fn, options = {}) {
  const config = options.config || loadConfig();
  let ig = getClient({ config, requireSession: options.requireSession !== false });
  const askFn = options.ask || ask;

  const onAuthLost = options.reauth === false
    ? null
    : async () => {
        const restored = await reauthenticate(config);
        if (!restored) return false;
        ig = restored.ig;
        return true;
      };

  try {
    return await resilience.guard(ig, () => fn({ ig, config, ask: askFn }), {
      config,
      label: options.label || 'request',
      onAuthLost,
      ask: askFn,
      quiet: options.quiet,
      budget: options.budget,
    });
  } catch (err) {
    const explained = explainError(err);
    if (options.autoPace !== false) await pace({ min: 300, max: 900 }).catch(() => {});
    throw explained;
  }
}

async function currentUser(ig) {
  const session = loadSession();
  if (session?.username) return session.username;
  const user = await ig.account.currentUser();
  return user.username;
}

module.exports = {
  ask,
  askSecret,
  buildClient,
  setClientFactory,
  login,
  loginWithCaa,
  loginWithCookies,
  totpSecret,
  rememberCredentials,
  forgetCredentials,
  reauthenticate,
  loginWithWeb,
  probeRoutes,
  verifyCheckpoint,
  getClient,
  sessionInfo,
  logout,
  withClient,
  currentUser,
  explainError,
  persistSession,
};
