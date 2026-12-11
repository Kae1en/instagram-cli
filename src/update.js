'use strict';

// Self-update: pulls the published source straight from GitHub and installs it.
//
//   insta update --check     what is on main vs what is installed here
//   insta update             download main and install it globally. No git, no clone:
//                            npm pack fetches the tarball, npm install -g unpacks it.
//
// The check is two reads: package.json for the version, the commits API for the head
// sha and date. Installing uses the same pipeline as install.sh so there is one way
// this tool ever gets onto a machine.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { say, out, isJson } = require('./util');

const REPO = 'Kae1en/instagram-cli';
const BRANCH = 'main';
const RAW = `https://raw.githubusercontent.com/${REPO}/${BRANCH}`;
const API = `https://api.github.com/repos/${REPO}`;
const LOCAL_VERSION = require('../package.json').version;

function tarballUrl(ref = BRANCH) {
  const kind = /^(main|master)$/.test(ref) ? 'heads' : 'tags';
  return `https://github.com/${REPO}/archive/refs/${kind}/${ref}.tar.gz`;
}

// version compare for the "x.y.z" strings this project ships. Pre-release tags order
// below their release, which is all the precision an update check needs.
function compare(a, b) {
  const split = (value) =>
    String(value || '0')
      .replace(/^v/, '')
      .split(/[.-]/)
      .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const left = split(a);
  const right = split(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x > y ? 1 : -1;
      continue;
    }
    // A numeric segment outranks a pre-release tag: 1.0.0 > 1.0.0-beta.1.
    if (typeof x === 'number') return 1;
    if (typeof y === 'number') return -1;
    const xs = String(x);
    const ys = String(y);
    if (xs !== ys) return xs > ys ? 1 : -1;
  }
  return 0;
}

async function head() {
  const [pkgResponse, commitResponse] = await Promise.all([
    fetch(`${RAW}/package.json`, { headers: { 'user-agent': 'insta-cli' } }),
    fetch(`${API}/commits/${BRANCH}`, {
      headers: { 'user-agent': 'insta-cli', accept: 'application/vnd.github+json' },
    }).catch(() => null),
  ]);
  if (!pkgResponse.ok) throw new Error(`cannot read ${RAW}/package.json (${pkgResponse.status})`);
  const pkg = await pkgResponse.json();
  let commit = null;
  const body = commitResponse?.ok ? await commitResponse.json().catch(() => null) : null;
  if (body?.sha) {
    commit = {
      sha: body.sha,
      short: String(body.sha).slice(0, 7),
      date: body.commit?.author?.date || body.commit?.committer?.date || null,
      message: String(body.commit?.message || '').split('\n')[0],
    };
  }
  return { version: pkg.version, commit, tarball: tarballUrl() };
}

async function check() {
  const remote = await head();
  const behind = compare(remote.version, LOCAL_VERSION) > 0;
  return {
    installed: LOCAL_VERSION,
    remote: remote.version,
    behind,
    commit: remote.commit,
    tarball: remote.tarball,
  };
}

// Download with npm first (it follows the codeload redirect on Android), curl as
// the fallback. Returns the path of the tarball.
function download(destination) {
  fs.mkdirSync(destination, { recursive: true });
  const url = tarballUrl();
  say.info(`downloading ${BRANCH}`);
  const packed = spawnSync('npm', ['pack', url, '--silent', '--pack-destination', destination], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const packedFile = fs
    .readdirSync(destination)
    .filter((name) => name.endsWith('.tgz'))
    .map((name) => path.join(destination, name))[0];
  if (packed.status === 0 && packedFile) return packedFile;

  const fallback = path.join(destination, 'insta.tar.gz');
  const curled = spawnSync('curl', ['-fsSL', '--retry', '3', '--retry-delay', '2', url, '-o', fallback], {
    encoding: 'utf8',
  });
  if (curled.status !== 0 || !fs.existsSync(fallback)) {
    throw new Error(
      'download failed — retry, or install by hand: npm install --global --install-links ' + url,
    );
  }
  return fallback;
}

// Global install, then the home-directory prefix if npm cannot write globally.
function install(tarball) {
  say.info('installing insta and dependencies');
  const attempt = (args) =>
    spawnSync('npm', ['install', '--global', '--install-links', tarball, '--no-audit', '--no-fund', ...args], {
      stdio: 'inherit',
    });
  if (attempt([]).status === 0) return true;

  const prefix = process.env.INSTA_PREFIX || path.join(os.homedir(), '.local');
  say.warn(`global install failed — installing into ${prefix}`);
  if (attempt(['--prefix', prefix]).status === 0) {
    const bin = path.join(prefix, 'bin');
    if (!String(process.env.PATH || '').split(':').includes(bin)) {
      say.warn(`add this to ~/.profile: export PATH="${bin}:$PATH"`);
    }
    return true;
  }
  return false;
}

async function run(options = {}) {
  let report;
  try {
    report = await check();
  } catch (err) {
    throw new Error(`update check failed (${err.message}) — offline, or GitHub is unreachable`);
  }

  if (options.check) {
    if (isJson()) out(report);
    else {
      const line = report.behind
        ? `${report.installed} → ${report.remote} available`
        : `${report.installed} (up to date)`;
      say.info(`installed ${line}`);
      if (report.commit) say.dim(`main is ${report.commit.short} ${report.commit.date || ''} ${report.commit.message || ''}`.trim());
      if (report.behind) say.dim('run: insta update');
    }
    return report;
  }

  if (!report.behind && !options.force) {
    if (isJson()) out({ ...report, updated: false });
    else {
      say.ok(`already on ${report.installed}`);
      if (report.commit) say.dim(`main is ${report.commit.short} ${report.commit.message || ''}`.trim());
      say.dim('insta update --force reinstalls the same version');
    }
    return { ...report, updated: false };
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-update-'));
  try {
    const tarball = download(workdir);
    if (!install(tarball)) throw new Error('installation failed');
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }

  // The running process still holds the old code; prove the new one answers.
  const version = spawnSync('insta', ['--version'], { encoding: 'utf8' });
  const installed = version.status === 0 ? version.stdout.trim() : report.remote;
  if (isJson()) out({ ...report, updated: true, installed });
  else say.ok(`updated to ${installed}`);
  return { ...report, updated: true, installed };
}

module.exports = {
  REPO,
  BRANCH,
  LOCAL_VERSION,
  tarballUrl,
  compare,
  check,
  download,
  install,
  run,
};
