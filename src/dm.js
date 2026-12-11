'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { resolveMediaPk, say, pace, human, formatDate, ago, isDryRun, table, ensureFile, parseList } = require('./util');
const { resolveUser } = require('./social');
const { ensureJpeg, ensureMp4, IMAGE_EXT, VIDEO_EXT } = require('./publish');

function looksLikeThreadId(value) {
  return /^\d{15,}$/.test(String(value));
}

function userLabel(users, viewerId) {
  const others = (users || []).filter((u) => String(u.pk) !== String(viewerId));
  if (others.length === 0) return 'you';
  return others.map((u) => u.username).join(', ');
}

// A target is either a thread id, a username, or the pk of a user.
async function threadEntity(ig, target) {
  if (looksLikeThreadId(target)) return ig.entity.directThread(String(target));
  if (/^\d+$/.test(String(target))) return ig.entity.directThread([String(target)]);
  const user = await resolveUser(ig, target);
  return ig.entity.directThread([String(user.pk)]);
}

async function threadIdFor(ig, target) {
  if (looksLikeThreadId(target)) return String(target);
  const pk = /^\d+$/.test(String(target)) ? String(target) : String((await resolveUser(ig, target)).pk);
  const thread = await ig.directThread.getByParticipants([pk]);
  if (!thread?.thread?.thread_id) throw new Error(`no thread with ${target} — send a message first`);
  return thread.thread.thread_id;
}

function preview(item) {
  if (!item) return '';
  switch (item.item_type) {
    case 'text':
      return item.text || '';
    case 'media':
      return item.media?.code ? `[photo ${item.media.code}]` : '[photo]';
    case 'media_share':
      return `[post ${item.media_share?.code || ''}] ${item.media_share?.caption?.text || ''}`.trim();
    case 'reel_share':
      return `[reel] ${item.reel_share?.text || item.text || ''}`.trim();
    case 'story_share':
      return '[story share]';
    case 'link':
      return `[link] ${item.link?.text || item.link?.link_url || ''}`.trim();
    case 'like':
      return '[liked a message]';
    case 'voice_media':
      return '[voice message]';
    case 'animated_media':
      return '[gif]';
    case 'action_log':
      return `[${item.action_log?.description || 'activity'}]`;
    default:
      return `[${item.item_type}]`;
  }
}

function lastItemOf(thread) {
  return thread.last_permanent_item || thread.items?.[0] || null;
}

async function inbox(ig, { limit = 20 } = {}) {
  const feed = ig.feed.directInbox();
  const threads = await feed.items();
  const viewer = String(ig.state.cookieUserId);
  return threads.slice(0, limit).map((thread) => {
    const last = lastItemOf(thread);
    return {
      threadId: thread.thread_id,
      users: userLabel(thread.users, viewer),
      unread: thread.read_state === 1,
      group: Boolean(thread.is_group),
      muted: Boolean(thread.muted),
      lastActivity: thread.last_activity_at,
      when: ago(thread.last_activity_at / 1000),
      preview: preview(last),
      lastSender: last?.user_id ? (thread.users.find((u) => String(u.pk) === String(last.user_id))?.username || last.user_id) : null,
    };
  });
}

async function threadMessages(ig, target, { limit = 20 } = {}) {
  const id = await threadIdFor(ig, target);
  const feed = ig.feed.directThread({ thread_id: id });
  const items = await feed.items();
  const viewer = String(ig.state.cookieUserId);
  return {
    threadId: id,
    messages: items.slice(0, limit).map((item) => ({
      id: item.item_id,
      from: String(item.user_id) === viewer ? 'me' : String(item.user_id),
      type: item.item_type,
      text: preview(item),
      at: item.timestamp / 1000,
      when: formatDate(item.timestamp / 1000),
      reactions: (item.reactions || []).map((r) => `${r.emoji} ${r.sender_id}`),
    })),
  };
}

