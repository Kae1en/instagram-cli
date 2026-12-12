'use strict';

// An emulated Android Instagram client, speaking the private mobile API directly.
//
// This is not a wrapper around `instagram-private-api`'s repositories. It is the layer
// underneath them: device identity, the header set the current app actually sends, the
// `signed_body` envelope, HTTP/2 with the TLS profile an Android client negotiates, and
// a cookie jar that can be handed to (or taken from) the library so both see one session.
//
// Why it exists: the library pins an old identity in places, applies its own retry and
// signing decisions, and hides routes behind typed repositories. When a route needs to be
// hit exactly as the app hits it — a Bloks action, a launcher sync, an endpoint nobody has
// wrapped yet — this is the thing to reach for. `insta android call` exposes it directly.
//
// Measured facts this file encodes:
//   - `launcher/sync` returns the password RSA pair on *headers*, and only when the full
//     app header set is present. A bare POST answers 400 with no key.
//   - `qe/sync` is 404 on this host. Nothing here ever calls it.
//   - The password envelope is `#PWD_INSTAGRAM:4:<ts>:<b64>`, sealed with that RSA pair.
//   - HTTP/2 over TLS 1.3 only; the app does not negotiate 1.2.
//
// Identity is deterministic per account: the same seed always produces the same phone,
// so a session keeps one fingerprint instead of looking like a new device every run.

const crypto = require('crypto');
const http2 = require('http2');

const { say } = require('./util');
const compat = require('./compat');

const HOST = 'i.instagram.com';
const APP_ID = '567067343352427';
const LOCALE = 'en_US';
const COUNTRY = 'US';

// A phone that could plausibly be running the pinned app version. Screen, dpi and cpu are
// part of the identity Instagram sees — `deviceString` alone is not enough.
const PROFILES = [
  {
    deviceString: '34/14; 480dpi; 1344x2992; Google/google; Pixel 8 Pro; husky; husky',
    manufacturer: 'Google',
    model: 'Pixel 8 Pro',
    build: 'UQ1A.240205.004',
    androidRelease: '14',
    sdk: '34',
    dpi: 480,
    resolution: '1344x2992',
    cpu: 'husky',
  },
  {
    deviceString: '34/14; 420dpi; 1080x2400; Google/google; Pixel 8; shiba; shiba',
    manufacturer: 'Google',
    model: 'Pixel 8',
    build: 'UQ1A.240205.004',
    androidRelease: '14',
    sdk: '34',
    dpi: 420,
    resolution: '1080x2400',
    cpu: 'shiba',
  },
  {
    deviceString: '34/14; 420dpi; 1080x2340; samsung; SM-S921B; e1s; s5e9945',
    manufacturer: 'samsung',
    model: 'SM-S921B',
    build: 'UP1A.231005.007',
    androidRelease: '14',
    sdk: '34',
    dpi: 420,
    resolution: '1080x2340',
    cpu: 's5e9945',
  },
  {
    deviceString: '33/13; 450dpi; 1080x2400; Xiaomi; 2211133G; marble; qcom',
    manufacturer: 'Xiaomi',
    model: '2211133G',
    build: 'TKQ1.221114.001',
    androidRelease: '13',
    sdk: '33',
    dpi: 450,
    resolution: '1080x2400',
    cpu: 'qcom',
  },
];

function pick(seed) {
  const digest = crypto.createHash('md5').update(String(seed || 'insta')).digest();
  return PROFILES[digest.readUInt32BE(0) % PROFILES.length];
}

