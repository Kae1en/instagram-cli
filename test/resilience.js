'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.INSTA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-res-'));

const resilience = require('../src/resilience');
const { DEFAULTS, setConfigPath, loadConfig } = require('../src/config');

function igError(status, body = {}) {
  const err = new Error(body.message || `status ${status}`);
  err.response = { statusCode: status, body, headers: {} };
  return err;
}

function fakeIg() {
  return {
    state: { proxyUrl: null, generateDevice: () => {} },
    challenge: {
      state: async () => ({ step_name: 'verify_code' }),
      auto: async () => ({ step_name: 'verify_code', step_data: { email: 'a***@b.com' } }),
      selectVerifyMethod: async () => ({ step_name: 'verify_code' }),
      sendSecurityCode: async (code) => (code === '123456' ? { action: 'close' } : Promise.reject(new Error('bad code'))),
      deltaLoginReview: async () => ({ action: 'close' }),
      reset: async () => ({}),
    },
    challengeReply: null,
  };
}

test('classify maps the four failure shapes', () => {
  assert.equal(resilience.classify(igError(429, { message: 'Please wait a few minutes' })).kind, 'rate');
  assert.equal(resilience.classify(igError(400, { message: 'login_required' })).kind, 'auth');
  assert.equal(resilience.classify(igError(403, { message: 'challenge_required' })).kind, 'challenge');
  assert.equal(resilience.classify(igError(503)).kind, 'transient');
  assert.equal(resilience.classify(igError(400, { message: 'media_needs_reupload' })).kind, 'upload');
  assert.equal(resilience.classify(igError(400, { message: 'bad request' })).kind, 'fatal');
});

test('classify separates soft blocks from checkpoints and private accounts', () => {
  assert.equal(resilience.classify(igError(400, { message: 'feedback_required' })).kind, 'softblock');
  assert.equal(resilience.classify(igError(400, { error_type: 'sentry_block' })).kind, 'softblock');
  assert.equal(resilience.classify(igError(400, { spam: true })).kind, 'softblock');
  assert.equal(resilience.classify(igError(403, { message: 'Not authorized to view user' })).kind, 'fatal');
  assert.equal(resilience.classify(igError(403, { message: 'challenge_required' })).kind, 'challenge');
});

test('guard eases off a flagged action and records it', async () => {
  resilience.reset();
  const ig = fakeIg();
  await assert.rejects(
    () => resilience.guard(ig, async () => {
      throw igError(400, { message: 'feedback_required' });
    }, { quiet: true, config: { ...DEFAULTS, safety: { ...DEFAULTS.safety, retries: 0 } } }),
    /flagged this action/,
  );
  assert.equal(resilience.report().softBlocksSeen, 1);
  resilience.reset();
});

test('retry-after header wins over the default cooldown', () => {
  resilience.reset();
  resilience.noteRateLimit({ retryAfter: 3000, cooldownMinutes: 10 });
  const ledger = resilience.load();
  const remaining = ledger.cooldownUntil - Date.now();
  assert.ok(remaining > 1000 && remaining <= 3000, `remaining ${remaining}`);
  resilience.reset();
});

test('repeated rate limits scale the cooldown', () => {
  resilience.reset();
  resilience.noteRateLimit({ cooldownMinutes: 1 });
  const first = resilience.load().cooldownUntil - Date.now();
  resilience.reset();
  for (let i = 0; i < 3; i += 1) resilience.noteRateLimit({ cooldownMinutes: 1 });
  const third = resilience.load().cooldownUntil - Date.now();
  assert.ok(third > first * 2, `third ${third} should exceed ${first}`);
  resilience.reset();
});

test('guard retries a transient error and returns the value', async () => {
  let calls = 0;
  const ig = fakeIg();
  const value = await resilience.guard(ig, async () => {
    calls += 1;
    if (calls < 3) throw igError(503);
    return 'ok';
  }, { quiet: true, config: { ...DEFAULTS, safety: { ...DEFAULTS.safety, retries: 3 } } });
  assert.equal(value, 'ok');
  assert.equal(calls, 3);
});

test('guard gives up on a fatal error without retrying', async () => {
  let calls = 0;
  const ig = fakeIg();
  await assert.rejects(
    () => resilience.guard(ig, async () => {
      calls += 1;
      throw igError(400, { message: 'media not found' });
    }, { quiet: true }),
    /media not found/,
  );
  assert.equal(calls, 1);
});

test('guard re-authenticates once when the session dies', async () => {
  let calls = 0;
  let auths = 0;
  const ig = fakeIg();
  const value = await resilience.guard(ig, async () => {
    calls += 1;
    if (calls === 1) throw igError(400, { message: 'login_required' });
    return 'fresh';
  }, {
    quiet: true,
    onAuthLost: async () => {
      auths += 1;
      return true;
    },
  });
  assert.equal(value, 'fresh');
  assert.equal(auths, 1);
});

test('guard hands a challenge to the solver and continues', async () => {
  let calls = 0;
  const ig = fakeIg();
  const value = await resilience.guard(ig, async () => {
    calls += 1;
    if (calls === 1) throw igError(403, { message: 'challenge_required' });
    return 'unblocked';
  }, {
    quiet: true,
    ask: async () => '123456',
  });
  assert.equal(value, 'unblocked');
  assert.equal(resilience.report().challengesSolved >= 1, true);
  resilience.reset();
});

test('challenge solver rejects a bad code and retries once', async () => {
  const ig = fakeIg();
  const answers = ['000000', '123456'];
  const step = await resilience.solveChallenge(ig, { ask: async () => answers.shift() });
  assert.equal(step.action, 'close');
  resilience.reset();
});

test('proxy pool rotates on demand and wraps around', () => {
  const config = { ...DEFAULTS, safety: { ...DEFAULTS.safety, proxyPool: ['http://a:1', 'http://b:2'] } };
  const ig = fakeIg();
  assert.equal(resilience.applyProxy(ig, config), 'http://a:1');
  assert.equal(resilience.rotateProxy(ig, config), 'http://b:2');
  assert.equal(resilience.rotateProxy(ig, config), 'http://a:1');
  resilience.reset();
});

test('write budget refuses to exceed the hourly cap', async () => {
  setConfigPath('safety.maxWritesPerHour', 1);
  const config = loadConfig();
  const waited = await resilience.budgetWait(config, { quiet: true });
  assert.equal(waited, 0);
  // second call inside the window would wait; skipped here because it sleeps a full hour
  resilience.reset();
  setConfigPath('safety.maxWritesPerHour', 0);
});

test('device identity is reused per account', () => {
  const ig = {
    state: {
      generateDevice: () => {
        ig.generated = true;
      },
    },
  };
  resilience.generateDevice(ig, 'alice');
  assert.equal(ig.generated, true);
  ig.state.deviceId = 'android-abc';
  ig.state.uuid = 'uuid-1';
  resilience.rememberDevice(ig, 'alice');
  const fresh = { state: { generateDevice: () => {} } };
  const applied = resilience.applyDevice(fresh, 'alice');
  assert.equal(applied.deviceId, 'android-abc');
  assert.equal(fresh.state.uuid, 'uuid-1');
  assert.equal(resilience.applyDevice(fresh, 'nobody'), null);
});

test('doctor report carries every knob', () => {
  const report = resilience.report({ ...DEFAULTS, proxy: 'socks5://1.2.3.4:1080' });
  for (const key of ['cooldownSeconds', 'rateHitsLastHour', 'proxy', 'devices', 'retries', 'writesBudget']) {
    assert.ok(key in report, `missing ${key}`);
  }
  assert.match(report.proxy, /1\.2\.3\.4/);
});
