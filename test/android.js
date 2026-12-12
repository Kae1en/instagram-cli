'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { AndroidClient, ROUTES, pick, PROFILES } = require('../src/android');
const { IgApiClient } = require('instagram-private-api');

// A real IgApiClient supplies the cookie jar, the signing keys and the locale. Nothing
// here reaches the network: the transport is replaced per test.
function client(seed = 'fixture') {
  const ig = new IgApiClient();
  ig.state.generateDevice(seed);
  ig.state.language = 'en_US';
  return new AndroidClient(ig, { seed });
}

test('the fingerprint is deterministic per seed and distinct across seeds', () => {
  const a = client('someone');
  const b = client('someone');
  const other = client('someone-else');

  assert.deepEqual(a.identity, b.identity);
  assert.notEqual(a.identity.uuid, other.identity.uuid);
  assert.notEqual(a.identity.deviceId, other.identity.deviceId);
});

test('the identity carries both android ids with the lengths the app sends', () => {
  const { identity } = client('someone');
  assert.match(identity.androidId, /^[0-9a-f]{16}$/);
  assert.match(identity.deviceId, /^android-[0-9a-f]{40}$/);
  assert.match(identity.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(identity.jazoest, /^2\d+$/);
});

test('the device profile is a real phone from the pinned list', () => {
  const { identity } = client('someone');
  assert.ok(PROFILES.includes(identity.profile));
  assert.equal(identity.profile, pick('someone'));
});

test('the user agent announces the pinned app, sdk and dpi', () => {
  const instance = client('someone');
  const constants = require('../node_modules/instagram-private-api/dist/core/constants');
  const ua = instance.userAgent;
  assert.match(ua, /^Instagram \d+\.\d+\.\d+\.\d+\.\d+ Android /);
  assert.ok(ua.includes(instance.identity.profile.androidRelease));
  assert.ok(ua.includes(constants.APP_VERSION_CODE));
  assert.ok(ua.includes(`${instance.identity.profile.dpi}dpi`));
});

test('the header set has every state-bearing header and never mentions qe/sync', () => {
  const instance = client('someone');
  const headers = instance.headers();

  for (const name of [
    'X-IG-App-ID',
    'X-IG-Device-ID',
    'X-IG-Android-ID',
    'X-IG-Family-Device-ID',
    'X-Bloks-Version-Id',
    'X-Pigeon-Session-Id',
    'X-MID',
    'IG-INTENDED-USER-ID',
    'User-Agent',
    'Content-Type',
  ]) {
    assert.ok(headers[name], `missing ${name}`);
  }

  assert.equal(headers['X-IG-Device-ID'], instance.identity.uuid);
  assert.equal(headers['X-IG-Android-ID'], instance.identity.deviceId);
  assert.equal(headers['IG-INTENDED-USER-ID'], '0', 'no session yet, so the claim is 0');
  assert.ok(!JSON.stringify(headers).includes('qe/sync'));
});

test('a signed body is the hex hmac of the json, with the key version beside it', () => {
  const instance = client('someone');
  const payload = { username: 'someone', _csrftoken: 'csrf' };
  const signed = instance.sign(payload);

  const key = instance.ig.state.signatureKey;
  const expected = crypto.createHmac('sha256', key).update(JSON.stringify(payload)).digest('hex');

  assert.equal(signed.ig_sig_key_version, instance.ig.state.signatureVersion);
  assert.equal(signed.signed_body, `${expected}.${JSON.stringify(payload)}`);
  assert.equal(signed.signed_body.split('.').length, 2);
});

test('the breadcrumb is signature newline base64 payload newline', () => {
  const instance = client('someone');
  const crumb = instance.breadcrumb(42);
  const parts = crumb.split('\n');

  assert.equal(parts.length, 3);
  assert.equal(parts[2], '');
  const decoded = Buffer.from(parts[1], 'base64').toString('utf8');
  assert.match(decoded, /^42 \d+ \d+ \d+$/);
  assert.ok(parts[0].length > 0);
});

test('a call builds the query string, the form body and the cookie header', async () => {
  const instance = client('someone');
  let seen = null;
  instance.request = async (method, path, options) => {
    seen = { method, path, options };
    return { statusCode: 200, headers: {}, body: '{"status":"ok"}', method, path };
  };

  const response = await instance.call('POST', '/api/v1/thing/', {
    form: { a: '1', b: 'two words' },
    query: { x: '3' },
  });

  assert.equal(seen.method, 'POST');
  assert.equal(seen.path, '/api/v1/thing/?x=3');
  assert.equal(new URLSearchParams(seen.options.body).get('b'), 'two words');
  assert.equal(response.json.status, 'ok');
  assert.equal(instance.requestCount, 0, 'the stubbed transport does not count');
});

test('a signed call wraps the form instead of sending it plainly', async () => {
  const instance = client('someone');
  let body = null;
  instance.request = async (method, path, options) => {
    body = new URLSearchParams(options.body);
    return { statusCode: 200, headers: {}, body: '{}', method, path };
  };

  await instance.postSigned('/api/v1/write/', { target: '42' });
  assert.ok(body.get('signed_body'));
  assert.equal(body.get('ig_sig_key_version'), instance.ig.state.signatureVersion);
  assert.ok(body.get('signed_body').endsWith('.{"target":"42"}'));
});

test('the pigeon prefixed body is parsed, not left as text', async () => {
  const instance = client('someone');
  instance.request = async (method, path) => ({
    statusCode: 200,
    headers: {},
    body: 'for (;;);{"status":"ok","value":7}',
    method,
    path,
  });

  const response = await instance.get('/api/v1/thing/');
  assert.equal(response.json.value, 7);
  assert.equal(response.text.startsWith('for'), false);
});

test('a json body that is not json stays as text instead of throwing', async () => {
  const instance = client('someone');
  instance.request = async (method, path) => ({
    statusCode: 500,
    headers: {},
    body: '<html>nope</html>',
    method,
    path,
  });

  const response = await instance.get('/api/v1/thing/');
  assert.equal(response.json, null);
  assert.equal(response.text, '<html>nope</html>');
});

test('state headers are adopted off any reply', async () => {
  const instance = client('someone');
  instance.adoptHeaders({
    headers: {
      'x-ig-set-www-claim': 'hmac-claim',
      'ig-set-authorization': 'Bearer abc',
      'ig-set-password-encryption-key-id': '226',
      'ig-set-password-encryption-pub-key': '-----BEGIN PUBLIC KEY-----',
      'ig-set-x-mid': 'mid-from-header',
    },
  });

  assert.equal(instance.ig.state.igWWWClaim, 'hmac-claim');
  assert.equal(instance.ig.state.authorization, 'Bearer abc');
  assert.equal(instance.ig.state.passwordEncryptionKeyId, '226');
  assert.ok(instance.ig.state.passwordEncryptionPubKey.includes('PUBLIC KEY'));
  assert.equal(instance.identity.machineId, 'mid-from-header');
});

test('an authorization ending in a colon is not adopted — that is a logout', () => {
  const instance = client('someone');
  instance.adoptHeaders({ headers: { 'ig-set-authorization': 'Bearer dead:' } });
  assert.equal(instance.ig.state.authorization || '', '');
});

test('probe reports one row per route and never throws on a failure', async () => {
  const instance = client('someone');
  instance.call = async (method, path) => {
    if (path === '/bad/') throw new Error('connexion refused');
    return { statusCode: 200, headers: {}, body: '{"status":"ok"}', json: { status: 'ok' }, method, path };
  };

  const rows = await instance.probe([
    { method: 'GET', path: '/good/' },
    { method: 'GET', path: '/bad/' },
  ]);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].ok, true);
  assert.equal(rows[1].ok, false);
  assert.equal(rows[1].status, 0);
  assert.match(rows[1].errorType, /connexion refused/);
});

test('the probe groups cover identity, feed, social and config', () => {
  assert.deepEqual(Object.keys(ROUTES).sort(), ['config', 'feed', 'identity', 'social']);
  for (const routes of Object.values(ROUTES)) {
    assert.ok(routes.length > 0);
    for (const route of routes) assert.match(route.path, /^\/api\//);
  }
});

test('the report names the phone, the ua and every id', () => {
  const report = client('someone').report();
  assert.equal(report.device, `${client('someone').identity.profile.manufacturer} ${client('someone').identity.profile.model}`);
  assert.ok(report.userAgent.startsWith('Instagram '));
  for (const key of ['deviceId', 'androidId', 'uuid', 'phoneId', 'familyDeviceId', 'machineId']) {
    assert.ok(report.ids[key], `missing ${key}`);
  }
});
