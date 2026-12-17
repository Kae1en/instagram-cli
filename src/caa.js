'use strict';

// Instagram's current Android login flow — "CAA" (Bloks-driven).
//
// Ported from supreme-gg-gg/instagram-cli (MIT): source/utils/caa-login.ts and
// source/utils/caa-transport.ts, trimmed of their logger and rewired to this
// project's helpers. Protocol notes are theirs; the shape of the flow is:
//
//   1. USDID registration (a locally generated P-256 device identity)
//   2. attestation/create_android_keystore/  (nonce for X-IG-Attest-Params)
//   3. caa.login.process_client_data_and_redirect (server-issued `aac` context)
//   4. caa.login.oauth.token.fetch.async (credential preflight)
//   5. caa.login.async.send_login_request (the actual login)
//
// The legacy POST /api/v1/accounts/login/ answers `needs_upgrade` on a modern
// account, so this is the route that actually logs in. A successful response
// embeds the login result (including IG-Set-Authorization) in the Bloks action.
// Otherwise it routes into profile-code or two-step verification, both driven
// step by step here so the CLI can ask for a code in between.

const crypto = require('crypto');
const http2 = require('http2');
const tls = require('tls');
const zlib = require('zlib');
const { SocksClient } = require('socks');

const { say } = require('./util');
const compat = require('./compat');

const caaDomain = 'b.i.instagram.com';
const transportSettings = {
  headerTableSize: 65536,
  enablePush: false,
  maxConcurrentStreams: 1000,
  initialWindowSize: 6291456,
  maxHeaderListSize: 262144,
};
const offlineExperimentGroup = 'caa_iteration_v3_perf_ig_4';
const latencyQplMarkerId = 36707139;
const usdidRegistrationDocId = '124930351917786857261002920888';
const usdidTokenTtl = 3600;
const attestationKeystoreError = -1013;

const apEntrypoint = 'com.bloks.www.ap.two_step_verification.entrypoint_async';
const apCodeEntry = 'com.bloks.www.ap.two_step_verification.code_entry';
const apCodeEntryAsync = 'com.bloks.www.ap.two_step_verification.code_entry_async';
const twoStepEntrypoint = 'com.bloks.www.two_step_verification.entrypoint';

// TLS 1.2-era extensions OpenSSL would otherwise offer inside a TLS 1.3-only range:
// SSL_OP_NO_EXTENDED_MASTER_SECRET | SSL_OP_NO_TICKET | SSL_OP_NO_ENCRYPT_THEN_MAC
const noLegacyExtensions = 0x1 | 0x4000 | 0x80000;

const debug = process.env.DEBUG ? (...parts) => say.dim(`[caa] ${parts.join(' ')}`) : () => {};
const verbose = (...parts) => say.dim(`  ${parts.join(' ')}`);

class CaaHttpError extends Error {
  constructor(method, path, response) {
    let detail = '';
    try {
      const parsed = JSON.parse(response.body);
      if (typeof parsed.message === 'string') detail = parsed.message;
    } catch {
      /* body was not JSON */
    }
    super(`${method} ${path} — ${response.statusCode}${detail ? `; ${detail}` : ''}`);
    this.name = 'CaaHttpError';
    this.statusCode = response.statusCode;
    this.body = response.body;
  }
}

function decodeBody(raw, encoding) {
  if (encoding === 'gzip') return zlib.gunzipSync(raw).toString('utf8');
  if (encoding === 'deflate') return zlib.inflateSync(raw).toString('utf8');
  return Buffer.from(raw).toString('utf8');
}

// Minimal HTTP/2 client: Instagram's edge answers send_login_request with an empty
// 429 unless the TLS ClientHello looks like the Android app's.
class CaaTransport {
  constructor(host) {
    this.origin = `https://${host}`;
    this.host = host;
    this.session = null;
    // Optional SOCKS5 egress for CAA (e.g. socks5h://127.0.0.1:9050). Off by default.
    this.proxy = process.env.INSTA_SOCKS || process.env.INSTA_PROXY || '';
  }

  parseProxy() {
    const match = /^socks5h?:\/\/([^:]+):(\d+)$/i.exec(this.proxy);
    if (!match) throw new Error(`unsupported proxy for CAA: ${this.proxy}`);
    return { host: match[1], port: Number(match[2]) };
  }

  async dial() {
    const proxy = this.parseProxy();
    const { socket } = await SocksClient.createConnection({
      proxy: { host: proxy.host, port: proxy.port, type: 5 },
      command: 'connect',
      destination: { host: this.host, port: 443 },
    });
    return tls.connect({
      socket,
      servername: this.host,
      ALPNProtocols: ['h2'],
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ciphers: 'TLS_AES_128_GCM_SHA256',
      ecdhCurve: 'X25519:P-256',
      sigalgs: 'ecdsa_secp256r1_sha256:ecdsa_secp384r1_sha384:rsa_pss_rsae_sha256',
      secureOptions: noLegacyExtensions,
    });
  }