async function findThreadIdByUser(ig, username) {
  const user = await resolveUser(ig, username);
  const threads = await ig.feed.directInbox().items();
  const match = threads.find((thread) =>
    (thread.users || []).some((u) => String(u.pk) === String(user.pk)),
  );
  if (match) return { threadId: match.thread_id, user };
  return { threadId: null, user };
}

async function sendText(ig, target, text) {
  if (isDryRun()) return { target: String(target), text, dryRun: true };
  const thread = await threadEntity(ig, target);
  const result = await thread.broadcastText(text);
  return { target: String(target), sent: true, text, itemId: result.item_id || result.payload?.item_id };
}

async function sendMedia(ig, target, file, { caption } = {}) {
  ensureFile(file);
  const ext = path.extname(file).toLowerCase();
  if (isDryRun()) return { target: String(target), file, dryRun: true };
  const thread = await threadEntity(ig, target);

  if (IMAGE_EXT.has(ext)) {
    const result = await thread.broadcastPhoto({ file: fs.readFileSync(ensureJpeg(file)) });
    return { target: String(target), sent: true, kind: 'photo', itemId: result.item_id || result.payload?.item_id };
  }
  if (VIDEO_EXT.has(ext)) {
    const result = await thread.broadcastVideo({
      video: fs.readFileSync(ensureMp4(file)),
      caption,
    });
    return { target: String(target), sent: true, kind: 'video', itemId: result.item_id || result.payload?.item_id };
  }
  throw new Error(`unsupported dm attachment: ${ext}`);
}

async function sendPost(ig, target, media, text) {
  const pk = resolveMediaPk(media);
  if (isDryRun()) return { target: String(target), media: pk, dryRun: true };
  const thread = await threadEntity(ig, target);
  const result = await thread.broadcastPost(pk);
  if (text) {
    await pace({ min: 400, max: 1200 });
    await thread.broadcastText(text);
  }
  return { target: String(target), sent: true, kind: 'post', itemId: result.item_id || result.payload?.item_id };
}

async function sendReel(ig, target, media) {
  const pk = resolveMediaPk(media);
  if (isDryRun()) return { target: String(target), media: pk, dryRun: true };
  const thread = await threadEntity(ig, target);
  const result = await thread.broadcastReel({ mediaId: pk });
  return { target: String(target), sent: true, kind: 'reel', itemId: result.item_id || result.payload?.item_id };
}

async function sendProfile(ig, target, username) {
  const user = await resolveUser(ig, username);
  if (isDryRun()) return { target: String(target), profile: user.username, dryRun: true };
  const thread = await threadEntity(ig, target);
  const result = await thread.broadcastProfile(user.pk);
  return { target: String(target), sent: true, kind: 'profile', itemId: result.item_id || result.payload?.item_id };
}

async function searchMessages(ig, { text, limit = 50, pages = 3 } = {}) {
  const feed = ig.feed.directInbox();
  const viewer = String(ig.state.cookieUserId);
  const needle = String(text).toLowerCase();
  const hits = [];

  for (let page = 0; page < pages; page += 1) {
    const threads = await feed.items();
    for (const thread of threads) {
      const id = thread.thread_id;
      const threadFeed = ig.feed.directThread({ thread_id: id });
      const items = await threadFeed.items();
      for (const item of items) {
        const body = preview(item).toLowerCase();
        if (!body.includes(needle)) continue;
        hits.push({
          threadId: id,
          users: userLabel(thread.users, viewer),
          from: String(item.user_id) === viewer ? 'me' : item.user_id,
          text: preview(item),
          when: formatDate(item.timestamp / 1000),
          itemId: item.item_id,
        });
        if (hits.length >= limit) return hits;
      }
    }
    if (!feed.isMoreAvailable()) break;
  }
  return hits;
}

