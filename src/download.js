'use strict';

const fs = require('fs');
const path = require('path');
const { PATHS, ensureDirs } = require('./config');
const { download, guessExt, resolveMediaPk, say, bytes } = require('./util');

function pickImage(media) {
  const candidates = media.image_versions2?.candidates || [];
  return candidates[0]?.url || null;
}

function pickVideo(media) {
  return media.video_url || media.video_versions?.[0]?.url || null;
}

function mediaItems(media) {
  if (media.carousel_media?.length) return media.carousel_media;
  if (media.media_type === 8 && media.carousel_media) return media.carousel_media;
  return [media];
}

function safeName(text) {
  return String(text).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
}

// Downloads every asset of one post/reel. Returns the file list.
async function downloadMedia(ig, pk, options = {}) {
  ensureDirs();
  const dir = options.dir || path.join(PATHS.downloads);
  const media = await ig.media.info(pk);
  const root = media.items?.[0] || media;
  const username = root.user?.username || 'unknown';
  const shortcode = root.code || pk;
  const base = path.join(dir, safeName(`${username}_${shortcode}`));
  fs.mkdirSync(dir, { recursive: true });

  const files = [];
  const items = mediaItems(root);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const suffix = items.length > 1 ? `_${i + 1}` : '';
    const videoUrl = pickVideo(item);
    if (videoUrl) {
      const target = `${base}${suffix}.mp4`;
      const result = await download(videoUrl, target);
      files.push(result.path);
      if (!options.quiet) say.ok(`video ${result.path} (${bytes(result.size)})`);
    }
    const imageUrl = pickImage(item);
    if (imageUrl && (!videoUrl || options.thumbs)) {
      const target = `${base}${suffix}.jpg`;
      const result = await download(imageUrl, target);
      files.push(result.path);
      if (!options.quiet) say.ok(`photo ${result.path} (${bytes(result.size)})`);
    }
  }

  const captionFile = `${base}.txt`;
  const caption = root.caption?.text || '';
  fs.writeFileSync(
    captionFile,
    [
      `author: ${username}`,
      `url: https://www.instagram.com/p/${shortcode}/`,
      `likes: ${root.like_count ?? 0}`,
      `comments: ${root.comment_count ?? 0}`,
      `taken_at: ${root.taken_at ? new Date(root.taken_at * 1000).toISOString() : ''}`,
      '',
      caption,
    ].join('\n'),
  );
  files.push(captionFile);

  return { files, media: root, dir };
}

async function downloadUrl(url, options = {}) {
  ensureDirs();
  const dir = options.dir || path.join(PATHS.downloads);
  const ext = guessExt(url) || '.bin';
  const target = path.join(dir, `${safeName(path.basename(new URL(url).pathname) || 'asset')}${ext}`);
  const result = await download(url, target);
  return { files: [result.path], media: null, dir };
}

async function collectFeed(feed, limit) {
  const items = [];
  let guard = 0;
  while (items.length < limit && guard < 50) {
    guard += 1;
    const page = await feed.items();
    if (!page?.length) break;
    items.push(...page);
    if (typeof feed.isMoreAvailable === 'function' && !feed.isMoreAvailable()) break;
  }
  return items.slice(0, limit);
}

async function downloadPost(ig, input, options = {}) {
  const pk = resolveMediaPk(input);
  return downloadMedia(ig, pk, options);
}

async function downloadUser(ig, username, options = {}) {
  const user = await ig.user.searchExact(username);
  if (!user) throw new Error(`no such user: ${username}`);
  const limit = options.limit || 12;
  const items = await collectFeed(ig.feed.user(user.pk), limit);
  const out = [];
  for (const item of items) {
    if (item.media_type === 1 && !options.photos) continue;
    const result = await downloadMedia(ig, item.pk, { ...options, quiet: true });
    out.push(...result.files);
    say.ok(`${item.code} → ${result.files.filter((f) => !f.endsWith('.txt')).length} file(s)`);
  }
  return out;
}

async function downloadSaved(ig, options = {}) {
  const limit = options.limit || 12;
  const items = await collectFeed(ig.feed.saved(), limit);
  const out = [];
  for (const item of items) {
    const media = item.media || item;
    const result = await downloadMedia(ig, media.pk, { ...options, quiet: true });
    out.push(...result.files);
    say.ok(`${media.code || media.pk} → ${result.files.filter((f) => !f.endsWith('.txt')).length} file(s)`);
  }
  return out;
}

module.exports = {
  pickImage,
  pickVideo,
  mediaItems,
  downloadMedia,
  downloadUrl,
  downloadPost,
  downloadUser,
  downloadSaved,
  collectFeed,
};
