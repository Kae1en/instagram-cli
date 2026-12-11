'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.INSTA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-login-'));

const client = require('../src/client');
const browser = require('../src/browser');
const { loadSession } = require('../src/config');
const { IgApiClient } = require('instagram-private-api');

function fakeIg() {
  const ig = new IgApiClient();
  ig.account.currentUser = async () => ({ pk: '42', username: 'fixture' });
  ig.account.login = async () => { throw new Error('should not be called'); };
  return ig;
}

test('web fallback keeps the supplied password and saves re-auth credentials', async (t) => {
  t.mock.method(browser, 'findChrome', () => null);
  t.mock.method(browser, 'webLogin', async ({ identifier, password }) => {
    assert.equal(identifier, 'fixture@example.com');
    assert.equal(password, 'secret');
    return {
      cookies: [
        { name: 'sessionid', value: 'sid', domain: '.instagram.com', secure: true },
        { name: 'csrftoken', value: 'token', domain: '.instagram.com', secure: true },
      ],
      user: { pk: '42', username: 'fixture' },
    };
  });
  client.setClientFactory(() => fakeIg());
  t.after(() => client.setClientFactory(null));

  const result = await client.loginWithWeb({ identifier: 'fixture@example.com', password: 'secret' });
  assert.equal(result.user.username, 'fixture');
  assert.equal(result.ig.state.cookieUserId, '42');

  // This is the exact persist/remember pair used by the login command.
  client.rememberCredentials({ username: result.user.username, password: 'secret' });
  const session = loadSession();
  assert.equal(session.username, 'fixture');
  assert.equal(session.auth.username, 'fixture');
  assert.equal(session.auth.password, 'secret');
  assert.equal(session.auth.method, 'api');
  assert.ok(session.state.cookies);
});

test('browser fallback is scoped to infrastructure failures', async (t) => {
  t.mock.method(browser, 'findChrome', () => null);
  t.mock.method(browser, 'webLogin', async () => ({
    cookies: [
      { name: 'sessionid', value: 'sid', domain: '.instagram.com', secure: true },
      { name: 'csrftoken', value: 'token', domain: '.instagram.com', secure: true },
    ],
    user: { pk: '42', username: 'fixture' },
  }));
  client.setClientFactory(() => fakeIg());
  t.after(() => client.setClientFactory(null));

  // Same command path as `insta login -u ... -p ...` with no Chrome installed.
  const result = await client.login({ username: 'fixture@example.com', password: 'secret' });
  assert.equal(result.method, 'web');
  assert.equal(result.user.username, 'fixture');
});

test('bad credentials do not fall through to another login route', async (t) => {
  t.mock.method(browser, 'findChrome', () => null);
  const calls = [];
  t.mock.method(browser, 'webLogin', async () => {
    calls.push('web');
    throw new Error('bad password');
  });
  await assert.rejects(
    () => client.loginWithWeb({ identifier: 'fixture', password: 'wrong' }),
    /bad password/,
  );
  assert.deepEqual(calls, ['web']);
});

test('the web session carries cookies and csrf into every ajax call', async () => {
  const calls = [];
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    const setCookie =
      calls.length === 1
        ? ['csrftoken=abc123; Domain=.instagram.com; Path=/', 'mid=xyz; Domain=.instagram.com; Path=/']
        : ['csrftoken=abc123; Domain=.instagram.com; Path=/'];
    return {
      status: 200,
      headers: { getSetCookie: () => setCookie },
      text: async () => JSON.stringify({ status: 'ok' }),
    };
  };

  const session = await browser.createWebSession({ fetchImpl: fakeFetch });
  assert.equal(session.csrf, 'abc123');
  assert.match(session.cookieHeader(), /csrftoken=abc123/);

  const result = await session.post('/api/v1/web/accounts/account_recovery_send_ajax/', { query: 'someone' });
  assert.equal(result.status, 200);
  const sent = calls.at(-1);
  assert.equal(sent.options.method, 'POST');
  assert.equal(sent.options.headers['x-csrftoken'], 'abc123');
  assert.equal(sent.options.headers['x-ig-app-id'], '936619743392459');
  assert.equal(sent.options.headers['x-requested-with'], 'XMLHttpRequest');
  assert.equal(sent.options.body, 'query=someone');
  assert.match(sent.options.headers.cookie, /csrftoken=abc123/);
});

test('login refusals are explained with the next step to take', () => {  assert.match(
    browser.loginFailure({ status: 400, body: { message: 'bad_password' } }).message,
    /password is wrong.*--sessionid/,
  );
  assert.match(
    browser.loginFailure({ status: 403, body: { checkpoint_url: 'https://www.instagram.com/challenge/' } }).message,
    /checkpoint required.*challenge/,
  );
  assert.match(
    browser.loginFailure({ status: 429, body: {} }).message,
    /rate limited/,
  );
  assert.match(
    browser.loginFailure({ status: 400, body: { authenticated: false } }).message,
    /rejected the login \(http 400\).*--browser.*--sessionid/,
  );
});
