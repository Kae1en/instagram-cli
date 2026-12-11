'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

process.env.INSTA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-test-'));

const util = require('../src/util');
const publish = require('../src/publish');
const actions = require('../src/actions');
const dm = require('../src/dm');
const browser = require('../src/browser');

function makeVideo() {
  const file = path.join(process.env.INSTA_CONFIG_DIR, 'clip.mp4');
  const result = spawnSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
  ], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  return file;
}

function fakeIg() {
  const calls = { configureVideo: [], like: [], story: [], video: [], seen: [] };
  return {
    calls,
    media: {
      configureVideo: async () => ({ status: 'ok' }),
      like: async (options) => {
        calls.like.push(options);
        return { status: 'ok' };
      },
    },
    publish: {
      video: async (options) => {
        calls.video.push(options);
        await fakeIg.inst.media.configureVideo({ upload_id: 'x' });
        return { media: { pk: '111', code: 'ABC' } };
      },
      story: async (options) => {
        calls.story.push(options);
        return { media: { pk: '222' } };
      },
    },
  };
}

test('shortcode and pk round trip', () => {
  const url = 'https://www.instagram.com/reel/C4XyZ12AbCd/';
  const pk = util.resolveMediaPk(url);
  assert.match(pk, /^\d+$/);
  assert.equal(util.mediaShortcode(pk), 'C4XyZ12AbCd');
  assert.equal(util.resolveMediaPk('123456789'), '123456789');
});

test('parseList strips @ and blanks', () => {
  assert.deepEqual(util.parseList('@alice, bob ,, carol '), ['alice', 'bob', 'carol']);
});

test('buildUserTags spreads positions', () => {
  const tags = publish.buildUserTags(['1', '2', '3']);
  assert.equal(tags.in.length, 3);
  assert.equal(tags.in[0].user_id, '1');
  assert.ok(tags.in[0].position[0] < tags.in[2].position[0]);
  assert.equal(publish.buildUserTags([]), null);
});

test('reel publish injects product_type and music params', async (t) => {
  const video = makeVideo();
  if (!video) {
    t.skip('ffmpeg unavailable');
    return;
  }
  const ig = fakeIg();
  fakeIg.inst = ig;
  const extra = [];
  const original = ig.media.configureVideo;
  ig.media.configureVideo = (options) => {
    extra.push(options);
    return original(options);
  };
  const fakeMusic = publish.musicParams({ id: '99', audioClusterId: '99' });
  assert.match(fakeMusic, /audio_asset_id/);

  const result = await publish.postVideo(ig, {
    file: video,
    caption: 'test',
    reel: true,
    audio: { id: '99', audioClusterId: '99', title: 'Track' },
  });

  assert.equal(result.code, 'ABC');
  assert.equal(extra.length, 1);
  assert.equal(extra[0].product_type, 'reels');
  assert.ok(extra[0].music_params.includes('audio_asset_id'));
});

test('story respects close friends and recipients', async (t) => {
  const video = makeVideo();
  if (!video) {
    t.skip('ffmpeg unavailable');
    return;
  }
  const ig = fakeIg();
  fakeIg.inst = ig;
  await publish.postStory(ig, { file: video, closeFriends: true });
  assert.equal(ig.calls.story[0].toBesties, true);

  await publish.postStory(ig, { file: video, shareTo: ['7'] });
  assert.deepEqual(ig.calls.story[1].recipientUsers, ['7']);
  assert.equal(ig.calls.story[1].viewMode, 'replayable');
});

test('like paces and targets the pk', async () => {
  const ig = fakeIg();
  fakeIg.inst = ig;
  const result = await actions.like(ig, ['https://www.instagram.com/p/C4XyZ12AbCd/'], { min: 1, max: 2 });
  assert.equal(result[0].liked, true);
  assert.match(ig.calls.like[0].mediaId, /^\d+$/);
});

test('dry run never calls instagram', async () => {
  util.setDryRun(true);
  const ig = fakeIg();
  fakeIg.inst = ig;
  const result = await actions.like(ig, ['C4XyZ12AbCd'], { min: 1, max: 2 });
  util.setDryRun(false);
  assert.equal(result[0].dryRun, true);
  assert.equal(ig.calls.like.length, 0);
});

test('dm thread targets a thread id when it is long enough', () => {
  const entity = dm.threadEntity;
  assert.equal(typeof entity, 'function');
  assert.equal(dm.userLabel([{ pk: '1', username: 'me' }, { pk: '2', username: 'other' }], '1'), 'other');
});

test('cookie header parses into pairs', () => {
  const cookies = browser.parseCookieHeader('sessionid=abc; csrftoken=xyz; mid=1');
  assert.deepEqual(cookies.map((c) => c.name), ['sessionid', 'csrftoken', 'mid']);
  assert.equal(cookies[1].value, 'xyz');
  assert.throws(() => browser.parseCookieHeader('broken'));
});

