'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.INSTA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-pacing-'));

const pacing = require('../src/pacing');
const { setConfigPath, loadConfig, DEFAULTS } = require('../src/config');

test('the write floor follows the configured delay ceiling', () => {
  pacing.reset();
  const config = { ...DEFAULTS, delays: { min: 1500, max: 9000 } };
  assert.equal(pacing.settings(config).floor.write, 9000);
  assert.equal(pacing.settings({ ...DEFAULTS, delays: { min: 1, max: 100 } }).floor.write, pacing.FLOOR.write);
});

test('wait spaces requests of the same class', async () => {
  pacing.reset();
  const first = await pacing.wait('read');
  assert.equal(first, 0, 'first request of a class never waits');
  const second = await pacing.wait('read');
  assert.ok(second > 0 && second <= pacing.FLOOR.read, `second waited ${second}`);
});

test('a limit widens the gap and clean answers narrow it back to the floor', () => {
  pacing.reset();
  const floor = pacing.FLOOR.write;
  pacing.noteLimit('write');
  const widened = pacing.load().classes.write.gap;
  assert.ok(widened > floor, `gap ${widened} should exceed ${floor}`);
  for (let i = 0; i < 200; i += 1) pacing.noteSuccess('write');
  const decayed = pacing.load().classes.write.gap;
  assert.ok(decayed < widened);
  assert.ok(decayed >= floor, 'decay never drops below the floor');
});

test('observe maps statuses to the right reaction', () => {
  pacing.reset();
  pacing.observe('dm', 429, '');
  pacing.observe('dm', 200, 'feedback_required');
  assert.ok(pacing.load().classes.dm.hits >= 2, 'both refusals counted');
  pacing.observe('read', 200, '');
  assert.equal(pacing.load().classes.read.hits, 0);
  assert.ok(pacing.load().classes.read.ok >= 1);
});

test('report carries the enabled flag and every learned class', () => {
  pacing.reset();
  pacing.observe('upload', 429, 'undefined');
  const report = pacing.report();
  assert.equal(typeof report.enabled, 'boolean');
  const upload = report.classes.find((row) => row.kind === 'upload');
  assert.ok(upload.hits >= 1);
  assert.ok(upload.gapSeconds >= pacing.FLOOR.upload / 1000);
});

test('pacing can be switched off from config', () => {
  pacing.reset();
  setConfigPath('safety.pacing', false);
  const config = loadConfig();
  assert.equal(pacing.settings(config).enabled, false);
  setConfigPath('safety.pacing', true);
});

// A learned gap can reach the fifteen-minute ceiling. Waiting it out in silence is
// indistinguishable from a hang — the notice is the only thing that tells the user
// the command is alive.
test('a long pacing wait announces itself instead of hanging silently', async () => {
  const pacing = require('../src/pacing');
  const { say } = require('../src/util');

  const original = pacing.wait;
  const before = pacing.load();
  const state = pacing.load();
  state.classes.read = { gap: 60000, hits: 1, lastAt: Date.now(), ok: 0 };
  state.classes.login = { gap: 2500, hits: 0, lastAt: 0, ok: 0 };
  pacing.save(state);

  const originalDim = say.dim;
  const seen = [];
  say.dim = (line) => seen.push(String(line));

  // 60 s of real sleeping is not on the menu: stub the timer the module captured.
  const realSleep = require('../src/util').sleep;
  require('../src/util').sleep = async () => 0;

  try {
    await pacing.wait('read');
  } finally {
    say.dim = originalDim;
    require('../src/util').sleep = realSleep;
    pacing.save(before);
  }

  assert.ok(seen.some((line) => /pacing: read gap/.test(line)), `expected a pacing notice, saw ${JSON.stringify(seen)}`);
});
