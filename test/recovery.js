'use strict';

const test = require('node:test');
const assert = require('node:assert');

const recovery = require('../src/recovery');

// A stand-in for IgApiClient shaped exactly as far as recovery.js reads it:
// state fields, request.send, account.encryptPassword.
function fakeClient(handler) {
  const calls = [];
  const ig = {
    state: {
      uuid: 'uuid-1',
      phoneId: 'phone-1',
      deviceId: 'android-1',
      cookieCsrfToken: 'csrf-1',
      cookieUserId: '',
      bloksVersionId: 'bloks-1',
      passwordEncryptionPubKey: 'pubkey',
      passwordEncryptionKeyId: 1,
    },
    account: {
      encryptPassword: () => ({ encrypted: 'cipher', time: 1700000000 }),
    },
    request: {
      send: async (options) => {
        calls.push(options);
        const body = await handler(options.url, options.form);
        if (body instanceof Error) throw body;
        return { body, headers: {} };
      },
    },
    calls,
  };
  return ig;
}

test('lookup resolves a username, its channels and the masked contact', async () => {
  const ig = fakeClient((url) => {
    assert.equal(url, recovery.PATHS.lookup);
    return {
      status: 'ok',
      user: { pk: 42, username: 'someone', full_name: 'Some One' },
      can_email_reset: true,
      can_sms_reset: false,
      obfuscated_email: 's***@gmail.com',
      corrected_input: 'someone',
    };
  });

  const found = await recovery.lookup({ ig, query: '@someone' });
  assert.equal(found.identity.username, 'someone');
  assert.equal(found.identity.userId, '42');
  assert.equal(found.identity.canEmail, true);
  assert.equal(found.identity.canSms, false);
  assert.equal(found.identity.email, 's***@gmail.com');
  assert.equal(ig.calls[0].form.q, 'someone');
  assert.equal(ig.calls[0].form.skip_recovery, '1');
});

test('a reset code is requested over the signed-out web session', async () => {
  const seen = [];
  const fakeFetch = async (url, options = {}) => {
    seen.push({ url, options });
    const setCookie = ['csrftoken=web-csrf; Domain=.instagram.com; Path=/'];
    return {
      status: 200,
      headers: { getSetCookie: () => setCookie },
      text: async () => JSON.stringify({ status: 'ok', contact_point: 'j***@gmail.com' }),
    };
  };

  const session = await require('../src/browser').createWebSession({ fetchImpl: fakeFetch });
  const sent = await recovery.sendCode({ query: 'someone', session });

  assert.equal(sent.ok, true);
  assert.equal(sent.contact, 'j***@gmail.com');
  const post = seen.at(-1);
  assert.equal(post.options.method, 'POST');
  assert.equal(post.options.headers['x-csrftoken'], 'web-csrf');
  assert.match(post.options.body, /email_or_username=someone/);
  assert.match(post.options.body, /recaptcha_challenge_field=/);
});

test('the code verify reply is mined for its nested challenge context', async () => {
  const ig = fakeClient((url, form) => {
    assert.equal(url, recovery.PATHS.codeVerify);
    assert.equal(form.recover_code, '123456');
    // The context sits behind an array and a wrapper object on purpose.
    return {
      status: 'ok',
      step: { screens: [{ payload: { challenge_context: 'opaque-context', cni: 'CNI', nonce_code: 'n-1' } }] },
    };
  });

  const state = await recovery.verifyCode({ ig, query: 'someone', code: '123 456' });
  assert.equal(state.challengeContext, 'opaque-context');
  assert.equal(state.cni, 'CNI');
  assert.equal(state.status, 'ok');
});

test('code_login carries the context when verify does not', async () => {
  const ig = fakeClient((url) => {
    if (url === recovery.PATHS.codeLogin) {
      return { status: 'ok', challenge_context: 'from-code-login', user_id: '99' };
    }
    return { status: 'ok' };
  });

  const state = await recovery.codeLogin({ ig, query: 'someone', code: '123456' });
  assert.equal(state.challengeContext, 'from-code-login');
  assert.equal(state.userId, '99');
  assert.equal(ig.calls[0].form.source, 'account_recover_code');
});

test('both reset link shapes parse to uidb36 and token', () => {
  const long = recovery.parseLink(
    'https://instagram.com/accounts/password/reset/confirm/?uidb36=abc123&token=tok-9:one_click_login_email&v=1',
  );
  assert.equal(long.uidb36, 'abc123');
  assert.equal(long.token, 'tok-9');
  assert.equal(long.source, 'one_click_login_email');

  const short = recovery.parseLink('https://www.instagram.com/_n/emaillogin?uid=def456&token=tok-7&auto_send=0');
  assert.equal(short.uidb36, 'def456');
  assert.equal(short.token, 'tok-7');

  assert.equal(recovery.parseLink('not a link'), null);
});

test('redeeming the link returns the password challenge context', async () => {
  const ig = fakeClient((url, form) => {
    assert.equal(url, recovery.PATHS.passwordReset);
    assert.equal(form.uidb36, 'abc123');
    assert.equal(form.token, 'tok-9');
    return { status: 'ok', uri: 'https://i.instagram.com/challenge/42/n-1/', nonce_code: 'n-1', challenge_context: 'ctx' };
  });

  const state = await recovery.redeemLink({ ig, link: 'https://instagram.com/accounts/password/reset/confirm/?uidb36=abc123&token=tok-9' });
  assert.equal(state.challengeContext, 'ctx');
  assert.equal(state.uri, 'https://i.instagram.com/challenge/42/n-1/');
});

