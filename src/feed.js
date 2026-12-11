'use strict';

const { pace, say, human, ago, formatDate, isDryRun, sleep, randInt, table, paint } = require('./util');
const { collectFeed } = require('./download');
const { resolveUser } = require('./social');

function entrySummary(item) {
  const media = item.media || item;
  return {
    pk: media.pk,
    code: media.code,
    url: media.code ? `https://www.instagram.com/p/${media.code}/` : null,
    author: media.user?.username,
    authorPk: media.user?.pk,
    type: media.media_type === 8 ? 'carousel' : media.media_type === 2 ? 'video' : 'photo',
    productType: media.product_type || 'feed',
    caption: (media.caption?.text || '').replace(/\s+/g, ' ').slice(0, 80),
    likes: human(media.like_count),
    comments: human(media.comment_count),
    plays: media.play_count ?? null,
    when: ago(media.taken_at),
    takenAt: media.taken_at,
  };
}

async function timeline(ig, { limit = 10 } = {}) {
  const items = await collectFeed(ig.feed.timeline(), limit);
  return items.filter((item) => item.media || item.pk).map(entrySummary);
}

async function explore(ig, { limit = 10 } = {}) {
  const items = await collectFeed(ig.feed.discover(), limit);
  return items.filter((item) => item.media || item.pk).map(entrySummary);
}

