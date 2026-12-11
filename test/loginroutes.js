'use strict';

const test = require('node:test');
const assert = require('node:assert');

const routes = require('../src/loginroutes');

// The login page is served as HTML with its runtime config inline; these fixtures are
// trimmed copies of the real shapes (lsd, rollout_hash, device_id, csrftoken cookie).
const PAGE = `<!DOCTYPE html><html><body><script>requireLazy(["HasteSupportData"],function(m){m.handle({});});
__bootstrap_data = {"lsd":"lsd-fixture","rollout_hash":"1058625904","device_id":"DEV-FIXTURE","__hsdp":":228","__hblp":"1217"};
</script></body></html>`;

function fakeFetch({ loginReply, twoFactorReply, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (!options.method) {
      return {
        status: 200,
        headers: { getSetCookie: () => ['csrftoken=csrf-fixture; Domain=.instagram.com; Path=/', 'mid=mid-fixture; Domain=.instagram.com; Path=/'] },
        text: async () => PAGE,
      };
    }
    const reply = url.includes('two_factor') ? twoFactorReply : loginReply;
    const body = typeof reply === 'function' ? reply(options) : reply;
    return {
      status: body.status || 200,
      headers: { getSetCookie: () => body.cookies || [] },
      text: async () => JSON.stringify(body.body ?? body),
    };
  };
  return { fetchImpl, calls };
}

test('the web password envelope is base64, version 0, with a timestamp', () => {
  const envelope = routes.encPassword('hunter2', 1700000000000);
  assert.equal(envelope, `#PWD_INSTAGRAM_BROWSER:0:1700000000000:${Buffer.from('hunter2').toString('base64')}`);
  // Round-trips back to the plaintext, which is what the server does.
  assert.equal(Buffer.from(envelope.split(':').at(-1), 'base64').toString(), 'hunter2');
});

test('jazoest is the csrftoken character-code sum with a leading 2', () => {
  // 'abc' -> 97+98+99 = 294
  assert.equal(routes.jazoest('abc'), '2294');
  assert.equal(routes.jazoest(''), '20');
});

test('the login page is scraped for lsd, rollout and device id', async () => {
  const { fetchImpl } = fakeFetch();
  const session = await routes.openLoginPage({ fetchImpl });
  assert.equal(session.csrf, 'csrf-fixture');
  assert.equal(session.lsd, 'lsd-fixture');
  assert.equal(session.rolloutHash, '1058625904');
  assert.equal(session.deviceId, 'DEV-FIXTURE');
  assert.match(session.cookieHeader(), /csrftoken=csrf-fixture/);
});