async function markSeen(ig, target, itemId) {
  const id = await threadIdFor(ig, target);
  if (itemId) {
    const result = await ig.entity.directThread(id).markItemSeen(String(itemId));
    return { threadId: id, itemId, seen: true, result };
  }
  const items = await ig.feed.directThread({ thread_id: id }).items();
  const last = items[0];
  if (!last) return { threadId: id, seen: false, reason: 'empty thread' };
  await ig.entity.directThread(id).markItemSeen(String(last.item_id));
  return { threadId: id, itemId: last.item_id, seen: true };
}

async function unsend(ig, target, itemId) {
  const id = await threadIdFor(ig, target);
  await ig.entity.directThread(id).deleteItem(String(itemId));
  return { threadId: id, itemId, deleted: true };
}

async function react(ig, { target, itemId, emoji = '❤️' }) {
  const id = await threadIdFor(ig, target);
  const { body } = await ig.request.send({
    url: `/api/v1/direct_v2/threads/${id}/items/${itemId}/reaction/`,
    method: 'POST',
    form: {
      client_context: crypto.randomUUID(),
      action_source: 'raven',
      reaction_name: emoji,
      reaction_status: 'created',
      _csrftoken: ig.state.cookieCsrfToken,
    },
  });
  return { threadId: id, itemId, emoji, status: body?.status || 'ok' };
}

async function muteThread(ig, target) {
  const id = await threadIdFor(ig, target);
  await ig.entity.directThread(id).mute();
  return { threadId: id, muted: true };
}

async function unmuteThread(ig, target) {
  const id = await threadIdFor(ig, target);
  await ig.entity.directThread(id).unmute();
  return { threadId: id, muted: false };
}

async function createGroup(ig, usernames, { title } = {}) {
  const users = [];
  for (const name of usernames) users.push(await resolveUser(ig, name));
  const pks = users.map((u) => String(u.pk));
  if (isDryRun()) return { users: users.map((u) => u.username), title: title || null, dryRun: true };
  const result = await ig.direct.createGroupThread(pks, title || '');
  return {
    threadId: result.thread_id,
    users: users.map((u) => u.username),
    title: result.thread_title || title || null,
  };
}

async function pendingInbox(ig, { limit = 20 } = {}) {
  const threads = await ig.feed.directPending().items();
  return threads.slice(0, limit).map((thread) => ({
    threadId: thread.thread_id,
    users: (thread.users || []).map((u) => u.username).join(', '),
    preview: preview(lastItemOf(thread)),
  }));
}

async function approveThreads(ig, targets) {
  const ids = [];
  for (const target of targets) ids.push(await threadIdFor(ig, target));
  await ig.directThread.approveMultiple(ids);
  return { approved: ids };
}

function printThreads(rows) {
  table(rows, [
    { label: '', value: (t) => (t.unread ? '●' : ' ') },
    { label: 'THREAD', value: (t) => t.threadId },
    { label: 'WITH', value: (t) => t.users },
    { label: 'WHEN', value: (t) => t.when },
    { label: 'LAST', value: (t) => `${t.lastSender ? t.lastSender + ': ' : ''}${t.preview}`.slice(0, 60) },
  ]);
}

function printMessages(rows) {
  table(rows, [
    { label: 'WHEN', value: (m) => m.when },
    { label: 'FROM', value: (m) => m.from },
    { label: 'TYPE', value: (m) => m.type },
    { label: 'TEXT', value: (m) => m.text.slice(0, 80) },
    { label: 'ID', value: (m) => m.id },
  ]);
}

module.exports = {
  threadEntity,
  threadIdFor,
  findThreadIdByUser,
  inbox,
  threadMessages,
  sendText,
  sendMedia,
  sendPost,
  sendReel,
  sendProfile,
  searchMessages,
  markSeen,
  unsend,
  react,
  muteThread,
  unmuteThread,
  createGroup,
  pendingInbox,
  approveThreads,
  preview,
  userLabel,
  printThreads,
  printMessages,
};