test('the password write seals both fields and echoes the context unchanged', async () => {
  const ig = fakeClient((url, form) => {
    assert.equal(url, recovery.PATHS.takeChallenge);
    assert.equal(form.challenge_context, 'ctx');
    assert.equal(form.enc_new_password1, form.enc_new_password2);
    assert.match(form.enc_new_password1, /^#PWD_INSTAGRAM:4:1700000000:cipher$/);
    assert.equal(form.has_follow_up_screens, '0');
    assert.equal(form.bloks_versioning_id, 'bloks-1');
    return { status: 'ok', action: 'close' };
  });

  const written = await recovery.takeChallenge({ ig, challengeContext: 'ctx', password: 'n3w-pass' });
  assert.equal(written.ok, true);
  assert.equal(written.action, 'close');
});

test('a refused write reports why', async () => {
  const ig = fakeClient(() => ({ status: 'fail', message: 'password too weak', error_type: 'bad_password' }));
  const written = await recovery.takeChallenge({ ig, challengeContext: 'ctx', password: 'x' });
  assert.equal(written.ok, false);
  assert.match(recovery.describe(written.body), /refused the new password/);
});

test('the full flow runs lookup, send, verify and write in order', async () => {
  const order = [];
  const ig = fakeClient((url) => {
    order.push(url);
    if (url === recovery.PATHS.lookup) return { status: 'ok', user: { pk: 42, username: 'someone' } };
    if (url === recovery.PATHS.codeVerify) return { status: 'ok', challenge_context: 'ctx' };
    if (url === recovery.PATHS.takeChallenge) return { status: 'ok', action: 'close' };
    return { status: 'ok' };
  });

  const web = {
    post: async (path) => {
      order.push(path);
      return { status: 200, body: { status: 'ok', contact_point: 's***@gmail.com' }, cookies: [] };
    },
  };

  const result = await recovery.recover({
    ig,
    query: 'someone',
    code: '123456',
    password: 'n3w-pass',
    transport: 'web',
    quiet: true,
    session: web,
  });

  assert.equal(result.status, 'password_set');
  // A supplied code means no reset request is sent, and nothing on the web surface runs.
  assert.deepEqual(order, [recovery.PATHS.lookup, recovery.PATHS.codeVerify, recovery.PATHS.takeChallenge]);
});

test('a code is requested when none was supplied, and the flow pauses for it', async () => {
  const ig = fakeClient(() => ({ status: 'ok' }));
  const web = { post: async () => ({ status: 200, body: { status: 'ok', contact_point: 's***@gmail.com' }, cookies: [] }) };

  const result = await recovery.recover({ ig, query: 'someone', transport: 'web', quiet: true, session: web });
  assert.equal(result.status, 'code_required');
  assert.equal(result.method, 'web');
});

test('a refused send is reported without pretending a code went out', async () => {
  const ig = fakeClient(() => ({ status: 'ok' }));
  const web = {
    post: async () => ({ status: 200, body: { status: 'fail', message: 'No users found' }, cookies: [] }),
  };
  // The mobile fallbacks fail too, so the whole send is a refusal.
  ig.request.send = async (options) => {
    ig.calls.push(options);
    throw Object.assign(new Error('no users found'), { response: { body: { status: 'fail', message: 'No users found' } } });
  };

  const sent = await recovery.sendCode({ ig, query: 'ghost', transport: 'auto', session: web });
  assert.equal(sent.ok, false);
  assert.match(sent.message, /No users found|does not know/);
});

test('describe names the masked destination when that is all the reply says', () => {
  const text = recovery.describe({ status: 'ok', obfuscated_email: 'a***@x.com' });
  assert.match(text, /a\*\*\*@x\.com/);
});

test('contacts collects every masked destination and ignores plain fields', () => {
  const found = recovery.contacts({
    outer: { contact_point: 'a***@x.com', nodes: [{ masked_contact_point: '+1*******89' }] },
    plain: 'not-a-contact',
  });
  assert.deepEqual(found.sort(), ['+1*******89', 'a***@x.com']);
});

// A 429 on `users/lookup` is a cooldown, not an answer — it used to kill the whole
// recover command on the first hit.
test('a rate-limited lookup retries before it gives up', async () => {
  let attempts = 0;
  const ig = fakeClient(() => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('429 Too Many Requests');
      error.response = { statusCode: 429, headers: { 'retry-after': '0' } };
      throw error;
    }
    return { status: 'ok', user: { pk: 7, username: 'someone' } };
  });

  const found = await recovery.lookup({ ig, query: 'someone', retries: 3 });
  assert.equal(attempts, 3);
  assert.equal(found.partial, false);
  assert.equal(found.identity.username, 'someone');
});

test('a lookup still rate limited after the retries answers from the web oracle', async () => {
  const ig = fakeClient(() => {
    const error = new Error('429 Too Many Requests');
    error.response = { statusCode: 429, headers: {} };
    throw error;
  });

  const found = await recovery.lookup({
    ig,
    query: 'someone',
    retries: 1,
    oracle: async () => ({ exists: true, checkpoint: true, body: {} }),
  });

  assert.equal(found.partial, true);
  assert.equal(found.source, 'web-oracle');
  assert.equal(found.identity.exists, true);
  assert.equal(found.identity.username, 'someone');
  assert.match(found.note, /rate limited/);
});

test('a non-429 lookup failure is raised, not papered over', async () => {
  const ig = fakeClient(() => {
    const error = new Error('500 Internal Server Error');
    error.response = { statusCode: 500, headers: {} };
    throw error;
  });

  await assert.rejects(() => recovery.lookup({ ig, query: 'someone', retries: 2 }), /500/);
});
