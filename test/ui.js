'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BIN = path.join(__dirname, '..', 'bin', 'insta.js');
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-ui-'));

function menu(input) {
  const result = spawnSync(process.execPath, [BIN], {
    input,
    encoding: 'utf8',
    env: { ...process.env, INSTA_CONFIG_DIR: STATE, NO_COLOR: '1' },
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('menu shows account, queue and pacing at a glance', () => {
  const output = menu('0\n');
  assert.match(output, /not logged in/);
  assert.match(output, /0 scheduled/);
  assert.match(output, /number to open/);
  assert.match(output, /publish now or later/);
});

test('q cancels a form without running a command', () => {
  const output = menu('3\n1\nq\n0\n0\n');
  assert.doesNotMatch(output, /insta post reel/);
  assert.doesNotMatch(output, /TypeError/);
});

test('post menu supports scheduling as well as immediate publishing', () => {
  const file = path.join(STATE, 'post.jpg');
  fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const output = menu(`3\n3\n${file}\nhello\n2030-01-02 12:00\n1d\n0\n0\n`);
  assert.match(output, /insta schedule photo/);
  assert.match(output, /--at 2030-01-02 12:00/);
  assert.match(output, /--repeat 1d/);
  assert.match(output, /✓ done/);
});

test('the front page carries the recovery group and its options', () => {
  const output = menu('2\n0\n0\n');
  assert.match(output, /Recover/);
  assert.match(output, /forgot password/);
  assert.match(output, /paste the reset link/);
  assert.match(output, /authenticator 2FA/);
  assert.match(output, /no browser, no app/);
});

test('the 2FA screen shows the code, saving and a stored-secret check', () => {
  const output = menu('2\n5\n0\n0\n0\n');
  assert.match(output, /Authenticator 2FA/);
  assert.match(output, /save a secret/);
  assert.match(output, /is one stored\?/);
  assert.match(output, /no secret saved yet/);
});

test('settings carries the self-update entries', () => {
  const output = menu('11\n0\n0\n');
  assert.match(output, /check for an update/);
  assert.match(output, /update insta/);
  assert.match(output, /no git/);
});

test('command display masks passwords', () => {
  const { displayCommand } = require('../src/ui');
  const shown = displayCommand(['login', '-u', 'someone', '-p', 'super-secret']);
  assert.match(shown, /••••••••/);
  assert.doesNotMatch(shown, /super-secret/);
});

test('the palette is built from the real command tree', () => {
  const { catalog, tokens } = require('../src/ui');
  const rows = catalog();
  assert.ok(rows.length >= 40, `catalog has ${rows.length} entries`);
  assert.ok(rows.some((row) => row.name === 'post reel'));
  assert.ok(rows.some((row) => row.name === 'auto run'));
  assert.ok(rows.some((row) => row.name === 'trace'));
  assert.ok(rows.every((row) => row.description), 'every command explains itself');
  assert.deepEqual(tokens('post reel "./my clip.mp4" -c "ship it"'), [
    'post',
    'reel',
    './my clip.mp4',
    '-c',
    'ship it',
  ]);
});

test('typing /help at the front door lists the commands', () => {
  const output = menu('/help\nq\n');
  assert.match(output, /\/login/);
  assert.match(output, /\/trace/);
  assert.match(output, /\/post reel/);
  assert.match(output, /type \/name/);
});

test('an unknown slash command suggests the nearest one and keeps running', () => {
  const output = menu('/sttus\nq\n');
  assert.match(output, /no command "\/sttus"/);
  assert.match(output, /did you mean \/status/);
  assert.match(output, /closed\. run/);
});

test('a bare command line runs without the slash', () => {
  const output = menu('whoami\nq\n');
  assert.match(output, /insta whoami/);
});
