'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { PATHS, readJson, writeJson } = require('./config');
const { say, sleep, formatDate, ensureFile, paint } = require('./util');
const { postPhoto, postVideo, postAlbum, postStory, ensureMp4 } = require('./publish');
const { findAudio } = require('./publish');

const INTERVAL = { s: 1000, m: 60000, h: 3600000, d: 86400000 };

function load() {
  return readJson(PATHS.schedule, { jobs: [] });
}

function save(store) {
  writeJson(PATHS.schedule, store);
}

function parseAt(value) {
  if (!value) throw new Error('--at required (e.g. "2026-12-12 18:30" or ISO)');
  const normalized = String(value).trim().replace(' ', 'T');
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) throw new Error(`cannot parse --at: ${value}`);
  return date;
}

function parseRepeat(value) {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d+)\s*([smhd])$/i);
  if (!match) throw new Error(`--repeat expects like 30m, 6h, 1d (got ${value})`);
  return Number(match[1]) * INTERVAL[match[2].toLowerCase()];
}

function addJob(options) {
  const store = load();
  const kind = options.kind;
  const files = options.files || [];
  if (!files.length && kind !== 'reel' && kind !== 'video' && kind !== 'photo' && kind !== 'story') {
    throw new Error('no file given');
  }
  for (const file of files) ensureFile(file);
  if (kind === 'reel' || kind === 'video') ensureMp4(files[0], { reel: kind === 'reel' });

  const at = options.at ? parseAt(options.at) : new Date(Date.now() + 60000);
  const repeat = parseRepeat(options.repeat);
  const job = {
    id: crypto.randomBytes(4).toString('hex'),
    kind,
    files,
    caption: options.caption || '',
    audio: options.audio || null,
    cover: options.cover || null,
    closeFriends: Boolean(options.closeFriends),
    at: at.toISOString(),
    repeat,
    attempts: 0,
    status: 'pending',
    created: new Date().toISOString(),
    lastError: null,
  };
  store.jobs.push(job);
  save(store);
  return job;
}

function removeJob(id) {
  const store = load();
  const before = store.jobs.length;
  store.jobs = store.jobs.filter((job) => job.id !== id);
  save(store);
  return { removed: before - store.jobs.length };
}

function listJobs({ all = false } = {}) {
  const store = load();
  return (all ? store.jobs : store.jobs.filter((job) => job.status === 'pending')).sort(
    (a, b) => new Date(a.at) - new Date(b.at),
  );
}

async function runJob(ig, job) {
  const common = { caption: job.caption };
  let audio = null;
  if (job.audio) {
    audio = await findAudio(ig, job.audio);
    if (!audio) say.warn(`no music match for "${job.audio}" — posting silent`);
  }

  switch (job.kind) {
    case 'photo':
      return postPhoto(ig, { file: job.files[0], ...common });
    case 'video':
      return postVideo(ig, { file: job.files[0], cover: job.cover, ...common });
    case 'reel':
      return postVideo(ig, { file: job.files[0], cover: job.cover, reel: true, audio, ...common });
    case 'album':
      return postAlbum(ig, { files: job.files, ...common });
    case 'story':
      return postStory(ig, { file: job.files[0], closeFriends: job.closeFriends });
    default:
      throw new Error(`unknown job kind: ${job.kind}`);
  }
}

function markDone(job) {
  const store = load();
  const current = store.jobs.find((entry) => entry.id === job.id);
  if (!current) return;
  current.attempts += 1;
  current.lastRun = new Date().toISOString();
  if (current.repeat) {
    current.at = new Date(Date.now() + current.repeat).toISOString();
    current.status = 'pending';
    current.lastResult = 'ok';
  } else {
    current.status = 'done';
    current.lastResult = 'ok';
  }
  save(store);
}

function markFailed(job, error) {
  const store = load();
  const current = store.jobs.find((entry) => entry.id === job.id);
  if (!current) return;
  current.attempts += 1;
  current.lastError = error.message;
  current.lastRun = new Date().toISOString();
  current.status = current.attempts >= 3 ? 'failed' : 'pending';
  if (current.repeat && current.status === 'pending') {
    current.at = new Date(Date.now() + Math.min(current.repeat, 15 * 60000)).toISOString();
  }
  save(store);
}

// Long-running daemon: checks the queue, posts what is due, sleeps.
async function runLoop(ig, { poll = 30 } = {}) {
  say.head(`scheduler running — poll ${poll}s, queue ${PATHS.schedule}`);
  let stopping = false;
  const stop = () => {
    stopping = true;
    say.info('scheduler stopping after current job');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping) {
    const due = listJobs().filter((job) => new Date(job.at).getTime() <= Date.now());
    for (const job of due) {
      if (stopping) break;
      say.info(`running ${job.kind} ${job.id} (${job.files.join(', ')})`);
      try {
        const result = await runJob(ig, job);
        markDone(job);
        say.ok(`${job.kind} published ${result.code ? `https://www.instagram.com/p/${result.code}/` : 'ok'}`);
      } catch (err) {
        markFailed(job, err);
        say.err(`${job.id} failed: ${err.message}`);
      }
    }
    const pending = listJobs();
    if (pending.length) {
      const next = pending[0];
      say.dim(`next: ${next.kind} ${next.id} at ${formatDate(next.at)}`);
    }
    for (let i = 0; i < poll * 4 && !stopping; i += 1) await sleep(250);
  }
  return { stopped: true };
}

module.exports = {
  load,
  addJob,
  removeJob,
  listJobs,
  runJob,
  runLoop,
  parseAt,
  parseRepeat,
};