  async request(method, path, headers, body, timeoutMs) {
    const session = await this.connect();
    return new Promise((resolve, reject) => {
      const stream = session.request({
        [http2.constants.HTTP2_HEADER_METHOD]: method,
        [http2.constants.HTTP2_HEADER_PATH]: path,
        ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])),
        ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
      });
      const chunks = [];
      let responseHeaders = {};
      stream.setTimeout(timeoutMs, () => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        this.close();
        reject(new Error(`${method} ${path} timed out`));
      });
      stream.on('response', (received) => {
        responseHeaders = received;
      });
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('error', (error) => {
        this.close();
        reject(error);
      });
      stream.on('end', () => {
        try {
          resolve({
            statusCode: Number(responseHeaders[':status']),
            headers: responseHeaders,
            body: decodeBody(Buffer.concat(chunks), responseHeaders['content-encoding']),
          });
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      stream.end(body);
    });
  }

  post(path, form, headers, options = {}) {
    const body = new URLSearchParams(form).toString();
    debug(`POST ${path} (${Buffer.byteLength(body)} bytes)`);
    return this.request('POST', path, headers, body, options.timeoutMs ?? 30000);
  }

  get(path, headers, options = {}) {
    debug(`GET ${path}`);
    return this.request('GET', path, headers, undefined, options.timeoutMs ?? 30000);
  }

  close() {
    if (!this.session) return;
    try {
      if (!this.session.closed && !this.session.destroyed) this.session.close();
    } catch {
      /* session already gone */
    }
    this.session = null;
  }

  async connect() {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    this.close();
    const authorized = this.proxy ? await this.dial() : undefined;
    const session = http2.connect(
      this.origin,
      authorized
        ? { createConnection: () => authorized, settings: transportSettings }
        : {
            ALPNProtocols: ['h2'],
            minVersion: 'TLSv1.3',
            maxVersion: 'TLSv1.3',
            ciphers: 'TLS_AES_128_GCM_SHA256',
            ecdhCurve: 'X25519:P-256',
            sigalgs: 'ecdsa_secp256r1_sha256:ecdsa_secp384r1_sha384:rsa_pss_rsae_sha256',
            secureOptions: noLegacyExtensions,
            settings: transportSettings,
          },
    );
    session.setTimeout(15000, () => {
      if (session.connecting) session.destroy(new Error('HTTP/2 connect timed out'));
    });
    session.on('connect', () => session.setTimeout(0));
    session.on('error', () => {
      if (this.session === session) this.session = null;
    });
    session.on('close', () => {
      if (this.session === session) this.session = null;
    });
    this.session = session;
    return session;
  }
}

// --- Bloks response reading --------------------------------------------------

function base64Url(raw) {
  return Buffer.from(raw).toString('base64url');
}

// Read a JSON string literal starting at `start` (which must be a quote).
function readJsonString(text, start) {
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) escaped = false;
    else if (character === '\\') escaped = true;
    else if (character === '"') {
      try {
        const value = JSON.parse(text.slice(start, index + 1));
        return typeof value === 'string' ? { value, end: index + 1 } : undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

// One balanced Bloks `( ... )` expression, respecting quoted strings.
function parenthesizedExpression(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return '';
}

// Split a Bloks expression into its direct operands.
function expressionItems(expression) {
  if (!expression.startsWith('(') || !expression.endsWith(')')) return [];
  const items = [];
  let index = 1;
  while (index < expression.length - 1) {
    const character = expression[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    let item;
    if (character === '(') item = parenthesizedExpression(expression, index);
    else if (character === '"') {
      const literal = readJsonString(expression, index);
      item = literal ? expression.slice(index, literal.end) : '';
    } else {
      item = /^[^()\s"]+/.exec(expression.slice(index))?.[0] ?? '';
    }
    if (!item) return [];
    items.push(item);
    index += item.length;
  }
  return items;
}

function collectStrings(value, output) {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) for (const child of value) collectStrings(child, output);
  else if (value && typeof value === 'object') for (const child of Object.values(value)) collectStrings(child, output);
}

function allStrings(result) {
  const strings = [];
  collectStrings(result, strings);
  return strings;
}

// Bloks encodes maps as `(f4i (dkc k1 k2 ...) (dkc v1 v2 ...))`: a key array
// followed by a value array, not adjacent pairs.
function readMapParameter(map, key) {
  let expression = map;
  while (expression) {
    const items = expressionItems(expression);
    if (items.length !== 3 || items[0] !== 'f4i') return undefined;
    const keys = expressionItems(items[1]);
    const values = expressionItems(items[2]);
    if (keys[0] !== 'dkc' || values[0] !== 'dkc' || keys.length !== values.length) return undefined;

    expression = '';
    for (let index = 1; index < keys.length; index += 1) {
      const rawKey = keys[index];
      if (!rawKey.startsWith('"')) continue;
      const name = JSON.parse(rawKey);
      const rawValue = values[index];
      if (name === key) {
        // Only literal strings, never evaluated expressions.
        return rawValue.startsWith('"') ? JSON.parse(rawValue) : '';
      }
      if (name === 'server_params') expression = rawValue;
    }
  }
  return undefined;
}

// Read a literal parameter from the static parameter map a Bloks action passes to appId.
function extractAppParameter(result, appId, key) {
  const anchor = JSON.stringify(appId);
  const appReference = /(?<!\w)com\.bloks\.[\w.]+/g;
  for (const text of allStrings(result)) {
    let found = text.indexOf(anchor);
    while (found !== -1) {
      const afterAnchor = found + anchor.length;
      const mapStart = text.indexOf('(f4i', afterAnchor);
      appReference.lastIndex = afterAnchor;
      const nextApp = appReference.exec(text);
      if (mapStart !== -1 && !(nextApp && nextApp.index < mapStart)) {
        const value = readMapParameter(parenthesizedExpression(text, mapStart), key);
        if (value !== undefined) return value;
      }
      found = text.indexOf(anchor, afterAnchor);
    }
  }
  return '';
}

// Depth-first search for a non-empty value by key, descending into JSON strings.
function findValue(data, key) {
  if (Array.isArray(data)) {
    for (const child of data) {
      const value = findValue(child, key);
      if (value) return value;
    }
  } else if (data && typeof data === 'object') {
    if (data[key]) return data[key];
    for (const child of Object.values(data)) {
      const value = findValue(child, key);
      if (value) return value;
    }
  } else if (typeof data === 'string' && data.length < 10000 && data.includes(key)) {
    try {
      return findValue(JSON.parse(data), key);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function bloksPayload(result) {
  return result?.layout?.bloks_payload ?? {};
}

// Skip placeholder nodes until Instagram supplies a non-empty login context.
function extractLoginContext(result) {
  const { data } = bloksPayload(result);
  if (!Array.isArray(data)) return '';
  for (const node of data) {
    const payload = node?.data;
    if (payload?.key !== 'CAA_ACCOUNT_ACCESS_CONTEXT:aac') continue;
    if (typeof payload.initial === 'string' && payload.initial.trim()) return payload.initial;
    const lispy = payload.initial_lispy;
    if (typeof lispy !== 'string') continue;
    const quote = lispy.indexOf('"');
    const value = quote === -1 ? '' : readJsonString(lispy, quote)?.value ?? '';
    if (value.trim()) return value;
  }
  return '';
}

// Fixed field names, types and counts only — never response values.
function summarizeCaaResponse(result) {
  const object = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {});
  const describe = (value) => ({
    type: value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value,
    ...(typeof value === 'string' ? { length: value.length, nonEmpty: Boolean(value.trim()) } : {}),
  });
  const root = object(result);
  const layout = object(root.layout);
  const payload = object(layout.bloks_payload);
  const { data } = payload;
  const nodes = Array.isArray(data) ? data : [];
  const contextNodes = nodes.map((node) => object(object(node).data)).filter((node) => node.key === 'CAA_ACCOUNT_ACCESS_CONTEXT:aac');
  const strings = allStrings(result);
  const markers = [
    'CAA_ACCOUNT_ACCESS_CONTEXT:aac',
    'CAA_LOGIN_FALLBACK:',
    apEntrypoint,
    apCodeEntry,
    apCodeEntryAsync,
    twoStepEntrypoint,
    'challenge_required',
    'needs_upgrade',
    'login_required',
  ].filter((marker) => strings.some((text) => text.includes(marker)));

  return {
    response: describe(result),
    layout: describe(root.layout),
    bloksPayload: describe(layout.bloks_payload),
    data: describe(data),
    dataNodeCount: nodes.length,
    action: describe(payload.action),
    status: typeof root.status === 'string' && ['ok', 'fail'].includes(root.status) ? root.status : describe(root.status),
    errorFields: Object.fromEntries(['message', 'error_type', 'error', 'errors', 'challenge'].map((key) => [key, describe(root[key])])),
    contextNodeCount: contextNodes.length,
    markers,
  };
}

// Find the login result Instagram embeds in a Bloks action on success.
function extractEmbeddedLogin(result) {
  const { action } = bloksPayload(result);
  if (typeof action !== 'string') return undefined;
  let index = action.indexOf('"');
  while (index !== -1) {
    const literal = readJsonString(action, index);
    if (literal?.value.includes('login_response')) {
      try {
        const raw = JSON.parse(literal.value);
        return {
          loginResponse: JSON.parse(raw.login_response),
          headers: JSON.parse(raw.headers || '{}'),
          rawCookies: raw.cookies ?? '',
        };
      } catch {
        /* not the payload we want; keep scanning */
      }
    }
    index = action.indexOf('"', literal ? literal.end : index + 1);
  }
  return undefined;
}

// --- the flow ----------------------------------------------------------------

// The library's cookie jar is request-promise's RequestJar, which wraps tough-cookie
// with promise-returning methods — the plain callback form is accepted and then never
// called, which hangs the login forever. Support both shapes, and never wait on either
// for more than a moment: a stuck jar must not become a stuck terminal.
function jarCall(jar, method, args) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value === undefined || value === null ? '' : value);
    };
    try {
      const result = jar[method](...args, (error, value) => finish(error ? '' : value));
      if (result && typeof result.then === 'function') result.then((value) => finish(value), () => finish(''));
    } catch {
      finish('');
    }
    setTimeout(() => finish(''), 1000);
  });
}

