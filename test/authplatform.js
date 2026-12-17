'use strict';

const test = require('node:test');
const assert = require('node:assert');

const routes = require('../src/loginroutes');
const platform = require('../src/authplatform');

const PAGE = '<html><script>requireLazy(["HasteSupportData"],function(m){m.handle({});});'
  + '"LSD",[],{"token":"lsd-ckpt","extra":1},323'
  + '"SiteData",[],{"client_revision":1059600866,"haste_session":"20804.HYP:web"}'
  + '</script></html>';

function response({ status = 200, body = '', cookies = [], location = '' } = {}) {
  return {
    status,
    headers: {
      getSetCookie: () => cookies,
      get: (name) => (name.toLowerCase() === 'location' ? location : null),
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const SESSION = {
  userAgent: 'fixture-agent',
  csrf: 'csrf-fixture',
  cookies: [{ name: 'csrftoken', value: 'csrf-fixture' }, { name: 'mid', value: 'mid-fixture' }],
};

test('encPasswordV10 wraps a sealed AES key, tag, and ciphertext in the version 10 envelope', () => {
  const pub = Buffer.alloc(32, 7).toString('hex');
  const envelope = routes.encPasswordV10(24, pub, 'hunter2', 1700000000);
  const parts = envelope.split(':');
  assert.equal(parts[0], '#PWD_INSTAGRAM_BROWSER');
  assert.equal(parts[1], '10');
  assert.equal(parts[2], '1700000000');
  const blob = Buffer.from(parts[3], 'base64');
  assert.equal(blob[0], 1);
  assert.equal(blob[1], 24);
  const sealedLength = blob.readUInt16LE(2);
  assert.equal(sealedLength, 32 + 16); // ephemeral pubkey + poly1305 tag of a sealed 32-byte key
  assert.equal(blob.length, 4 + sealedLength + 16 + Buffer.byteLength('hunter2'));
});

test('embeddedJson reads a nested config object out of the page', () => {
  const html = '"InstagramPasswordEncryption",[],{"key_id":"24","public_key":"abcd","version":"10"}';
  const value = routes.embeddedJson(html, 'InstagramPasswordEncryption');
  assert.deepEqual(value, { key_id: '24', public_key: 'abcd', version: '10' });
  assert.equal(routes.embeddedJson(html, 'Missing'), null);
});

test('a checkpoint with auth_platform URL travels on the thrown error with its session', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (!options.method) {
      return response({
        cookies: ['csrftoken=csrf-fixture; Domain=.instagram.com; Path=/', 'mid=mid-fixture; Domain=.instagram.com; Path=/'],
        body: PAGE,
      });
    }
    return response({
      status: 400,
      body: { message: 'checkpoint_required', checkpoint_url: '/auth_platform/?apc=APC-FIXTURE' },
      cookies: ['mid=""; Domain=.instagram.com; Max-Age=0; Path=/'],
    });
  };
  await assert.rejects(
    () => routes.webLogin({ identifier: 'a@b.c', password: 'secret', fetchImpl, quiet: true }),
    (error) => {
      assert.equal(error.kind, 'checkpoint');
      assert.equal(error.checkpointUrl, '/auth_platform/?apc=APC-FIXTURE');
      assert.ok(error.session.cookies.some((cookie) => cookie.name === 'csrftoken'));
      return true;
    },
  );
});

test('openCheckpoint walks to the auth_platform page and reads its relay config', async () => {
  const fetchImpl = async () =>
    response({
      status: 200,
      body: PAGE,
      cookies: ['mid=mid-ckpt; Domain=.instagram.com; Path=/', 'csrftoken=csrf-ckpt; Domain=.instagram.com; Path=/'],
    });
  const state = await platform.openCheckpoint({
    checkpointUrl: '/auth_platform/?apc=APC-FIXTURE',
    session: SESSION,
    fetchImpl,
  });
  assert.equal(state.apc, 'APC-FIXTURE');
  assert.equal(state.lsd, 'lsd-ckpt');
  assert.equal(state.rev, 1059600866);
  assert.equal(state.csrf, 'csrf-ckpt');
  assert.equal(state.jar.get('mid'), 'mid-ckpt');
});

test('openCheckpoint follows an auth_platform redirect and refuses a foreign host', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (seen.length === 1) {
      return response({ status: 302, location: 'https://www.instagram.com/auth_platform/codeentry/?apc=APC-FIXTURE' });
    }
    return response({ status: 200, body: PAGE });
  };
  const state = await platform.openCheckpoint({ checkpointUrl: '/auth_platform/?apc=APC-FIXTURE', session: SESSION, fetchImpl });
  assert.equal(state.path, '/auth_platform/codeentry/');
  assert.equal(seen.length, 2);

  await assert.rejects(
    () => platform.openCheckpoint({ checkpointUrl: '/auth_platform/?apc=X', session: SESSION, fetchImpl: async () => response({ status: 302, location: 'https://evil.example/auth_platform/?apc=X' }) }),
    /unexpected checkpoint host|not an auth_platform/,
  );
});