test('a successful web login carries the sprinkle fields and returns cookies', async () => {
  const { fetchImpl, calls } = fakeFetch({
    loginReply: {
      body: { user: true, authenticated: true, username: 'fixture' },
      cookies: ['sessionid=sid-fixture; Domain=.instagram.com; Path=/; HttpOnly', 'ds_user_id=42; Domain=.instagram.com; Path=/'],
    },
  });

  const result = await routes.webLogin({ identifier: 'fixture', password: 'secret', fetchImpl, quiet: true });
  assert.equal(result.route, 'web');
  assert.ok(result.cookies.some((cookie) => cookie.name === 'sessionid' && cookie.value === 'sid-fixture'));
  assert.ok(result.cookies.some((cookie) => cookie.name === 'ds_user_id'));

  const post = calls.at(-1);
  const form = new URLSearchParams(post.options.body);
  assert.equal(form.get('username'), 'fixture');
  assert.match(form.get('enc_password'), /^#PWD_INSTAGRAM_BROWSER:0:\d+:c2VjcmV0$/);
  assert.equal(form.get('lsd'), 'lsd-fixture');
  assert.equal(form.get('jazoest'), routes.jazoest('csrf-fixture'));
  assert.equal(form.get('stopDeletionNonce'), '');
  // trustedDeviceRecords is what turns this route into an HTTP 500 — it must stay out.
  assert.equal(form.get('trustedDeviceRecords'), null);
  assert.equal(post.options.headers['x-ig-app-id'], '936619743392459');
  assert.equal(post.options.headers['x-ig-www-claim'], '0');
  assert.equal(post.options.headers['x-requested-with'], 'XMLHttpRequest');
});

test('wrong credentials are named as such, not as a missing account', async () => {
  const { fetchImpl } = fakeFetch({ loginReply: { body: { user: true, authenticated: false, status: 'ok' } } });
  await assert.rejects(
    () => routes.webLogin({ identifier: 'fixture', password: 'wrong', fetchImpl, quiet: true }),
    (error) => {
      assert.equal(error.kind, 'bad_credentials');
      assert.match(error.message, /did not match/);
      return true;
    },
  );
});

test('two-factor goes to the endpoint that exists and answers', async () => {
  const { fetchImpl, calls } = fakeFetch({
    loginReply: {
      body: {
        user: true,
        authenticated: false,
        two_factor_required: true,
        two_factor_info: { two_factor_identifier: 'two-factor-1', username: 'fixture', totp_two_factor_on: true },
      },
    },
    twoFactorReply: {
      body: { user: true, authenticated: true, username: 'fixture' },
      cookies: ['sessionid=after-2fa; Domain=.instagram.com; Path=/'],
    },
  });

  const result = await routes.webLogin({
    identifier: 'fixture',
    password: 'secret',
    fetchImpl,
    quiet: true,
    onTwoFactor: async () => '123456',
  });

  assert.equal(result.route, 'web+2fa');
  const twoFactorCall = calls.find((call) => call.url.includes('two_factor'));
  assert.ok(twoFactorCall.url.endsWith('/api/v1/web/accounts/login/ajax/two_factor/'));
  const form = new URLSearchParams(twoFactorCall.options.body);
  assert.equal(form.get('verification_code'), '123456');
  assert.equal(form.get('identifier'), 'two-factor-1');
  assert.equal(form.get('trust_this_device'), '1');
  // The 404 path must never be used again.
  assert.doesNotMatch(twoFactorCall.url, /two_factor_login\/ajax/);
});

test('a saved TOTP secret answers the 2FA step without prompting', async () => {
  const totp = require('../src/totp');
  const secret = 'JBSWY3DPEHPK3PXP';
  const { fetchImpl, calls } = fakeFetch({
    loginReply: {
      body: {
        user: true,
        authenticated: false,
        two_factor_required: true,
        two_factor_info: { two_factor_identifier: 'tfid', username: 'fixture' },
      },
    },
    twoFactorReply: { body: { authenticated: true, user: true }, cookies: ['sessionid=s; Path=/'] },
  });

  await routes.webLogin({ identifier: 'fixture', password: 'secret', fetchImpl, quiet: true, totpSecret: secret, totp });
  const form = new URLSearchParams(calls.find((call) => call.url.includes('two_factor')).options.body);
  assert.equal(form.get('verification_method'), '3');
  assert.match(form.get('verification_code'), /^\d{6}$/);
});

test('classify maps every refusal it can see, and defaults to bad credentials', () => {
  assert.equal(routes.classify({ status: 200, body: { authenticated: true } }).ok, true);
  assert.equal(routes.classify({ status: 200, body: { authenticated: false } }).kind, 'bad_credentials');
  assert.equal(routes.classify({ status: 200, body: { two_factor_required: true } }).kind, '2fa');
  assert.equal(routes.classify({ status: 400, body: { message: 'challenge_required' } }).kind, 'checkpoint');
  assert.equal(routes.classify({ status: 400, body: { error_type: 'needs_upgrade' } }).kind, 'needs_upgrade');
  assert.equal(routes.classify({ status: 429, body: {} }).kind, 'ratelimit');
  assert.equal(routes.classify({ status: 400, body: { message: 'feedback_required' } }).kind, 'flagged');
  assert.equal(routes.classify({ status: 502, body: {} }).kind, 'server');
});

test('a probe lists the web and app answers side by side', async (t) => {
  t.mock.method(routes, 'webLogin', async () => {
    const error = new Error('instagram refused fixture — the handle/email and password did not match.');
    error.kind = 'bad_credentials';
    throw error;
  });
  const probe = await routes.probeRoutes({ identifier: 'fixture', password: 'wrong' });
  assert.deepEqual(
    probe.results.map((entry) => [entry.route, entry.verdict]),
    [
      ['web', 'bad_credentials'],
      ['app', 'needs_upgrade'],
    ],
  );
});
