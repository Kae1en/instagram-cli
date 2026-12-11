'use strict';

const fs = require('fs');
const path = require('path');

const { resolveMediaPk, say, table, out, formatDate, human, isDryRun, pace } = require('./util');
const { downloadMedia, collectFeed } = require('./download');
const { postPhoto, postVideo, postAlbum, IMAGE_EXT } = require('./publish');

const LIKE_MODULE = { module_name: 'feed_timeline' };

async function like(ig, inputs, delays) {
  const results = [];
  for (const input of inputs) {
    const pk = resolveMediaPk(input);
    if (isDryRun()) {
      results.push({ pk, liked: true, dryRun: true });
      continue;
    }
    await pace(delays);
    await ig.media.like({ mediaId: pk, moduleInfo: LIKE_MODULE });
    results.push({ pk, liked: true });
  }
  return results;
}

async function unlike(ig, inputs, delays) {
  const results = [];
  for (const input of inputs) {
    const pk = resolveMediaPk(input);
    if (isDryRun()) {
      results.push({ pk, unliked: true, dryRun: true });
      continue;
    }
    await pace(delays);
    await ig.media.unlike({ mediaId: pk, moduleInfo: LIKE_MODULE });
    results.push({ pk, unliked: true });
  }
  return results;
}

async function save(ig, inputs, delays) {
  const results = [];
  for (const input of inputs) {
    const pk = resolveMediaPk(input);
    if (isDryRun()) {
      results.push({ pk, saved: true, dryRun: true });
      continue;
    }
    await pace(delays);
    await ig.media.save(pk);
    results.push({ pk, saved: true });
  }
  return results;
}

async function unsave(ig, inputs, delays) {
  const results = [];
  for (const input of inputs) {
    const pk = resolveMediaPk(input);
    if (isDryRun()) {
      results.push({ pk, unsaved: true, dryRun: true });
      continue;
    }
    await pace(delays);
    await ig.media.unsave(pk);
    results.push({ pk, unsaved: true });
  }
  return results;
}

async function comment(ig, { media, text, replyTo }) {
  const pk = resolveMediaPk(media);
  if (isDryRun()) return { pk, text, dryRun: true };
  const result = await ig.media.comment({ mediaId: pk, text, replyToCommentId: replyTo });
  return {
    pk,
    commentId: result.pk,
    text: result.text,
    user: result.user?.username,
    createdAt: result.created_at_utc,
  };
}

async function comments(ig, { media, limit = 30 }) {
  const pk = resolveMediaPk(media);
  const feed = ig.feed.mediaComments(pk);
  const items = await collectFeed(feed, limit);
  return items.map((item) => ({
    id: item.pk,
    user: item.user?.username,
    text: item.text,
    likes: item.comment_like_count ?? 0,
    replies: item.child_comment_count ?? 0,
    created: formatDate((item.created_at_utc || 0) * 1000),
  }));
}

async function deleteComments(ig, { media, ids }) {
  const pk = resolveMediaPk(media);
  if (isDryRun()) return { pk, deleted: ids, dryRun: true };
  await ig.media.commentsBulkDelete(pk, ids.map(String));
  return { pk, deleted: ids.length };
}

async function deletePost(ig, media) {
  const pk = resolveMediaPk(media);
  if (isDryRun()) return { pk, deleted: true, dryRun: true };
  const info = await ig.media.info(pk);
  const root = info.items?.[0];
  const mediaType = root?.media_type === 8 ? 'CAROUSEL' : root?.media_type === 2 ? 'VIDEO' : 'PHOTO';
  await ig.media.delete({ mediaId: pk, mediaType });
  return { pk, deleted: true, mediaType };
}

async function editCaption(ig, { media, caption }) {
  const pk = resolveMediaPk(media);
  if (isDryRun()) return { pk, caption, dryRun: true };
  const result = await ig.media.editMedia({ mediaId: pk, captionText: caption });
  return { pk, caption: result.media?.caption?.text ?? caption, edited: true };
}

async function likers(ig, { media, limit = 50 }) {
  const pk = resolveMediaPk(media);
  const result = await ig.media.likers(pk);
  return (result.users || []).slice(0, limit).map((user) => ({
    username: user.username,
    fullName: user.full_name,
    pk: user.pk,
    private: user.is_private,
  }));
}

async function mediaInfo(ig, media) {
  const pk = resolveMediaPk(media);
  const info = await ig.media.info(pk);
  const root = info.items?.[0];
  if (!root) throw new Error(`media not found: ${media}`);
  return {
    pk: root.pk,
    shortcode: root.code,
    url: `https://www.instagram.com/p/${root.code}/`,
    author: root.user?.username,
    authorPk: root.user?.pk,
    type: root.media_type === 8 ? 'carousel' : root.media_type === 2 ? 'video' : 'photo',
    productType: root.product_type || 'feed',
    caption: root.caption?.text || '',
    likes: human(root.like_count),
    comments: human(root.comment_count),
    plays: root.play_count ?? root.view_count ?? null,
    takenAt: formatDate((root.taken_at || 0) * 1000),
    location: root.location?.name || null,
    videoUrl: root.video_url || null,
    audio: root.clips_metadata?.original_sound_info?.original_audio_title || null,
    carouselCount: root.carousel_media?.length || 0,
  };
}

// Repost = pull the source asset, republish on this account, credit optional.
// The private API has no native repost endpoint.
async function repost(ig, { media, caption, credit = true, asReel = false }) {
  const pk = resolveMediaPk(media);
  const result = await downloadMedia(ig, pk, { quiet: true });
  const source = result.media;
  const author = source.user?.username || 'unknown';
  const mediaFiles = result.files.filter((file) => /\.(mp4|jpe?g)$/i.test(file));
  if (!mediaFiles.length) throw new Error('no downloadable asset on that post');
  const mediaFile = mediaFiles[0];

  const baseCaption = caption || source.caption?.text || '';
  const finalCaption = credit
    ? `${baseCaption}\n\n📸 @${author}`.trim()
    : baseCaption;

  if (isDryRun()) return { source: pk, author, caption: finalCaption, dryRun: true };

  const ext = path.extname(mediaFile).toLowerCase();
  let published;
  if (mediaFiles.length > 1) {
    published = await postAlbum(ig, { files: mediaFiles, caption: finalCaption });
  } else if (ext === '.mp4') {
    published = await postVideo(ig, {
      file: mediaFile,
      caption: finalCaption,
      reel: asReel || source.product_type === 'clips',
    });
  } else if (IMAGE_EXT.has(ext)) {
    published = await postPhoto(ig, { file: mediaFile, caption: finalCaption });
  } else {
    throw new Error(`cannot repost ${ext} assets`);
  }
  return { source: pk, author, caption: finalCaption, published };
}

function printComments(rows) {
  if (rows.length === 0) {
    say.dim('no comments');
    return;
  }
  table(rows, [
    { label: 'ID', value: (row) => row.id },
    { label: 'USER', value: (row) => row.user },
    { label: 'LIKES', value: (row) => row.likes },
    { label: 'WHEN', value: (row) => row.created },
    { label: 'TEXT', value: (row) => row.text },
  ]);
}

module.exports = {
  like,
  unlike,
  save,
  unsave,
  comment,
  comments,
  deleteComments,
  deletePost,
  editCaption,
  likers,
  mediaInfo,
  repost,
  printComments,
};