class AndroidClient {
  /**
   * @param {object} ig an IgApiClient — supplies the cookie jar, the signing keys and the
   *   locale/timezone the rest of the CLI already uses, so both clients agree.
   * @param {object} [options]
   * @param {string} [options.seed] identity seed, normally the account handle
   * @param {string} [options.host] override the API host
   */
  constructor(ig, options = {}) {
    this.ig = ig;
    this.host = options.host || HOST;
    this.seed = options.seed || 'insta';
    this.origin = `https://${this.host}`;
    this.session = null;
    // The version and Bloks id live on the library's constants module; patch them before
    // anything here reads APP_VERSION, or the identity announces a 2018 build.
    compat.applyConstants();
    this.identity = this.buildIdentity(this.seed);
    this.requestCount = 0;
    this.lastResponse = null;
  }

  // The whole fingerprint, derived from one seed so it survives restarts. Every id is a
  // hash slice of the seed: the same account always wakes up on the same phone, with the
  // same install identity, instead of looking like a new device on every run.
  buildIdentity(seed) {
    const profile = pick(seed);
    const digest = crypto.createHash('sha256').update(String(seed)).digest();
    const hex = digest.toString('hex');
    const slice = (start, len) => hex.slice(start, start + len);

    // RFC-4122 v4 shaped, but sourced from the seed so it is stable.
    const uuidFrom = (offset) =>
      `${slice(offset, 8)}-${slice(offset + 8, 4)}-4${slice(offset + 13, 3)}-` +
      `${((parseInt(slice(offset + 16, 1), 16) & 0x3) | 0x8).toString(16)}${slice(offset + 17, 3)}-${slice(offset + 20, 12)}`;

    const roll = (a, b) => a + (digest[0] % (b - a + 1));
    return {
      profile,
      uuid: uuidFrom(0),
      phoneId: uuidFrom(24),
      familyDeviceId: uuidFrom(8),
      clientSessionId: uuidFrom(32).slice(0, 36),
      // 16 hex: the Android install id. 64 hex after the prefix: the app's own id.
      androidId: slice(40, 16),
      deviceId: `android-${slice(0, 40)}`,
      adid: uuidFrom(16),
      machineId: slice(48, 32),
      jazoest: `2${[...slice(56, 16)].reduce((sum, ch) => sum + ch.charCodeAt(0), 0)}`,
      locale: LOCALE,
      country: COUNTRY,
      timezoneOffset: '0',
      bandwidth: {
        kbps: String(roll(2500000, 3100000) / 1000),
        totalBytes: String(roll(5000000, 90000000)),
        totalTimeMs: String(roll(2000, 9000)),
      },
    };
  }

  get userAgent() {
    const p = this.identity.profile;
    const constants = require('../node_modules/instagram-private-api/dist/core/constants');
    const version = constants.APP_VERSION;
    return (
      `Instagram ${version} Android (${p.androidRelease}/${p.sdk}; ${p.dpi}dpi; ` +
      `${p.resolution}; ${p.manufacturer}; ${p.model}; ${p.cpu}; en_US; ${constants.APP_VERSION_CODE})`
    );
  }