function jarSet(ig, cookie, url) {
  return jarCall(ig.state.cookieJar, 'setCookie', [cookie, url]);
}

class CaaLogin {
  constructor(ig) {
    this.ig = ig;
    this.usdid = crypto.randomUUID();
    this.usdidKid = base64Url(crypto.randomBytes(32));
    this.usdidKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.waterfallId = crypto.randomUUID();
    this.aac = '';
    this.attestationNonce = '';
    this.pending = null;
    this.transport = new CaaTransport(caaDomain);
  }

  get familyDeviceId() {
    return this.ig.state.phoneId;
  }

  get machineId() {
    return this.ig.state.extractCookie('mid')?.value ?? '';
  }

  async login(username, password, options = {}) {
    try {
      return await this.runLogin(username, password, options);
    } finally {
      this.transport.close();
    }
  }

  async submitCode(code) {
    try {
      return await this.runSubmitCode(code);
    } finally {
      this.transport.close();
    }
  }

  async runLogin(username, password, options = {}) {
    this.pending = null;
    await this.prepare(username);
    if (!this.aac) {
      return {
        status: 'error',
        error: 'Instagram did not return a login context (aac) — the CAA flow may have changed',
      };
    }

    let result;
    try {
      result = await this.sendLoginRequest(username, password);
    } catch (error) {
      if (error instanceof CaaHttpError && error.statusCode === 429) {
        return {
          status: 'error',
          error: 'instagram rate limited the login (429) — wait before trying again',
        };
      }
      throw error;
    }

    if (await this.applyLoginResponse(result)) return this.successOutcome(result);
    return this.routeVerification(result, options.otpMethod);
  }

  async runSubmitCode(code) {
    const pending = this.pending;
    if (!pending) return { status: 'error', error: 'no verification is pending' };
    const result =
      pending.kind === 'profile_code'
        ? await this.submitProfileCode(pending.submitContext, String(code).trim())
        : await this.submitTwoStepCode(pending, String(code).trim());

    if (await this.applyLoginResponse(result)) {
      this.pending = null;
      return this.successOutcome(result);
    }
    this.warnResponse('verification returned no session', result);
    return { status: 'error', error: 'instagram did not accept the verification code' };
  }

  successOutcome(result) {
    const user = extractEmbeddedLogin(result)?.loginResponse?.logged_in_user;
    return { status: 'success', username: typeof user?.username === 'string' ? user.username : undefined };
  }

