'use strict';

// Modernise the bundled instagram-private-api.
//
// The published library still announces an old Android app (222.0.0.13.114) and a
// 2018 Chrome build in its web user agent. Instagram answers the legacy login
// endpoint with `needs_upgrade` ("Your version of Instagram is out of date") for
// versions like that, which is one of the reasons a password login can be refused
// outright.
//
// The constants live on a plain module object and the client reads them through
// getters, so setting them once at startup is equivalent to the patch-package
// patch upstream ships — without patching node_modules on install.
//
// Values come from supreme-gg-gg/instagram-cli (MIT), patches/instagram-private-api+1.46.1.patch.

const path = require('path');

const CONSTANTS = {
  APP_VERSION: '449.0.0.52.84',
  APP_VERSION_CODE: '1079242191',
  BLOKS_VERSION_ID: '799db3e387d7a21a19c72918b8698b6cd28a1516ade363792c100ed45a0f9f0b',
};

// The old samples run Android 6-8, which a 2024-era app version cannot be installed
// on. Format the library expects: sdk/release; dpi; resolution; manufacturer; model; device; cpu
const DEVICES = [
  '34/14; 480dpi; 1344x2992; Google/google; Pixel 8 Pro; husky; husky',
  '34/14; 420dpi; 1080x2400; Google/google; Pixel 8; shiba; shiba',
  '34/14; 420dpi; 1080x2340; samsung; SM-S921B; e1s; s5e9945',
];

const CHROME_VERSION = '131.0.6778.135';
const VENDOR = 'vendor/supreme-gg-gg-instagram-cli';

let applied = null;

function constantsPath() {
  // Resolve through the package itself so a hoisted or nested install both work.
  return require.resolve('instagram-private-api/dist/core/constants');
}

// Writes the modern values into the library's constants module. Idempotent.
function applyConstants() {
  if (applied) return applied;
  const constants = require(constantsPath());
  for (const [key, value] of Object.entries(CONSTANTS)) {
    constants[key] = value;
  }
  applied = { ...CONSTANTS, chrome: CHROME_VERSION, vendor: VENDOR, path: constantsPath() };
  return applied;
}

// Deterministic device pick, so one account keeps one phone across logins.
function deviceFor(seed) {
  const crypto = require('crypto');
  const index = crypto.createHash('md5').update(String(seed || 'insta')).digest().readUInt32BE(0) % DEVICES.length;
  return DEVICES[index];
}

function applyCurrentDevice(ig, seed) {
  if (!ig?.state) return null;
  const value = deviceFor(seed);
  ig.state.deviceString = value;
  return value;
}

// Give the client current constants, and a web user agent whose Chromium version
// is not from 2018. Neither touches a remembered fingerprint; the device string is
// applied separately, after generateDevice(), so a saved device still wins.
function modernise(ig, seed) {
  applyConstants();
  if (!ig?.state) return ig;
  if (!ig.state.deviceString) ig.state.deviceString = deviceFor(seed || 'insta');
  if (seed && !ig.state.__instaDevicePatched) {
    ig.state.deviceString = deviceFor(seed);
    ig.state.__instaDevicePatched = true;
  }
  if (!ig.state.__instaWebUaPatched) {
    ig.state.__instaWebUaPatched = true;
    // Own accessor shadows the prototype getter, so it tracks the live device.
    Object.defineProperty(ig.state, 'webUserAgent', {
      configurable: true,
      enumerable: false,
      get() {
        const { android_release, model } = this.devicePayload;
        return `Mozilla/5.0 (Linux; Android ${android_release}; ${model} Build/${this.build}; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/${CHROME_VERSION} Mobile Safari/537.36 ${this.appUserAgent}`;
      },
    });
  }
  return ig;
}

// `ig.account.login()` calls `qe.syncLoginExperiments()` first whenever the client has
// no password-encryption key, and `/api/v1/qe/sync/` now answers 404 — so every password
// login died before it ever reached the login endpoint. The RSA pair rides the response
// HEADERS of launcher/sync, but only on a request carrying the full CAA header set: a
// bare POST there answers 400 with no key at all. So the sync rides src/caa.js, which is
// the transport that already proves this works (verified live: key id 226).
// Required lazily — caa.js requires this module.
async function primePasswordKey(ig, { timeoutMs = 20000 } = {}) {
  if (!ig?.state) return false;
  if (ig.state.passwordEncryptionPubKey) return true;

  const { CaaLogin } = require('./caa');
  const flow = new CaaLogin(ig);
  let timer;
  const ceiling = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    await Promise.race([flow.syncPasswordEncryptionKeys(), ceiling]);
  } finally {
    clearTimeout(timer);
    try {
      flow.transport.close();
    } catch {}
  }
  return Boolean(ig.state.passwordEncryptionPubKey);
}

function report() {
  const info = applied || { ...CONSTANTS, chrome: CHROME_VERSION, vendor: VENDOR, path: 'not applied yet' };
  return {
    appVersion: info.APP_VERSION,
    appVersionCode: info.APP_VERSION_CODE,
    bloksVersionId: `${String(info.BLOKS_VERSION_ID).slice(0, 12)}…`,
    chrome: info.chrome,
    devices: DEVICES.length,
    vendor: VENDOR,
  };
}

module.exports = {
  CONSTANTS,
  DEVICES,
  CHROME_VERSION,
  VENDOR,
  devicePath: path.join(VENDOR, 'patches'),
  applyConstants,
  deviceFor,
  applyCurrentDevice,
  modernise,
  primePasswordKey,
  report,
};
