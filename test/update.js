'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.INSTA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-update-'));

const update = require('../src/update');

test('the tarball url points at the published source, not a clone', () => {
  assert.equal(
    update.tarballUrl(),
    'https://github.com/Kae1en/instagram-cli/archive/refs/heads/main.tar.gz',
  );
  assert.equal(update.tarballUrl('v1.2.3').endsWith('/tags/v1.2.3.tar.gz'), true);
});

test('versions compare the way an update check needs', () => {
  assert.equal(update.compare('1.0.0', '1.0.0'), 0);
  assert.equal(update.compare('v1.2.0', '1.1.9'), 1);
  assert.equal(update.compare('1.0.0', '1.0.1'), -1);
  assert.equal(update.compare('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(update.compare('2.0', '10.0'), -1);
});