  async routeVerification(result, preferredMethod) {
    const strings = allStrings(result);

    // Profile code challenge: Instagram emails/texts a one-time code.
    if (strings.some((text) => text.includes(apEntrypoint))) {
      const entryContext = extractAppParameter(result, apEntrypoint, 'context_data');
      if (entryContext) {
        const entry = await this.apEntrypoint(entryContext);
        const codeContext = extractAppParameter(entry, apCodeEntry, 'context_data');
        if (codeContext) {
          const codeEntry = await this.apCodeEntry(codeContext);
          const submitContext = extractAppParameter(codeEntry, apCodeEntryAsync, 'context_data');
          if (submitContext) {
            this.pending = { kind: 'profile_code', submitContext };
            return {
              status: 'code_required',
              method: 'security_code',
              message: 'instagram sent a security code to your email or phone — enter it below',
            };
          }
          this.warnResponse('profile-code screen missing submit context', codeEntry);
        } else {
          this.warnResponse('profile-code entrypoint missing code context', entry);
        }
      } else {
        this.warnResponse('profile-code redirect missing entry context', result);
      }
    }

    // Two-factor authentication (authenticator app, SMS, or backup code).
    const twoStepContext = this.extractTwoStepContext(result);
    if (twoStepContext) {
      const smsOn = this.flag(result, 'sms_two_factor_on');
      const totpOn = this.flag(result, 'totp_two_factor_on');
      let challenge;
      if (preferredMethod === 'sms' && smsOn) challenge = 'sms';
      else if (preferredMethod === 'totp' && totpOn) challenge = 'totp';
      else if (smsOn && !totpOn) challenge = 'sms';
      else if (preferredMethod === 'sms') challenge = 'sms';
      else challenge = 'totp';

      await this.openTwoStepScreens(twoStepContext, challenge);
      this.pending = { kind: 'two_step', context: twoStepContext, challenge };
      return {
        status: 'code_required',
        method: challenge === 'sms' ? 'sms' : 'totp',
        message:
          challenge === 'sms'
            ? 'instagram sent a verification code by SMS — enter it (or an 8-digit backup code)'
            : 'two-factor is on — enter the 6-digit code from your authenticator app (or an 8-digit backup code)',
      };
    }

    const markers = strings.filter((text) => text.startsWith('CAA_') && text.includes(':'));
    this.warnResponse('login returned no session or supported verification', result);
    return {
      status: 'error',
      error: markers.some((marker) => marker.startsWith('CAA_LOGIN_FALLBACK:'))
        ? 'instagram rejected this login — check the username and password, or try again later'
        : 'instagram did not return a session — if the credentials are right, wait before retrying; repeated attempts get rate limited',
    };
  }

  flag(result, key) {
    const value = findValue(result, key);
    if (typeof value === 'string') return ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
    return Boolean(value);
  }

  extractTwoStepContext(result) {
    const value = findValue(result, 'two_step_verification_context');
    if (typeof value === 'string' && value.trim()) return value.trim();
    const { action } = bloksPayload(result);
    if (typeof action !== 'string') return '';
    return extractAppParameter({ action }, twoStepEntrypoint, 'two_step_verification_context').trim();
  }

  // Apply an embedded login response to the client state.
  async applyLoginResponse(result) {
    const embedded = extractEmbeddedLogin(result);
    if (!embedded) return false;

    const header = (name) => Object.entries(embedded.headers).find(([key]) => key.toLowerCase() === name)?.[1];
    const authorization = header('ig-set-authorization');
    // An authorization ending in ':' carries no token.
    const hasAuthorization = Boolean(authorization && !authorization.endsWith(':'));
    if (hasAuthorization) this.ig.state.authorization = authorization;
    const wwwClaim = header('x-ig-set-www-claim');
    if (wwwClaim) this.ig.state.igWWWClaim = wwwClaim;

    let hasSessionCookie = false;
    for (const line of String(embedded.rawCookies).split(/\r?\n/)) {
      const cookie = line.replace(/^set-cookie:\s*/i, '').trim();
      if (!cookie) continue;
      await jarSet(this.ig, cookie, this.ig.state.constants.HOST);
      hasSessionCookie = hasSessionCookie || cookie.startsWith('sessionid=');
    }

    return hasAuthorization || hasSessionCookie;
  }

  warnResponse(stage, result) {
    say.warn(`login: ${stage} (${JSON.stringify(summarizeCaaResponse(result))})`);
  }

  async post(url, form, options = {}) {
    const execute = async () => {
      const cookieUrl = `https://${caaDomain}${url}`;
      const headers = { ...this.requestHeaders(), ...options.headers };
      const cookie = await this.cookieString(cookieUrl);
      if (cookie) headers.Cookie = cookie;

      const response = await this.transport.post(url, form, headers, { timeoutMs: options.timeoutMs });
      await this.updateState(response.headers, cookieUrl);
      // Let the client persist session state, exactly as library requests do.
      this.ig.request.end$.next();

      let result;
      try {
        result = JSON.parse(response.body);
      } catch {
        throw new CaaHttpError('POST', url, response);
      }
      // GraphQL and some Bloks responses carry no `status: ok`, so accept any HTTP 200.
      if (response.statusCode !== 200) {
        this.warnResponse(`POST ${url} rejected (HTTP ${response.statusCode})`, result);
        throw new CaaHttpError('POST', url, response);
      }
      return result;
    };

    if (!options.retryable) return execute();
    try {
      return await execute();
    } catch (error) {
      if (error instanceof CaaHttpError) throw error;
      debug(`POST ${url} failed (${error.message}); reconnecting and retrying once`);
      this.transport.close();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return execute();
    }
  }

  cookieString(url) {
    return jarCall(this.ig.state.cookieJar, 'getCookieString', [url]);
  }