  // The header set the current app sends. Order matters to nothing on the wire, but the
  // presence of every one of these does: omitting the Bloks or Pigeon headers changes the
  // answer on several routes.
  headers(extra = {}) {
    const id = this.identity;
    const constants = require('../node_modules/instagram-private-api/dist/core/constants');
    const state = this.ig.state;
    const rand = (min, max) => crypto.randomInt(min, max);

    const headers = {
      Host: this.host,
      'User-Agent': this.userAgent,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Accept-Language': 'en-US',
      'Accept-Encoding': 'gzip, deflate',
      'X-IG-App-ID': APP_ID,
      'X-IG-App-Locale': id.locale,
      'X-IG-Device-Locale': id.locale,
      'X-IG-Mapped-Locale': id.locale,
      'X-IG-Device-ID': id.uuid,
      'X-IG-Family-Device-ID': id.familyDeviceId,
      'X-IG-Android-ID': id.deviceId,
      'X-IG-Timezone-Offset': id.timezoneOffset,
      'X-IG-Connection-Type': 'WIFI',
      'X-IG-Capabilities': '3brTv10=',
      'X-IG-Bandwidth-Speed-KBPS': id.bandwidth.kbps,
      'X-IG-Bandwidth-TotalBytes-B': id.bandwidth.totalBytes,
      'X-IG-Bandwidth-TotalTime-MS': id.bandwidth.totalTimeMs,
      'X-IG-App-Startup-Country': id.country,
      'X-IG-SALT-IDS': String(rand(1061162222, 1061262222)),
      'X-IG-WWW-Claim': state?.igWWWClaim || '0',
      'X-Bloks-Version-Id': constants.BLOKS_VERSION_ID,
      'X-Bloks-Is-Layout-RTL': 'false',
      'X-Bloks-Is-Panorama-Enabled': 'true',
      'X-Pigeon-Session-Id': `UFS-${state?.pigeonSessionId || id.clientSessionId}-1`,
      'X-Pigeon-Rawclienttime': (Date.now() / 1000).toFixed(3),
      'X-FB-HTTP-Engine': 'Tigon/MNS/TCP',
      'X-FB-Client-IP': 'True',
      'X-FB-Server-Cluster': 'True',
      'X-Tigon-Is-Retry': 'False',
      'X-Zero-Balance': 'INIT',
      'X-Zero-State': 'unknown',
      'Zero-HTTP-Network-Interface': 'wifi',
      'IG-INTENDED-USER-ID': this.cookieUserId(),
      'X-MID': id.machineId,
      Priority: 'u=3',
    };

    if (state?.authorization) headers.Authorization = state.authorization;
    return { ...headers, ...extra };
  }

  // `state.cookieUserId` throws when the jar has no `ds_user_id` cookie — which is the
  // normal state before a login — so it is read defensively, never directly.
  cookieUserId() {
    try {
      return this.ig.state.cookieUserId || '0';
    } catch {
      return '0';
    }
  }

  // --- signing ---------------------------------------------------------------

  // `signed_body = <hex hmac-sha256(seed, json)>.<json>` with the key version alongside.
  // The seed is the library's signature key, so a body signed here verifies the same as
  // one signed by `ig.request.sign`.
  sign(payload) {
    const state = this.ig.state;
    const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const signature = crypto.createHmac('sha256', state.signatureKey).update(json).digest('hex');
    return {
      ig_sig_key_version: state.signatureVersion,
      signed_body: `${signature}.${json}`,
    };
  }

  // `SIGNATURE.<b64(data)>` used by a handful of newer routes (direct, search typing).
  breadcrumb(size) {
    const state = this.ig.state;
    const term = crypto.randomInt(2, 4) * 1000 + size + crypto.randomInt(15, 21) * 1000;
    const textChangeEventCount = Math.round(size / crypto.randomInt(2, 4)) || 1;
    const data = `${size} ${term} ${textChangeEventCount} ${Date.now()}`;
    const signature = Buffer.from(
      crypto.createHmac('sha256', state.userBreadcrumbKey).update(data).digest('hex'),
    ).toString('base64');
    return `${signature}\n${Buffer.from(data).toString('base64')}\n`;
  }

  // --- transport -------------------------------------------------------------

  connect() {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    this.close();
    this.session = http2.connect(this.origin, {
      ALPNProtocols: ['h2'],
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      // The app negotiates a modern, narrow cipher set. The narrower the profile, the
      // less it looks like a Node client on the far side of the handshake.
      ciphers: 'TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256',
      ecdhCurve: 'X25519:P-256',
      sigalgs: 'ecdsa_secp256r1_sha256:ecdsa_secp384r1_sha384:rsa_pss_rsae_sha256',
      settings: {
        headerTableSize: 65536,
        enablePush: false,
        maxConcurrentStreams: 1000,
        initialWindowSize: 6291456,
        maxHeaderListSize: 262144,
      },
    });
    this.session.on('error', () => this.close());
    return this.session;
  }

  close() {
    if (!this.session) return;
    try {
      if (!this.session.closed && !this.session.destroyed) this.session.close();
    } catch {
      /* already gone */
    }
    this.session = null;
  }

