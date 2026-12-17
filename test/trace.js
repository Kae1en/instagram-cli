'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.INSTA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-trace-'));

const trace = require('../src/trace');
const pacing = require('../src/pacing');

function fakeIg({ fail = false, status = 200, body = { status: 'ok' } } = {}) {
  const ig = {
    request: {
      send: async () => {
        if (fail) {
          const err = new Error('Please wait a few minutes');
          err.response = { statusCode: status, body: { message: 'Please wait a few minutes' } };
          throw err;
        }
        return { statusCode: status, body };
      },
    },
  };
  return ig;
}

test('routes normalise ids and tokens to placeholders', () => {
  assert.equal(
    trace.normalize('https://i.instagram.com/api/v1/media/3141592653589793238_12345/comment/'),
    '/api/v1/media/:token/comment',
  );
  assert.equal(trace.normalize('/api/v1/users/3141592653/info/'), '/api/v1/users/:id/info');
  assert.equal(trace.normalize('/api/v1/accounts/login/?x=1'), '/api/v1/accounts/login');
});

test('endpoint classes follow the wire route and method', () => {
  assert.equal(trace.kindOf('/api/v1/accounts/login', 'POST'), 'login');
  assert.equal(trace.kindOf('/rupload_igphoto/f4c2', 'POST'), 'upload');
  assert.equal(trace.kindOf('/api/v1/direct_v2/threads/broadcast/text/', 'POST'), 'dm');
  assert.equal(trace.kindOf('/api/v1/media/1/like', 'POST'), 'write');
  assert.equal(trace.kindOf('/api/v1/feed/timeline/', 'GET'), 'read');
});

test('body keys are extracted from a signed payload and values are dropped', () => {
  const payload = JSON.stringify({ media_id: '999', caption_text: 'secret words' });
  const form = `signed_body=deadbeef.${encodeURIComponent(payload)}&ig_sig_key_version=4`;
  const keys = trace.bodyKeys(form);
  assert.ok(keys.includes('signed_body'));
  assert.ok(keys.includes('ig_sig_key_version'));
  assert.ok(keys.includes('body.media_id'));
  assert.ok(keys.includes('body.caption_text'));
  assert.doesNotMatch(keys.join(','), /secret words/);
});

test('attach records a successful call once and is idempotent', async () => {
  trace.clear();
  const ig = fakeIg();
  const first = trace.attach(ig);
  const second = trace.attach(ig);
  assert.equal(first, second);
  assert.equal(ig.request.__instaTrace, true);

  await ig.request.send({ url: '/api/v1/media/12345/like', method: 'POST', form: { media_id: '12345' } });
  trace.flush();

  const routes = trace.summary();
  const like = routes.find((row) => row.route === '/api/v1/media/:id/like');
  assert.ok(like, 'route recorded');
  assert.equal(like.count, 1);
  assert.equal(like.ok, 1);
  assert.equal(like.kind, 'write');

  const events = trace.recent(5);
  assert.equal(events.at(-1).status, 200);
  assert.ok(events.at(-1).ms >= 0);
  trace.clear();
});

test('a failed call is recorded with its status and error, then rethrown', async () => {
  trace.clear();
  const ig = fakeIg({ fail: true, status: 429 });
  trace.attach(ig);

  await assert.rejects(
    () => ig.request.send({ url: '/api/v1/friendships/create/3141592653/', method: 'POST' }),
    /wait a few minutes/,
  );
  trace.flush();

  const row = trace.summary().find((entry) => entry.route === '/api/v1/friendships/create/:id');
  assert.ok(row);
  assert.equal(row.fail, 1);
  assert.equal(row.lastStatus, 429);
  assert.match(row.lastError, /wait a few minutes/);
  // The pacer learned from the answer rather than waiting for a second failure.
  const gap = pacing.report().classes.find((entry) => entry.kind === 'write');
  assert.ok(gap.hits >= 1, 'pacing recorded a limit');
  trace.clear();
});

test('clear wipes both the events and the aggregated map', async () => {
  const ig = fakeIg();
  trace.attach(ig);
  await ig.request.send({ url: '/api/v1/accounts/current_user/', method: 'GET' });
  trace.flush();
  assert.ok(trace.summary().length >= 1);
  trace.clear();
  assert.equal(trace.summary().length, 0);
  assert.equal(trace.recent(10).length, 0);
});

// A POST that is not a write: the recovery lookup is a login-class read. Left in the
// write class, one 429 there widened the write gap to thirteen minutes and every
// following write command sat in silence before its first request.
test('recovery lookup and account recovery routes classify as login, not write', () => {
  const { kindOf } = require('../src/trace');
  assert.equal(kindOf('/api/v1/users/lookup/', 'POST'), 'login');
  assert.equal(kindOf('/api/v1/accounts/send_password_reset/', 'POST'), 'login');
  assert.equal(kindOf('/api/v1/web/accounts/account_recovery_send_ajax/', 'POST'), 'login');
  // A real write is still a write.
  assert.equal(kindOf('/api/v1/media/123/like/', 'POST'), 'write');
  assert.equal(kindOf('/api/v1/friendships/create/42/', 'POST'), 'write');
});