  // Header set of the current Android app, as sent by instagrapi.
  requestHeaders() {
    const { state } = this.ig;
    const locale = state.language;
    const rand = (min, max) => crypto.randomInt(min, max);
    const headers = {
      'X-IG-App-Locale': locale,
      'X-IG-Device-Locale': locale,
      'X-IG-Mapped-Locale': locale,
      'X-Pigeon-Session-Id': `UFS-${state.pigeonSessionId}-1`,
      'X-Pigeon-Rawclienttime': (Date.now() / 1000).toFixed(3),
      'X-IG-Bandwidth-Speed-KBPS': (rand(2500000, 3000000) / 1000).toFixed(3),
      'X-IG-Bandwidth-TotalBytes-B': String(rand(5000000, 90000000)),
      'X-IG-Bandwidth-TotalTime-MS': String(rand(2000, 9000)),
      'X-IG-App-Startup-Country': locale.split('_')[1] ?? 'US',
      'X-Bloks-Version-Id': state.bloksVersionId,
      'X-IG-WWW-Claim': state.igWWWClaim ?? '0',
      'X-Bloks-Is-Layout-RTL': 'false',
      'X-Bloks-Is-Panorama-Enabled': 'true',
      'X-IG-Device-ID': state.uuid,
      'X-IG-Family-Device-ID': this.familyDeviceId,
      'X-IG-Android-ID': state.deviceId,
      'X-IG-Timezone-Offset': String(state.timezoneOffset),
      'X-IG-Connection-Type': 'WIFI',
      'X-IG-Capabilities': '3brTv10=',
      'X-IG-App-ID': state.fbAnalyticsApplicationId,
      Priority: 'u=3',
      'User-Agent': state.appUserAgent,
      'Accept-Language': locale.replace('_', '-'),
      'Accept-Encoding': 'gzip, deflate',
      'X-FB-HTTP-Engine': 'Tigon/MNS/TCP',
      'X-Tigon-Is-Retry': 'False',
      'X-Zero-Balance': 'INIT',
      'X-Zero-State': 'unknown',
      'Zero-HTTP-Network-Interface': 'wifi',
      'X-FB-Client-IP': 'True',
      'X-FB-Server-Cluster': 'True',
      'IG-INTENDED-USER-ID': '0',
      'X-IG-SALT-IDS': String(rand(1061162222, 1061262222)),
      'X-Meta-Usdid': this.usdidHeader(),
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    };
    if (this.machineId) headers['X-MID'] = this.machineId;
    if (state.authorization) headers.Authorization = state.authorization;
    return headers;
  }

  // Mirror the library's response handling for state headers and cookies.
  async updateState(headers, cookieUrl) {
    const { state } = this.ig;
    const header = (name) => (typeof headers[name] === 'string' ? headers[name] : undefined);

    await this.storeMachineId(header('ig-set-x-mid'));
    const wwwClaim = header('x-ig-set-www-claim');
    if (wwwClaim) state.igWWWClaim = wwwClaim;
    const authorization = header('ig-set-authorization');
    if (authorization && !authorization.endsWith(':')) state.authorization = authorization;

    const keyId = header('ig-set-password-encryption-key-id');
    if (keyId) state.passwordEncryptionKeyId = keyId;
    const pubKey = header('ig-set-password-encryption-pub-key');
    if (pubKey) state.passwordEncryptionPubKey = pubKey;

    const setCookie = headers['set-cookie'];
    for (const cookie of Array.isArray(setCookie) ? setCookie : []) {
      await jarSet(this.ig, cookie, cookieUrl);
    }
  }

  // Instagram now issues the machine id in an `ig-set-x-mid` header rather than a
  // `mid` cookie; store it where the library looks for it.
  async storeMachineId(mid) {
    if (typeof mid !== 'string' || !mid || this.machineId) return;
    await jarSet(this.ig, `mid=${mid}; Domain=.instagram.com; Path=/; Secure`, this.ig.state.constants.HOST);
  }

  async bloks(kind, name, parameters, headers = {}, options = {}) {
    const bloksVersion = this.ig.state.bloksVersionId;
    return this.post(
      `/api/v1/bloks/${kind}/${name}/`,
      {
        params: JSON.stringify(parameters),
        _uuid: this.ig.state.uuid,
        bk_client_context: JSON.stringify({ bloks_version: bloksVersion, styles_id: 'instagram' }),
        bloks_versioning_id: bloksVersion,
      },
      {
        headers: { 'X-FB-Friendly-Name': `IgApi: bloks/${kind}/${name}/`, ...headers },
        ...options,
      },
    );
  }

  // The RSA pair used for the `#PWD_INSTAGRAM:4:` envelope comes back on the response
  // HEADERS of launcher/sync, not in its body. qe/sync is the older carrier and now
  // answers 404 on this host, so launcher/sync goes first. Verified live: key id 226.
  async syncPasswordEncryptionKeys() {
    if (this.ig.state.passwordEncryptionPubKey) {
      this.ig.state.passwordEncryptionKeyId ??= 1;
      return;
    }
    const form = new URLSearchParams({ id: this.ig.state.uuid, server_config_retrieval: '1' }).toString();
    for (const [path, body] of [['/api/v1/launcher/sync/', form], ['/api/v1/qe/sync/', form]]) {
      try {
        const response = await this.transport.post(path, body, this.requestHeaders(), { timeoutMs: 15000 });
        await this.updateState(response.headers, `https://${caaDomain}${path}`);
        if (this.ig.state.passwordEncryptionPubKey) {
          debug(`password key from ${path} (id ${this.ig.state.passwordEncryptionKeyId})`);
          return;
        }
      } catch (error) {
        debug(`${path} key sync failed: ${error.message}`);
      }
    }
    debug('no password encryption key returned by launcher/sync or qe/sync');
  }

  async prepare(username) {
    await this.syncPasswordEncryptionKeys();
    await this.registerUsdid();
    await this.processClientData();
    await this.createAndroidKeystore();
    if (this.aac) await this.oauthTokenFetch(username);
  }

  usdidSign(message) {
    return crypto.sign('sha256', Buffer.from(message), this.usdidKeys.privateKey);
  }

  usdidHeader() {
    const signed = `${this.usdid}.${Math.floor(Date.now() / 1000) + usdidTokenTtl}`;
    return `${signed}.${base64Url(this.usdidSign(signed))}`;
  }

