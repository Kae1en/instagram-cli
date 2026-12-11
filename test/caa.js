'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.INSTA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-caa-'));

const { IgApiClient } = require('instagram-private-api');
const totp = require('../src/totp');
const caa = require('../src/caa');
const compat = require('../src/compat');

// --- authenticator codes -----------------------------------------------------

test('totp matches the RFC 6238 vectors', () => {
  // The RFC's secret is the ASCII string "12345678901234567890".
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totp.generate(secret, { digits: 8, timestamp: 59 * 1000 }), '94287082');
  assert.equal(totp.generate(secret, { digits: 8, timestamp: 1111111109 * 1000 }), '07081804');
  assert.equal(totp.generate(secret, { digits: 8, timestamp: 1234567890 * 1000 }), '89005924');
});

test('totp validates, verifies and counts down', () => {
  const secret = 'JBSWY3DPEHPK3PXP';
  assert.equal(totp.isValidSecret(secret), true);
  assert.equal(totp.isValidSecret('not-base32-here!'), false);
  assert.equal(totp.isValidSecret(''), false);
  assert.equal(totp.base32Decode(secret).length, 10);

  const now = 1700000000000;
  const code = totp.generate(secret, { timestamp: now });
  assert.equal(code.length, 6);
  assert.equal(totp.verify(code, secret, { timestamp: now }), true);
  // One step of drift is accepted, two is not.
  assert.equal(totp.verify(code, secret, { timestamp: now + 30000 }), true);
  assert.equal(totp.verify(code, secret, { timestamp: now + 60000 }), false);
  assert.ok(totp.secondsRemaining(30, now) > 0 && totp.secondsRemaining(30, now) <= 30);
});

// --- bloks response reading --------------------------------------------------

const AP_ID = 'com.bloks.www.ap.two_step_verification.entrypoint_async';

test('bloks app parameters are read out of the nested server_params map', () => {
  const map = `(f4i (dkc "server_params") (dkc (f4i (dkc "context_data") (dkc "CTX-1"))))`;
  const result = [{ text: `${JSON.stringify(AP_ID)}${map}` }];
  assert.equal(caa.extractAppParameter(result, AP_ID, 'context_data'), 'CTX-1');
  assert.equal(caa.extractAppParameter(result, 'com.bloks.www.absent', 'context_data'), '');
});

test('the login context is taken from the first non-empty aac node', () => {
  const result = {
    layout: {
      bloks_payload: {
        data: [
          { data: { key: 'CAA_ACCOUNT_ACCESS_CONTEXT:aac', initial: '' } },
          { data: { key: 'CAA_ACCOUNT_ACCESS_CONTEXT:aac', initial: 'the-context' } },
        ],
      },
    },
  };
  assert.equal(caa.extractLoginContext(result), 'the-context');
  assert.equal(caa.extractLoginContext({ layout: { bloks_payload: { data: [] } } }), '');
});

test('an embedded login response is recovered from the action string', () => {
  const raw = JSON.stringify({
    login_response: JSON.stringify({ logged_in_user: { username: 'alice' } }),
    headers: JSON.stringify({ 'ig-set-authorization': 'Bearer abc' }),
    cookies: 'sessionid=xyz; Domain=.instagram.com; Path=/',
  });
  const action = `(bk.action.core.Let (${JSON.stringify(raw)}))`;
  const result = { layout: { bloks_payload: { action } } };
  const embedded = caa.extractEmbeddedLogin(result);
  assert.equal(embedded.loginResponse.logged_in_user.username, 'alice');
  assert.equal(embedded.headers['ig-set-authorization'], 'Bearer abc');
  assert.match(embedded.rawCookies, /^sessionid=/);
  assert.equal(caa.extractEmbeddedLogin({ layout: { bloks_payload: { action: '(nothing)' } } }), undefined);
});

test('summaries describe shape without leaking values', () => {
  const secret = 'super-secret-value';
  const summary = caa.summarizeCaaResponse({
    status: 'fail',
    layout: { bloks_payload: { action: `CAA_LOGIN_FALLBACK:${secret}` } },
  });
  assert.equal(summary.status, 'fail');
  assert.ok(summary.markers.includes('CAA_LOGIN_FALLBACK:'));
  assert.doesNotMatch(JSON.stringify(summary), /super-secret-value/);
});

// --- library modernisation ---------------------------------------------------

test('the library is modernised to a current app identity', () => {
  const info = compat.applyConstants();
  const ig = new IgApiClient();
  assert.equal(ig.state.appVersion, compat.CONSTANTS.APP_VERSION);
  assert.equal(ig.state.appVersionCode, compat.CONSTANTS.APP_VERSION_CODE);
  assert.equal(ig.state.bloksVersionId, compat.CONSTANTS.BLOKS_VERSION_ID);
  assert.equal(info.APP_VERSION, compat.CONSTANTS.APP_VERSION);

  compat.modernise(ig);
  assert.match(ig.state.webUserAgent, /Chrome\/131\./);
  assert.match(ig.state.appUserAgent, new RegExp(`Instagram ${compat.CONSTANTS.APP_VERSION.replace(/\./g, '\\.')}`));
});

test('the device pick is current, deterministic and per account', () => {
  assert.equal(compat.deviceFor('alice'), compat.deviceFor('alice'));
  assert.ok(compat.DEVICES.includes(compat.deviceFor('alice')));
  const ig = new IgApiClient();
  compat.applyCurrentDevice(ig, 'alice');
  assert.match(ig.state.deviceString, /Android|^34\/14/);
  assert.ok(ig.state.deviceString.includes('Pixel') || ig.state.deviceString.includes('samsung'));
});

test('a caa login builds the android request header set', () => {
  const ig = new IgApiClient();
  compat.modernise(ig);
  ig.state.generateDevice('alice');
  const flow = new caa.CaaLogin(ig);
  const headers = flow.requestHeaders();
  assert.equal(headers['X-IG-App-ID'], ig.state.fbAnalyticsApplicationId);
  assert.equal(headers['X-IG-Device-ID'], ig.state.uuid);
  assert.equal(headers['X-Bloks-Version-Id'], compat.CONSTANTS.BLOKS_VERSION_ID);
  assert.equal(headers['X-Meta-Usdid'].split('.').length, 3);
  assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded; charset=UTF-8');
  flow.transport.close();
});