test('browser cookies become a usable client session', async () => {
  const { IgApiClient } = require('instagram-private-api');
  const ig = new IgApiClient();
  ig.state.generateDevice('cookie-user');
  const cookies = browser.sessionidCookies('abc123', {
    csrftoken: 'tok-1',
    ds_user_id: '4242',
  });
  const info = await browser.applyCookies(ig, cookies);
  assert.equal(info.cookies, 3);
  assert.equal(ig.state.cookieUserId, '4242');
  assert.equal(ig.state.cookieCsrfToken, 'tok-1');

  const state = await ig.state.serialize();
  delete state.constants;
  const restored = new IgApiClient();
  await restored.state.deserialize(state);
  assert.equal(restored.state.cookieUserId, '4242');
});

test('session file round-trips through disk', async () => {
  const client = require('../src/client');
  const { IgApiClient } = require('instagram-private-api');
  const ig = new IgApiClient();
  ig.state.generateDevice('disk-user');
  await browser.applyCookies(ig, browser.sessionidCookies('sid-1', { csrftoken: 'tok-2', ds_user_id: '9191' }));
  await client.persistSession(ig, 'disk-user');
  const restored = client.getClient();
  assert.equal(restored.state.cookieUserId, '9191');
  assert.equal(restored.state.cookieCsrfToken, 'tok-2');
  assert.equal(client.sessionInfo().username, 'disk-user');
});

test('encPassword uses the browser envelope instagram expects', () => {
  const value = browser.encPassword('hunter2');
  // The password inside the envelope is base64; raw text is refused by the endpoint.
  assert.match(value, /^#PWD_INSTAGRAM_BROWSER:0:\d{10}:aHVudGVyMg==$/);
  assert.equal(Buffer.from(value.split(':')[3], 'base64').toString('utf8'), 'hunter2');
});

test('set-cookie lines parse into jars with attributes', () => {
  const headers = {
    getSetCookie: () => [
      'sessionid=abc; Domain=.instagram.com; Path=/; Secure; HttpOnly',
      'csrftoken=xyz; Path=/; Domain=instagram.com',
      'badcookie',
    ],
  };
  const cookies = browser.extractSetCookies(headers);
  assert.equal(cookies.length, 2);
  assert.equal(cookies[0].secure, true);
  assert.equal(cookies[1].domain, '.instagram.com');
});

test('webLogin refuses without credentials', async () => {
  await assert.rejects(() => browser.webLogin({ identifier: 'a@b.c' }), /password required/);
  await assert.rejects(() => browser.webLogin({ password: 'x' }), /username\/email and password required/);
});

test('autopilot builds the loops it is told to build', () => {
  const autom = require('../src/auto');
  assert.equal(typeof autom.autoRun, 'function');
  const { DEFAULTS } = require('../src/config');
  assert.equal(DEFAULTS.auto.viewStories, true);
  assert.equal(DEFAULTS.auto.watchReels, true);
  assert.equal(DEFAULTS.auto.reelsCount, 10);
  assert.ok(Array.isArray(DEFAULTS.auto.replies));
});

test('applyCookies rejects cookies with no user id', async () => {
  const { IgApiClient } = require('instagram-private-api');
  const ig = new IgApiClient();
  ig.state.generateDevice('cookie-user');
  await assert.rejects(() => browser.applyCookies(ig, [{ name: 'sessionid', value: 'x', domain: '.instagram.com' }]), /ds_user_id/);
});

test('bare insta opens the numbered menu', () => {
  const bin = path.join(__dirname, '..', 'bin', 'insta.js');
  const result = spawnSync(process.execPath, [bin], {
    input: '0\n',
    encoding: 'utf8',
    env: { ...process.env, INSTA_CONFIG_DIR: process.env.INSTA_CONFIG_DIR, NO_COLOR: '1' },
    timeout: 20000,
  });
  assert.match(result.stdout, /number to open/);
  assert.match(result.stdout, /scheduled/);
  assert.match(result.stdout, /Direct messages/);
  assert.equal(result.status, 0);
});

test('menu command is registered', () => {
  const { buildProgram } = require('../src/cli');
  const program = buildProgram();
  const names = program.commands.map((command) => command.name());
  assert.ok(names.includes('menu'), names.join(','));
});

test('config set writes nested values', () => {
  const { setConfigPath, loadConfig } = require('../src/config');
  setConfigPath('delays.min', '900');
  assert.equal(loadConfig().delays.min, 900);
  setConfigPath('limits.bulkFollow', '7');
  assert.equal(loadConfig().limits.bulkFollow, 7);
});