  async registerUsdid() {
    const appId = this.ig.state.fbAnalyticsApplicationId;
    const now = Math.floor(Date.now() / 1000);
    const publicKey = this.usdidKeys.publicKey.export({ type: 'spki', format: 'der' });
    const payload = base64Url(
      JSON.stringify({
        sub: this.usdid,
        iat: now,
        aud: appId,
        exp: now + usdidTokenTtl,
        pub: publicKey.toString('base64'),
        alg: 'ES256',
      }),
    );
    const protectedHeader = base64Url(
      JSON.stringify({ typ: 'JWT', alg: 'ES256', kid: this.usdidKid, aid: appId, ver: '1' }),
    );
    const token = base64Url(
      JSON.stringify({
        payload,
        signatures: [
          {
            protected: protectedHeader,
            signature: base64Url(this.usdidSign(`${protectedHeader}.${payload}`)),
          },
        ],
      }),
    );

    const friendlyName = 'IGUSDIDRegistrationMutation';
    try {
      const result = await this.post(
        '/graphql_www',
        {
          method: 'post',
          pretty: 'false',
          format: 'json',
          server_timestamps: 'true',
          locale: 'user',
          purpose: 'fetch',
          fb_api_req_friendly_name: friendlyName,
          client_doc_id: usdidRegistrationDocId,
          enable_canonical_naming: 'true',
          enable_canonical_variable_overrides: 'true',
          enable_canonical_naming_ambiguous_type_prefixing: 'true',
          variables: JSON.stringify({
            input: {
              usdid_token: { sensitive_string_value: token },
              fdid: { sensitive_string_value: this.familyDeviceId },
            },
          }),
        },
        {
          headers: {
            'X-FB-Friendly-Name': friendlyName,
            'X-Client-Doc-Id': usdidRegistrationDocId,
            'X-Root-Field-Name': 'usdid_registration',
            'X-Graphql-Client-Library': 'pando',
          },
          retryable: true,
        },
      );
      const data = result.data ?? {};
      const registration = Object.entries(data).find(([key]) => key.includes('usdid_registration'))?.[1];
      if (!registration?.success) debug('USDID registration did not report success');
    } catch (error) {
      // Not fatal on its own; the login request reports the real outcome.
      debug(`USDID registration failed: ${error.message}`);
    }
  }

  async processClientData() {
    verbose('step 1/4: account access context');
    this.waterfallId = crypto.randomUUID();
    const result = await this.bloks(
      'async_action',
      'com.bloks.www.bloks.caa.login.process_client_data_and_redirect',
      {
        is_from_logged_out: false,
        logged_out_user: '',
        qpl_join_id: null,
        family_device_id: this.familyDeviceId,
        device_id: this.ig.state.deviceId,
        offline_experiment_group: offlineExperimentGroup,
        waterfall_id: this.waterfallId,
        logout_source: '',
        show_internal_settings: false,
        last_auto_login_time: 0,
        disable_auto_login: false,
        qe_device_id: this.ig.state.uuid,
        use_auto_login_interstitial: true,
        disable_recursive_auto_login_interstitial: true,
        auto_login_interstitial_experiment_group_name: '',
        is_from_logged_in_switcher: false,
        switcher_logged_in_uid: '',
        account_list: [],
        blocked_uid: [],
        INTERNAL_INFRA_THEME: 'THREE_NEUTRAL_GRAY',
        layered_homepage_experiment_group: 'Deploy: Not in Experiment',
        launched_url: '',
        sim_phone_numbers: [],
        is_from_registration_reminder: false,
      },
      {},
      { retryable: true },
    );

    this.aac = extractLoginContext(result);
    if (!this.aac) this.warnResponse('preflight missing aac', result);
  }

  async createAndroidKeystore() {
    verbose('step 2/4: attestation nonce');
    const result = await this.post(
      '/api/v1/attestation/create_android_keystore/',
      { app_scoped_device_id: this.ig.state.uuid, key_hash: '' },
      { headers: { 'X-FB-Friendly-Name': 'IgApi: attestation/create_android_keystore/' }, retryable: true },
    );
    this.attestationNonce = typeof result.challenge_nonce === 'string' ? result.challenge_nonce : '';
  }

  networkInfo() {
    return {
      active_subscriptions_info: null,
      default_subscription_info: {
        network_type: null,
        is_data_roaming: 1,
        is_esim: null,
        is_gsm_roaming: 0,
        is_sim_sms_capable: null,
        is_mobile_data_enabled: 1,
        sim_carrier_id: 1,
        sim_carrier_id_name: null,
        sim_state: 5,
        sim_operator: '310260',
        sim_operator_name: 'T-Mobile',
        signal_strength: null,
        group_id_level_1: null,
        network_operator: '310260',
      },
      is_airplane_mode: 0,
      is_active_network_cellular: 0,
      is_device_sms_capable: 1,
      sim_count: 1,
      is_wifi: 1,
    };
  }

  async oauthTokenFetch(username) {
    verbose('step 3/4: credential preflight');
    await this.bloks(
      'async_action',
      'com.bloks.www.caa.login.oauth.token.fetch.async',
      {
        client_input_params: {
          username_input: username,
          si_device_param_network_info: this.networkInfo(),
          aac: this.aac,
          lois_settings: { lois_token: '' },
          cloud_trust_token: null,
          zero_balance_state: '',
          network_bssid: null,
        },
        server_params: {
          is_from_logged_out: 0,
          layered_homepage_experiment_group: 'Deploy: Not in Experiment',
          device_id: this.ig.state.deviceId,
          login_surface: 'login_home',
          waterfall_id: this.waterfallId,
          INTERNAL__latency_qpl_instance_id: Date.now(),
          is_platform_login: 0,
          login_entry_point: 'logged_out',
          INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
          family_device_id: this.familyDeviceId,
          offline_experiment_group: offlineExperimentGroup,
          access_flow_version: 'pre_mt_behavior',
          is_from_logged_in_switcher: 0,
          qe_device_id: this.ig.state.uuid,
        },
      },
      {},
      { retryable: true },
    );
  }

