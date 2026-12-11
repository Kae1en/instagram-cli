'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const imageSize = require('image-size');

const { PATHS, ensureDirs } = require('./config');
const { say, paint, ensureFile, bytes } = require('./util');

const PHOTO_LIMIT = 8 * 1024 * 1024;
const VIDEO_LIMIT = 1024 * 1024 * 1024;
const REEL_MAX_SECONDS = 180;

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']);

function tmpFile(ext) {
  ensureDirs();
  return path.join(PATHS.tmp, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${(result.stderr || '').split('\n').slice(-3).join(' ').trim()}`);
  }
  return result.stdout;
}

function hasFfmpeg() {
  return spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
}

// Instagram accepts JPEG only. Anything else gets converted through ffmpeg.
function ensureJpeg(file) {
  ensureFile(file);
  const ext = path.extname(file).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') {
    const stat = fs.statSync(file);
    if (stat.size > PHOTO_LIMIT) throw new Error(`photo too large: ${bytes(stat.size)} > 8MB`);
    return file;
  }
  if (!IMAGE_EXT.has(ext)) throw new Error(`unsupported image type: ${ext}`);
  if (!hasFfmpeg()) throw new Error('ffmpeg required to convert images — pkg install ffmpeg');
  const target = tmpFile('.jpg');
  run('ffmpeg', ['-y', '-i', file, '-q:v', '2', target]);
  return target;
}

// MP4/H.264 is the only container instagram reliably transcodes.
function ensureMp4(file, { reel = false } = {}) {
  ensureFile(file);
  const ext = path.extname(file).toLowerCase();
  if (!VIDEO_EXT.has(ext)) throw new Error(`unsupported video type: ${ext}`);
  const stat = fs.statSync(file);
  if (stat.size > VIDEO_LIMIT) throw new Error(`video too large: ${bytes(stat.size)} > 1GB`);
  if (ext === '.mp4') return file;
  if (!hasFfmpeg()) throw new Error('ffmpeg required to convert video — pkg install ffmpeg');
  const target = tmpFile('.mp4');
  const filters = reel
    ? ['-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920']
    : [];
  run('ffmpeg', [
    '-y',
    '-i',
    file,
    '-c:v',
    'libx264',
    '-profile:v',
    'high',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    '23',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    ...filters,
    target,
  ]);
  return target;
}

function makeCover(videoFile) {
  if (!hasFfmpeg()) throw new Error('ffmpeg required to extract a cover frame — pkg install ffmpeg');
  const target = tmpFile('.jpg');
  run('ffmpeg', ['-y', '-ss', '00:00:01', '-i', videoFile, '-frames:v', '1', '-q:v', '2', target]);
  if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
    run('ffmpeg', ['-y', '-i', videoFile, '-frames:v', '1', '-q:v', '2', target]);
  }
  return target;
}

function videoDuration(videoFile) {
  const output = run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=nw=1:nk=1',
    videoFile,
  ]);
  return Number.parseFloat(output.trim()) || 0;
}

function photoDimensions(file) {
  try {
    return imageSize(file);
  } catch {
    return { width: 1520, height: 2048 };
  }
}

async function findAudio(ig, query) {
  const feed = ig.feed.musicSearch(query);
  feed.searchSessionId = feed.searchSessionId || crypto.randomUUID();
  const items = await feed.items();
  if (!items?.length) return null;
  const pick = items[0];
  return {
    id: pick.id,
    title: pick.title,
    artist: pick.artist_name,
    cover: pick.cover_artwork_thumbnail_uri,
    audioClusterId: pick.audio_cluster_id || pick.id,
    duration: pick.duration_in_ms,
  };
}

function musicParams(track, startMs = 0, durationMs = 15000) {
  return JSON.stringify({
    audio_asset_id: String(track.id),
    audio_cluster_id: String(track.audioClusterId || track.id),
    audio_asset_start_time: startMs,
    overlap_duration: durationMs,
    derived_content_id: crypto.randomUUID(),
    music_browse_session_id: crypto.randomUUID(),
  });
}

// publish.video configures through media.configureVideo; injecting here keeps
// product_type and music_params attached to the one call instagram reads.
async function withConfigureExtra(ig, extra, fn) {
  const original = ig.media.configureVideo.bind(ig.media);
  ig.media.configureVideo = (options) => original({ ...options, ...extra });
  try {
    return await fn();
  } finally {
    ig.media.configureVideo = original;
  }
}

async function findLocation(ig, query, coords = { lat: 0, lng: 0 }) {
  const { body } = await ig.locationSearch.index(coords.lat, coords.lng, query);
  const place = (body.venues || [])[0];
  if (!place) return null;
  return {
    name: place.name,
    lat: place.lat ?? coords.lat,
    lng: place.lng ?? coords.lng,
    external_id_source: 'facebook_places_id',
    external_id: place.external_id || place.pk,
    address: place.address || '',
  };
}

function buildUserTags(ids) {
  const list = ids.filter(Boolean);
  if (!list.length) return null;
  const count = list.length;
  return {
    in: list.map((id, index) => ({
      user_id: String(id),
      position: [Number((0.15 + (0.7 * index) / Math.max(count - 1, 1)).toFixed(3)), 0.55],
    })),
  };
}

async function postPhoto(ig, { file, caption, location, userTags }) {
  const jpeg = ensureJpeg(file);
  const buffer = fs.readFileSync(jpeg);
  const options = { file: buffer, caption: caption || '' };
  if (location) options.location = location;
  if (userTags) options.usertags = buildUserTags(userTags);
  const result = await ig.publish.photo(options);
  return { ok: true, pk: result.media.pk, code: result.media.code, type: 'photo' };
}

async function postVideo(ig, { file, caption, cover, location, userTags, reel = false, audio, muteAudio = false }) {
  const mp4 = ensureMp4(file, { reel });
  const seconds = videoDuration(mp4);
  if (reel && seconds > REEL_MAX_SECONDS) {
    throw new Error(`reel is ${Math.round(seconds)}s — instagram caps at ${REEL_MAX_SECONDS}s`);
  }
  if (!reel && seconds > 60) {
    throw new Error(`${Math.round(seconds)}s is longer than a feed video (60s) — use: insta post reel`);
  }
  if (seconds < 2) say.warn(`short video (${seconds.toFixed(1)}s) — instagram may reject under 2s`);
  const coverFile = cover ? ensureJpeg(cover) : makeCover(mp4);
  const video = fs.readFileSync(mp4);
  const coverImage = fs.readFileSync(coverFile);

  const extra = {};
  if (reel) extra.product_type = 'reels';
  if (audio) {
    extra.music_params = musicParams(audio);
    extra.audio_muted = muteAudio ? 'true' : 'false';
  }

  const options = { video, coverImage, caption: caption || '' };
  if (location) options.location = location;
  if (userTags) options.usertags = buildUserTags(userTags);

  const result = await withConfigureExtra(ig, extra, () => ig.publish.video(options));
  return {
    ok: true,
    pk: result.media.pk,
    code: result.media.code,
    type: reel ? 'reel' : 'video',
    audio: audio?.title || null,
  };
}

async function postAlbum(ig, { files, caption, location }) {
  const items = files.map((file) => {
    const ext = path.extname(file).toLowerCase();
    if (IMAGE_EXT.has(ext)) return { file: fs.readFileSync(ensureJpeg(file)) };
    if (VIDEO_EXT.has(ext)) {
      const mp4 = ensureMp4(file);
      return { video: fs.readFileSync(mp4), coverImage: fs.readFileSync(makeCover(mp4)) };
    }
    throw new Error(`unsupported album item: ${file}`);
  });
  const options = { items, caption: caption || '' };
  if (location) options.location = location;
  const result = await ig.publish.album(options);
  return { ok: true, pk: result.media?.pk, code: result.media?.code, type: 'album', count: items.length };
}

async function postStory(ig, { file, caption, closeFriends, shareTo }) {
  ensureFile(file);
  const ext = path.extname(file).toLowerCase();
  const options = {};
  if (closeFriends) options.toBesties = true;
  if (shareTo?.length) {
    options.recipientUsers = shareTo;
    options.viewMode = 'replayable';
    options.replyType = 'story_mention';
  }

  if (IMAGE_EXT.has(ext)) {
    options.file = fs.readFileSync(ensureJpeg(file));
  } else if (VIDEO_EXT.has(ext)) {
    const mp4 = ensureMp4(file);
    options.video = fs.readFileSync(mp4);
    options.coverImage = fs.readFileSync(makeCover(mp4));
  } else {
    throw new Error(`unsupported story type: ${ext}`);
  }

  const result = await ig.publish.story(options);
  return {
    ok: true,
    pk: result.media?.pk,
    type: 'story',
    audience: closeFriends ? 'close friends' : shareTo?.length ? `direct (${shareTo.length})` : 'public',
  };
}

module.exports = {
  IMAGE_EXT,
  VIDEO_EXT,
  ensureJpeg,
  ensureMp4,
  makeCover,
  videoDuration,
  photoDimensions,
  findAudio,
  findLocation,
  buildUserTags,
  musicParams,
  postPhoto,
  postVideo,
  postAlbum,
  postStory,
  hasFfmpeg,
};