async function hashtag(ig, tag, { limit = 10, tab } = {}) {
  const clean = String(tag).replace(/^#/, '');
  const feed = tab === 'recent' ? ig.feed.tags(clean, 'recent') : ig.feed.tag(clean);
  const items = await collectFeed(feed, limit);
  return items.filter((item) => item.media || item.pk).map(entrySummary);
}

async function userPosts(ig, username, { limit = 10 } = {}) {
  const user = await resolveUser(ig, username);
  const items = await collectFeed(ig.feed.user(user.pk), limit);
  return items.map(entrySummary);
}

// Tray = everyone with an unseen story right now.
async function reelsTray(ig, { limit = 30 } = {}) {
  const tray = await ig.feed.reelsTray().items();
  const viewer = String(ig.state.cookieUserId);
  return tray
    .filter((item) => String(item.user?.pk) !== viewer)
    .slice(0, limit)
    .map((item) => ({
      username: item.user?.username,
      pk: item.user?.pk,
      unseenCount: item.seen ?? 0,
      mediaCount: item.media_count ?? 0,
      latestAt: item.items?.[0]?.taken_at || null,
    }));
}

// Scrolls reels like a person: dwell, mark seen, optional like.
async function watchReels(ig, { count = 10, likeChance = 0, dwell = [3000, 7000], users = [] } = {}) {
  let reels = [];
  if (users.length) {
    const pks = [];
    for (const name of users) pks.push(String((await resolveUser(ig, name)).pk));
    const media = await ig.feed.reelsMedia({ userIds: pks }).items();
    reels = media.map((item) => ({ media: item, owner: item.user?.pk }));
  } else {
    const tray = await ig.feed.reelsTray().items();
    for (const entry of tray) {
      if (reels.length >= count * 2) break;
      if (!entry.user?.pk) continue;
      try {
        const media = await ig.feed.reelsMedia({ userIds: [entry.user.pk] }).items();
        for (const item of media) reels.push({ media: item, owner: entry.user.pk });
      } catch {
        /* tray entry with expired media */
      }
    }
  }

  const watched = [];
  for (const { media, owner } of reels.slice(0, count)) {
    const dwellMs = randInt(dwell[0], dwell[1]);
    const entry = {
      pk: media.pk,
      author: media.user?.username,
      caption: (media.caption?.text || '').slice(0, 60),
      plays: human(media.play_count ?? 0),
      dwellMs,
      liked: false,
    };
    if (!isDryRun()) {
      await sleep(dwellMs);
      try {
        await ig.media.seen({ [media.pk]: [owner || media.user?.pk] });
        entry.seen = true;
      } catch (err) {
        entry.seen = false;
        entry.seenError = err.message;
      }
      if (likeChance > 0 && Math.random() < likeChance) {
        try {
          await ig.media.like({ mediaId: media.pk, moduleInfo: { module_name: 'reels_viewer' } });
          entry.liked = true;
        } catch (err) {
          entry.likeError = err.message;
        }
      }
      await pace({ min: 700, max: 2200 });
    }
    watched.push(entry);
    say.dim(`▶ @${entry.author} • ${entry.dwellMs}ms${entry.liked ? ' ❤' : ''} ${entry.caption}`);
  }
  return watched;
}

async function storiesList(ig, username, { limit = 20 } = {}) {
  const user = await resolveUser(ig, username);
  const items = await ig.feed.userStory(user.pk).items();
  return items.slice(0, limit).map((item) => ({
    pk: item.pk,
    type: item.media_type === 2 ? 'video' : 'photo',
    when: formatDate(item.taken_at * 1000),
    expiresAt: formatDate(item.expiring_at * 1000),
    viewers: item.viewer_count ?? null,
    caption: item.caption?.text || '',
  }));
}

// Marks every unseen story item from the given users as seen.
async function viewStories(ig, { usernames = [], limit = 20 } = {}) {
  const targets = usernames.length ? usernames : (await reelsTray(ig, { limit: 30 })).map((u) => u.username);
  const results = [];
  for (const name of targets.slice(0, limit)) {
    try {
      const user = await resolveUser(ig, name);
      const items = await ig.feed.userStory(user.pk).items();
      if (!items.length) {
        results.push({ username: name, viewed: 0 });
        continue;
      }
      if (isDryRun()) {
        results.push({ username: name, viewed: items.length, dryRun: true });
        continue;
      }
      const seen = {};
      for (const item of items) seen[item.pk] = [user.pk];
      await ig.media.seen(seen);
      results.push({ username: name, viewed: items.length });
      say.ok(`viewed ${items.length} story item(s) from @${name}`);
      await pace({ min: 900, max: 2600 });
    } catch (err) {
      results.push({ username: name, error: err.message });
      say.warn(`@${name}: ${err.message}`);
    }
  }
  return results;
}

// Engages a hashtag feed: like, optionally comment. Used by `insta auto engage`.
async function engageHashtag(ig, { tag, count = 10, like = true, comment, delays } = {}) {
  const clean = String(tag).replace(/^#/, '');
  const items = await collectFeed(ig.feed.tags(clean, 'recent'), count);
  const done = [];
  for (const item of items) {
    const media = item.media || item;
    if (!media.pk) continue;
    const record = { pk: media.pk, author: media.user?.username, liked: false, commented: false };
    if (isDryRun()) {
      done.push({ ...record, dryRun: true });
      continue;
    }
    try {
      if (like) {
        await pace(delays);
        await ig.media.like({ mediaId: media.pk, moduleInfo: { module_name: 'feed_hashtag' } });
        record.liked = true;
      }
      if (comment) {
        await pace(delays);
        await ig.media.comment({ mediaId: media.pk, text: comment });
        record.commented = true;
      }
      done.push(record);
      say.ok(`@${record.author} ${record.liked ? '❤' : ''}${record.commented ? ' 💬' : ''}`);
    } catch (err) {
      done.push({ ...record, error: err.message });
      say.warn(`@${media.user?.username}: ${err.message}`);
    }
  }
  return done;
}

function printEntries(rows) {
  table(rows, [
    { label: 'CODE', value: (e) => e.code },
    { label: 'AUTHOR', value: (e) => `@${e.author}` },
    { label: 'TYPE', value: (e) => e.productType || e.type },
    { label: 'LIKES', value: (e) => e.likes },
    { label: 'WHEN', value: (e) => e.when },
    { label: 'CAPTION', value: (e) => e.caption },
  ]);
}

module.exports = {
  timeline,
  explore,
  hashtag,
  userPosts,
  reelsTray,
  watchReels,
  storiesList,
  viewStories,
  engageHashtag,
  printEntries,
  entrySummary,
};