test('viewChallenge and submitCode call the documented Relay operations', async () => {
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url, options, form: new URLSearchParams(options.body) });
    const name = new URLSearchParams(options.body).get('fb_api_req_friendly_name');
    if (name === 'AuthPlatformCodeEntryViewQuery') {
      return response({ body: { data: { xfb_auth_platform_enter_code_content: { challenge_name: 'EMAIL', screen_content_heading: 'Check your email' } } } });
    }
    if (name === 'useAuthPlatformSubmitCodeMutation') {
      return response({ body: { data: { xfb_auth_platform_submit_code: { is_success: true, redirect_uri: '/auth_platform/done/' } } } });
    }
    throw new Error(`unexpected ${name}`);
  };
  const state = await platform.openCheckpoint({
    checkpointUrl: '/auth_platform/?apc=APC-FIXTURE',
    session: SESSION,
    fetchImpl: async () => response({ status: 200, body: PAGE }),
  });
  state.userAgent = 'fixture-agent';

  // point the transport at the mocked fetch
  const realFetch = global.fetch;
  global.fetch = fetchImpl;
  try {
    const view = await platform.viewChallenge(state);
    assert.equal(view.kind, 'code');
    assert.equal(view.data.challenge_name, 'EMAIL');

    const submitted = await platform.submitCode(state, ' 123456 ');
    assert.equal(submitted.redirect_uri, '/auth_platform/done/');

    const submit = requests.find((r) => r.form.get('fb_api_req_friendly_name') === 'useAuthPlatformSubmitCodeMutation');
    assert.equal(submit.url, 'https://www.instagram.com/api/graphql/');
    assert.equal(submit.form.get('doc_id'), '25017097917894476');
    assert.equal(submit.form.get('__crn'), 'comet.igweb.PolarisAuthPlatformCodeEntryRoute');
    const variables = JSON.parse(submit.form.get('variables'));
    assert.equal(variables.input.code, '123456');
    assert.equal(variables.input.encrypted_ap_context, 'APC-FIXTURE');
    assert.equal(variables.input.client_mutation_id, '1');
  } finally {
    global.fetch = realFetch;
  }
});

test('followRedirect harvests a sessionid from the redirect chain', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/auth_platform/done/')) {
      return response({ status: 302, location: '/', cookies: ['sessionid=sid-fixture; Domain=.instagram.com; Path=/; HttpOnly'] });
    }
    return response({ status: 200, body: 'ok', cookies: ['ds_user_id=42; Domain=.instagram.com; Path=/'] });
  };
  const state = { url: 'https://www.instagram.com/auth_platform/', jar: new Map(), userAgent: 'fixture-agent' };
  const landed = await platform.followRedirect(state, '/auth_platform/done/', { fetchImpl });
  assert.equal(landed.sessionid, 'sid-fixture');
  assert.ok(landed.cookies.some((cookie) => cookie.name === 'ds_user_id' && cookie.value === '42'));
});