  async sendLoginRequest(username, password) {
    verbose('step 4/4: sending credentials');
    if (!this.ig.state.passwordEncryptionPubKey || !this.ig.state.passwordEncryptionKeyId) {
      await this.syncPasswordEncryptionKeys();
      if (!this.ig.state.passwordEncryptionPubKey || !this.ig.state.passwordEncryptionKeyId) {
        throw new Error('instagram did not provide a password encryption key — try again');
      }
    }

    const { encrypted, time } = await this.ig.account.encryptPassword(password);
    const textInputId = `${crypto.randomBytes(2).toString('hex')}ig`;
    const headers = {};
    if (this.attestationNonce) {
      headers['X-IG-Attest-Params'] = JSON.stringify({
        attestation: [
          {
            version: 2,
            type: 'keystore',
            errors: [attestationKeystoreError],
            challenge_nonce: this.attestationNonce,
            signed_nonce: '',
            key_hash: '',
          },
        ],
      });
    }

    return this.bloks(
      'async_action',
      'com.bloks.www.bloks.caa.login.async.send_login_request',
      {
        client_input_params: {
          blocked_uids: [],
          aac: this.aac,
          sim_phones: [],
          aymh_accounts: [],
          network_bssid: null,
          secure_family_device_id: '',
          has_granted_read_contacts_permissions: 0,
          auth_secure_device_id: '',
          has_whatsapp_installed: 0,
          si_device_param_network_info: this.networkInfo(),
          password: `#PWD_INSTAGRAM:4:${time}:${encrypted}`,
          sso_token_map_json_string: '',
          block_store_machine_id: '',
          ig_vetted_device_nonces: null,
          cloud_trust_token: null,
          event_flow: 'login_manual',
          password_contains_non_ascii: String(/[^\x00-\x7f]/.test(password)),
          client_known_key_hash: '',
          sso_accounts_auth_data: [],
          encrypted_msisdn: '',
          has_granted_read_phone_permissions: 0,
          app_manager_id: '',
          should_show_nested_nta_from_aymh: 0,
          device_id: this.ig.state.deviceId,
          zero_balance_state: '',
          login_attempt_count: 1,
          machine_id: this.machineId,
          flash_call_permission_status: {
            READ_PHONE_STATE: 'DENIED',
            READ_CALL_LOG: 'DENIED',
            ANSWER_PHONE_CALLS: 'DENIED',
          },
          accounts_list: [],
          gms_incoming_call_retriever_eligibility: 'eligible',
          family_device_id: this.familyDeviceId,
          fb_ig_device_id: [],
          device_emails: [],
          try_num: 1,
          lois_settings: { lois_token: '' },
          event_step: 'home_page',
          headers_infra_flow_id: '',
          openid_tokens: {},
          contact_point: username,
        },
        server_params: {
          should_trigger_override_login_2fa_action: 0,
          is_from_logged_out: 0,
          should_trigger_override_login_success_action: 0,
          login_credential_type: 'none',
          server_login_source: 'login',
          waterfall_id: this.waterfallId,
          two_step_login_type: 'one_step_login',
          login_source: 'Login',
          is_platform_login: 0,
          login_entry_point: 'logged_out',
          INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
          is_from_aymh: 0,
          offline_experiment_group: offlineExperimentGroup,
          is_from_landing_page: 0,
          left_nav_button_action: 'NONE',
          password_text_input_id: `${textInputId}:82`,
          is_from_empty_password: 0,
          is_from_msplit_fallback: 0,
          ar_event_source: 'login_home_page',
          qe_device_id: this.ig.state.uuid,
          username_text_input_id: `${textInputId}:81`,
          layered_homepage_experiment_group: 'Deploy: Not in Experiment',
          device_id: this.ig.state.deviceId,
          login_surface: 'login_home',
          INTERNAL__latency_qpl_instance_id: Date.now(),
          reg_flow_source: 'login_home_native_integration_point',
          is_caa_perf_enabled: 1,
          credential_type: 'password',
          is_from_password_entry_page: 0,
          caller: 'gslr',
          family_device_id: this.familyDeviceId,
          is_from_assistive_id: 0,
          access_flow_version: 'pre_mt_behavior',
          is_from_logged_in_switcher: 0,
        },
      },
      headers,
    );
  }

  // --- account recovery (forgot password) -----------------------------------
  //
  // The app's recovery screens are the same Bloks family as the login (~com.bloks.www.caa.ar.*).
  // search finds the account and returns the confirmation context, the confirmation
  // screen sends the code, submit_code carries it back — and a successful submit can
  // embed a full login response, exactly like a password login does.

  async recoverySearch(identifier) {
    verbose('recovery: looking up the account');
    return this.bloks('apps', 'com.bloks.www.caa.ar.search.async', {
      client_input_params: {
        search_query: identifier,
        text_input_id: `${crypto.randomBytes(2).toString('hex')}:40`,
        ig_android_qe_device_id: this.ig.state.uuid,
        is_whatsapp_installed: 0,
        android_build_type: 'release',
        headers_infra_flow_id: '',
      },
      server_params: {
        device_id: this.ig.state.deviceId,
        family_device_id: this.familyDeviceId,
        waterfall_id: this.waterfallId,
        event_request_id: crypto.randomUUID(),
        qe_device_id: this.ig.state.uuid,
        offline_experiment_group: offlineExperimentGroup,
        INTERNAL_INFRA_THEME: 'THREE_NEUTRAL_GRAY',
        INTERNAL__latency_qpl_instance_id: Date.now(),
        INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
      },
    });
  }

  // The "is this your account?" screen. Sending the code happens here.
  recoveryAuthenticationConfirmation(contextData) {
    return this.bloks('apps', 'com.bloks.www.caa.ar.authentication_confirmation', {
      client_input_params: {
        aac: this.aac,
        family_device_id: this.familyDeviceId,
        device_id: this.ig.state.deviceId,
        machine_id: this.machineId,
        is_whatsapp_installed: 0,
      },
      server_params: {
        context_data: contextData,
        INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
        INTERNAL__latency_qpl_instance_id: Date.now(),
        device_id: this.ig.state.uuid,
        offline_experiment_group: offlineExperimentGroup,
      },
    });
  }