  request(method, path, { headers = {}, body, timeoutMs = 30000 } = {}) {
    const session = this.connect();
    return new Promise((resolve, reject) => {
      const stream = session.request({
        [http2.constants.HTTP2_HEADER_METHOD]: method,
        [http2.constants.HTTP2_HEADER_PATH]: path,
        ...Object.fromEntries(
          Object.entries(this.headers(headers)).map(([name, value]) => [name.toLowerCase(), String(value)]),
        ),
        ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
      });

      const chunks = [];
      let responseHeaders = {};
      let settled = false;

      stream.setTimeout(timeoutMs, () => {
        if (settled) return;
        settled = true;
        stream.close(http2.constants.NGHTTP2_CANCEL);
        this.close();
        reject(new Error(`${method} ${path.split('?')[0]} timed out after ${timeoutMs}ms`));
      });

      stream.on('response', (received) => {
        responseHeaders = received;
      });
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('error', (error) => {
        if (settled) return;
        settled = true;
        this.close();
        reject(error);
      });
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        let raw = Buffer.concat(chunks);
        const encoding = responseHeaders['content-encoding'];
        try {
          if (encoding === 'gzip') raw = require('zlib').gunzipSync(raw);
          else if (encoding === 'deflate') raw = require('zlib').inflateSync(raw);
          else if (encoding === 'br') raw = require('zlib').brotliDecompressSync(raw);
        } catch (error) {
          reject(new Error(`could not decode ${encoding} response: ${error.message}`));
          return;
        }
        const response = {
          statusCode: Number(responseHeaders[':status']),
          headers: responseHeaders,
          body: raw.toString('utf8'),
          method,
          path,
        };
        this.requestCount += 1;
        this.lastResponse = response;
        this.adoptHeaders(response);
        resolve(response);
      });
      stream.end(body);
    });
  }

  // Harvest the state headers the app keeps: www-claim, authorization, password key, mid.
  adoptHeaders(response) {
    const header = (name) => (typeof response.headers[name] === 'string' ? response.headers[name] : undefined);
    const state = this.ig.state;
    const wwwClaim = header('x-ig-set-www-claim');
    if (wwwClaim) state.igWWWClaim = wwwClaim;
    const authorization = header('ig-set-authorization');
    if (authorization && !authorization.endsWith(':')) state.authorization = authorization;
    const keyId = header('ig-set-password-encryption-key-id');
    if (keyId) state.passwordEncryptionKeyId = keyId;
    const pubKey = header('ig-set-password-encryption-pub-key');
    if (pubKey) state.passwordEncryptionPubKey = pubKey;
    const mid = header('ig-set-x-mid');
    if (mid) this.identity.machineId = mid;
  }

  async cookieHeader() {
    try {
      const value = await this.ig.state.cookieJar.getCookieString(this.origin);
      return value || '';
    } catch {
      return '';
    }
  }

  // --- calls -----------------------------------------------------------------

  /**
   * Hit any private endpoint.
   * @param {string} method GET or POST
   * @param {string} path e.g. '/api/v1/launcher/sync/'
   * @param {object} [options]
   * @param {object} [options.form] form fields (POST)
   * @param {object} [options.query] query string (GET, or appended to POST path)
   * @param {boolean} [options.signed] wrap the form in the signed_body envelope
   * @param {object} [options.headers] extra headers
   * @param {number} [options.timeoutMs]
   * @param {boolean} [options.cookies] send the jar (default true)
   */
  async call(method, path, options = {}) {
    const { form, query, signed = false, headers = {}, timeoutMs = 30000, cookies = true } = options;
    const upper = String(method || 'GET').toUpperCase();

    let pathWithQuery = path;
    if (query && Object.keys(query).length) {
      const search = new URLSearchParams(
        Object.entries(query).map(([key, value]) => [key, String(value)]),
      ).toString();
      pathWithQuery += (path.includes('?') ? '&' : '?') + search;
    }

    let body;
    if (upper !== 'GET' && upper !== 'HEAD') {
      const payload = signed ? this.sign(form || {}) : form || {};
      body = new URLSearchParams(payload).toString();
    }

    const extra = { ...headers };
    if (cookies) {
      const cookie = await this.cookieHeader();
      if (cookie) extra.Cookie = cookie;
    }

    const response = await this.request(upper, pathWithQuery, { headers: extra, body, timeoutMs });
    return this.parse(response);
  }

  parse(response) {
    let json = null;
    const text = response.body || '';
    // Pigeon-style `for (;;);` prefixes show up on a few endpoints.
    const cleaned = text.startsWith('for (;;);') ? text.slice(9) : text;
    try {
      json = JSON.parse(cleaned);
    } catch {
      json = null;
    }
    return { ...response, json, text: cleaned };
  }

  get(path, query, options = {}) {
    return this.call('GET', path, { ...options, query });
  }

  post(path, form, options = {}) {
    return this.call('POST', path, { ...options, form });
  }

  // A POST whose body is the signed envelope — the shape most write endpoints expect.
  postSigned(path, form, options = {}) {
    return this.call('POST', path, { ...options, form, signed: true });
  }

  // --- helpers the CLI uses --------------------------------------------------

  async probe(routes) {
    const results = [];
    for (const route of routes) {
      const { method = 'GET', path, form, signed = false, query } = route;
      try {
        const response = await this.call(method, path, { form, signed, query, timeoutMs: 15000 });
        const body = response.json || {};
        results.push({
          path,
          method,
          status: response.statusCode,
          ok: response.statusCode === 200 && body.status !== 'fail',
          errorType: body.error_type || body.message || null,
          bytes: (response.body || '').length,
        });
      } catch (error) {
        results.push({
          path,
          method,
          status: 0,
          ok: false,
          errorType: error.message.slice(0, 120),
          bytes: 0,
        });
      }
    }
    return results;
  }

  report() {
    const p = this.identity.profile;
    return {
      host: this.host,
      userAgent: this.userAgent,
      device: `${p.manufacturer} ${p.model}`,
      android: p.androidRelease,
      sdk: p.sdk,
      screen: `${p.resolution} @ ${p.dpi}dpi`,
      build: p.build,
      ids: {
        deviceId: this.identity.deviceId,
        androidId: this.identity.androidId,
        uuid: this.identity.uuid,
        phoneId: this.identity.phoneId,
        familyDeviceId: this.identity.familyDeviceId,
        machineId: this.identity.machineId,
      },
      requests: this.requestCount,
    };
  }
}

// Routes that are worth probing on any session, grouped by what they prove.
const ROUTES = {
  identity: [
    { method: 'GET', path: '/api/v1/accounts/current_user/', query: { edit: 'true' } },
    { method: 'GET', path: '/api/v1/users/self/info/' },
    { method: 'GET', path: '/api/v1/launcher/sync/' },
  ],
  feed: [
    { method: 'GET', path: '/api/v1/feed/timeline/' },
    { method: 'GET', path: '/api/v1/feed/reels_tray/' },
    { method: 'GET', path: '/api/v1/discover/explore/' },
  ],
  social: [
    { method: 'GET', path: '/api/v1/friendships/following/' },
    { method: 'GET', path: '/api/v1/direct_v2/inbox/' },
    { method: 'GET', path: '/api/v1/news/inbox/' },
  ],
  config: [
    { method: 'POST', path: '/api/v1/launcher/sync/', form: { id: '', server_config_retrieval: '1' } },
    { method: 'POST', path: '/api/v1/qe/sync/', form: { id: '' } },
  ],
};

module.exports = {
  AndroidClient,
  PROFILES,
  ROUTES,
  HOST,
  APP_ID,
  pick,
};