  recoverySendCode(contextData) {
    return this.bloks('async_action', 'com.bloks.www.caa.ar.send_code.async', {
      client_input_params: {
        aac: this.aac,
        family_device_id: this.familyDeviceId,
        device_id: this.ig.state.deviceId,
        machine_id: this.machineId,
      },
      server_params: {
        context_data: contextData,
        device_id: this.ig.state.uuid,
        INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
        INTERNAL__latency_qpl_instance_id: Date.now(),
      },
    });
  }

  recoveryResendCode(contextData) {
    return this.bloks('async_action', 'com.bloks.www.caa.ar.resend_code.async', {
      client_input_params: { aac: this.aac, device_id: this.ig.state.deviceId, machine_id: this.machineId },
      server_params: { context_data: contextData, device_id: this.ig.state.uuid },
    });
  }

  // The code itself. A success can embed login_response — a working session.
  recoverySubmitCode(contextData, code) {
    return this.bloks('async_action', 'com.bloks.www.caa.ar.submit_code.async', {
      client_input_params: {
        auth_secure_device_id: '',
        aac: this.aac,
        code: String(code),
        family_device_id: this.familyDeviceId,
        device_id: this.ig.state.deviceId,
        machine_id: this.machineId,
        block_store_machine_id: '',
        should_trust_device: 1,
      },
      server_params: {
        context_data: contextData,
        device_id: this.ig.state.uuid,
        INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
        INTERNAL__latency_qpl_instance_id: Date.now(),
        offline_experiment_group: offlineExperimentGroup,
      },
    });
  }

  apEntrypoint(contextData) {
    return this.bloks('async_action', apEntrypoint, {
      client_input_params: {
        auth_secure_device_id: '',
        accounts_list: [],
        has_whatsapp_installed: 0,
        family_device_id: this.familyDeviceId,
        machine_id: this.machineId,
      },
      server_params: {
        use_open_instead_of_push: 0,
        context_data: contextData,
        INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
        INTERNAL__latency_qpl_instance_id: Date.now(),
        device_id: this.ig.state.uuid,
        use_close_instead_of_back: 0,
      },
    });
  }

  apCodeEntry(contextData) {
    return this.bloks('apps', apCodeEntry, {
      client_input_params: { aac: this.aac },
      server_params: {
        context_data: contextData,
        show_close_button: 0,
        device_id: this.ig.state.uuid,
        INTERNAL_INFRA_screen_id: 'generic_code_entry',
        is_dismissable: 1,
      },
    });
  }

  submitProfileCode(contextData, code) {
    return this.bloks('async_action', apCodeEntryAsync, {
      client_input_params: {
        auth_secure_device_id: '',
        aac: this.aac,
        code,
        family_device_id: this.familyDeviceId,
        device_id: this.ig.state.deviceId,
        machine_id: this.machineId,
      },
      server_params: {
        context_data: contextData,
        INTERNAL__latency_qpl_marker_id: latencyQplMarkerId,
        INTERNAL__latency_qpl_instance_id: Date.now(),
        device_id: this.ig.state.uuid,
      },
    });
  }

  async openTwoStepScreens(context, challenge) {
    const common = { two_step_verification_context: context, flow_source: 'two_factor_login' };
    await this.bloks('apps', twoStepEntrypoint, {
      client_input_params: { device_id: this.ig.state.deviceId, is_whatsapp_installed: 0, machine_id: this.machineId },
      server_params: { should_fallback_to_sms: 0, family_device_id: this.familyDeviceId, device_id: this.ig.state.deviceId, ...common },
    });
    await this.bloks('apps', 'com.bloks.www.two_step_verification.method_picker', {
      client_input_params: { is_whatsapp_installed: 0 },
      server_params: { should_fallback_to_sms: 0, device_id: this.ig.state.deviceId, ...common },
    });
    // Selecting the method also triggers the SMS send for SMS accounts.
    await this.selectTwoStepMethod(context, challenge);
  }

  selectTwoStepMethod(context, method) {
    return this.bloks('async_action', 'com.bloks.www.two_step_verification.method_picker.navigation.async', {
      client_input_params: { selected_method: method, cloud_trust_token: null, network_bssid: null },
      server_params: {
        should_fallback_to_sms: 0,
        device_id: this.ig.state.deviceId,
        spectra_reg_login_data: null,
        two_step_verification_context: context,
        flow_source: 'two_factor_login',
      },
    });
  }

  async submitTwoStepCode(pending, code) {
    const backupCode = code.replace(/[\s-]+/g, '');
    const isBackupCode = /^\d{8}$/.test(backupCode);
    const challenge = isBackupCode ? 'backup_codes' : pending.challenge;
    const common = { two_step_verification_context: pending.context, flow_source: 'two_factor_login' };
    if (isBackupCode) {
      await this.selectTwoStepMethod(pending.context, challenge);
      await this.bloks('apps', 'com.bloks.www.two_factor_login.enter_backup_code', {
        server_params: { device_id: this.ig.state.deviceId, ...common },
      });
    }

    return this.bloks('async_action', 'com.bloks.www.two_step_verification.verify_code.async', {
      client_input_params: {
        auth_secure_device_id: '',
        block_store_machine_id: '',
        code: isBackupCode ? backupCode : code,
        should_trust_device: 1,
        family_device_id: this.familyDeviceId,
        device_id: this.ig.state.deviceId,
        cloud_trust_token: null,
        network_bssid: null,
        machine_id: this.machineId,
      },
      server_params: {
        should_fallback_to_sms: 0,
        device_id: this.ig.state.deviceId,
        spectra_reg_login_data: null,
        challenge,
        ...common,
      },
    });
  }
}

// Replace the generated device with a current Android device. Kept as a named
// export for parity with upstream; the pick itself lives in compat.js.
function applyCurrentDevice(ig, seed) {
  ig.state.deviceString = compat.deviceFor(seed);
}

module.exports = {
  CaaHttpError,
  CaaTransport,
  CaaLogin,
  applyCurrentDevice,
  extractLoginContext,
  extractEmbeddedLogin,
  extractAppParameter,
  summarizeCaaResponse,
  base64Url,
};
