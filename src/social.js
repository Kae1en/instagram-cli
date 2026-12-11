'use strict';

const { PATHS, readJson, writeJson } = require('./config');
const { say, pace, human, isDryRun, table, parseList } = require('./util');
const { collectFeed } = require('./download');

function loadFollowLog() {
  return readJson(PATHS.followLog, {});
}

function markFollowed(username) {
  const log = loadFollowLog();
  log[username] = new Date().toISOString();
  writeJson(PATHS.followLog, log);
}

function markUnfollowed(username) {
  const log = loadFollowLog();
  delete log[username];
  writeJson(PATHS.followLog, log);
}

async function resolveUser(ig, input) {
  const raw = String(input).replace(/^@/, '').trim();
  if (/^\d+$/.test(raw)) return ig.user.info(raw);
  const exact = await ig.user.searchExact(raw);
  if (!exact) throw new Error(`no such user: ${raw}`);
  return exact;
}

async function follow(ig, names, options = {}) {
  const results = [];
  for (const name of names) {
    const user = await resolveUser(ig, name);
    if (isDryRun()) {
      results.push({ username: user.username, followed: true, dryRun: true });
      continue;
    }
    await pace(options.delays);
    const status = await ig.friendship.create(user.pk);
    markFollowed(user.username);
    results.push({
      username: user.username,
      followed: Boolean(status.following),
      requested: Boolean(status.outgoing_request),
    });
  }
  return results;
}

async function unfollow(ig, names, options = {}) {
  const results = [];
  for (const name of names) {
    const user = await resolveUser(ig, name);
    if (isDryRun()) {
      results.push({ username: user.username, unfollowed: true, dryRun: true });
      continue;
    }
    await pace(options.delays);
    await ig.friendship.destroy(user.pk);
    markUnfollowed(user.username);
    results.push({ username: user.username, unfollowed: true });
  }
  return results;
}

async function bulk(ig, { file, action, limit, delays, names }) {
  const targets = names?.length ? names : require('./util').readLines(file);
  const cap = limit || 100;
  const queue = targets.slice(0, cap);
  const results = [];
  say.info(`${action} ${queue.length} account(s)${targets.length > cap ? ` (capped from ${targets.length})` : ''}`);

  for (let i = 0; i < queue.length; i += 1) {
    const name = queue[i];
    try {
      if (action === 'follow') {
        const [result] = await follow(ig, [name], { delays });
        results.push(result);
        say.ok(`${i + 1}/${queue.length} followed @${result.username}`);
      } else {
        const [result] = await unfollow(ig, [name], { delays });
        results.push(result);
        say.ok(`${i + 1}/${queue.length} unfollowed @${result.username}`);
      }
    } catch (err) {
      results.push({ username: name, error: err.message });
      say.warn(`${i + 1}/${queue.length} @${name}: ${err.message}`);
    }
  }
  return results;
}

async function followers(ig, { of, limit = 100, userId } = {}) {
  const targetId = userId || (of ? (await resolveUser(ig, of)).pk : await currentPk(ig));
  const feed = ig.feed.accountFollowers(targetId);
  const users = await collectFeed(feed, limit);
  return users.map((user) => ({
    username: user.username,
    fullName: user.full_name,
    pk: user.pk,
    private: user.is_private,
    verified: user.is_verified,
  }));
}

async function following(ig, { of, limit = 100 } = {}) {
  const targetId = of ? (await resolveUser(ig, of)).pk : await currentPk(ig);
  const feed = ig.feed.accountFollowing(targetId);
  const users = await collectFeed(feed, limit);
  return users.map((user) => ({
    username: user.username,
    fullName: user.full_name,
    pk: user.pk,
    private: user.is_private,
    verified: user.is_verified,
  }));
}

async function currentPk(ig) {
  const user = await ig.account.currentUser();
  return user.pk;
}

// fans = follow me, I don't follow back.
// ghosts = I follow, they don't follow back.
async function audienceDiff(ig, { limit = 300 } = {}) {
  const [myFollowers, myFollowing] = await Promise.all([
    followers(ig, { limit }),
    following(ig, { limit }),
  ]);
  const followerSet = new Set(myFollowers.map((u) => u.username));
  const followingSet = new Set(myFollowing.map((u) => u.username));
  return {
    fans: myFollowers.filter((u) => !followingSet.has(u.username)),
    ghosts: myFollowing.filter((u) => !followerSet.has(u.username)),
    mutual: myFollowers.filter((u) => followingSet.has(u.username)),
    counts: {
      followers: myFollowers.length,
      following: myFollowing.length,
      fans: myFollowers.filter((u) => !followingSet.has(u.username)).length,
      ghosts: myFollowing.filter((u) => !followerSet.has(u.username)).length,
    },
  };
}

async function peopleSearch(ig, query, limit = 20) {
  const result = await ig.user.search(query);
  return (result.users || []).slice(0, limit).map((user) => ({
    username: user.username,
    fullName: user.full_name,
    pk: user.pk,
    private: user.is_private,
    verified: user.is_verified,
    followers: human(user.follower_count),
  }));
}

async function peopleInfo(ig, name) {
  const user = await resolveUser(ig, name);
  const info = await ig.user.info(user.pk);
  const status = await ig.friendship.show(user.pk).catch(() => ({}));
  return {
    pk: info.pk,
    username: info.username,
    fullName: info.full_name,
    bio: info.biography,
    private: info.is_private,
    verified: info.is_verified,
    business: info.is_business,
    category: info.category || null,
    followers: human(info.follower_count),
    following: human(info.following_count),
    posts: human(info.media_count),
    externalUrl: info.external_url || null,
    followedByMe: Boolean(status.following),
    followsMe: Boolean(status.followed_by),
    requestedByMe: Boolean(status.outgoing_request),
  };
}

async function pendingRequests(ig) {
  const { body } = await ig.request.send({
    url: '/api/v1/friendships/pending/',
    method: 'GET',
  });
  const users = body.users || [];
  return users.map((user) => ({
    username: user.username,
    fullName: user.full_name,
    pk: user.pk,
    private: user.is_private,
  }));
}

async function approveRequests(ig, names) {
  const targets = names?.length ? names : (await pendingRequests(ig)).map((u) => u.pk);
  const results = [];
  for (const target of targets) {
    await pace();
    const status = await ig.friendship.approve(target);
    results.push({ target: String(target), approved: Boolean(status.following) });
  }
  return results;
}

async function denyRequests(ig, names) {
  const targets = names?.length ? names : (await pendingRequests(ig)).map((u) => u.pk);
  const results = [];
  for (const target of targets) {
    await pace();
    await ig.friendship.deny(target);
    results.push({ target: String(target), denied: true });
  }
  return results;
}

async function mute(ig, names, { stories = true, posts = true } = {}) {
  const results = [];
  for (const name of names) {
    const user = await resolveUser(ig, name);
    await pace();
    await ig.friendship.mutePostsOrStoryFromFollow({
      targetPostsAuthorId: posts ? user.pk : undefined,
      targetReelAuthorId: stories ? user.pk : undefined,
    });
    results.push({ username: user.username, muted: true, posts, stories });
  }
  return results;
}

async function unmute(ig, names) {
  const results = [];
  for (const name of names) {
    const user = await resolveUser(ig, name);
    await pace();
    await ig.friendship.unmutePostsOrStoryFromFollow({
      targetPostsAuthorId: user.pk,
      targetReelAuthorId: user.pk,
    });
    results.push({ username: user.username, muted: false });
  }
  return results;
}

async function followedLongAgo(olderThanDays) {
  const log = loadFollowLog();
  const cutoff = Date.now() - olderThanDays * 86400000;
  return Object.entries(log)
    .filter(([, at]) => new Date(at).getTime() < cutoff)
    .map(([username, at]) => ({ username, followedAt: at }));
}

async function printUsers(users) {
  table(users, [
    { label: 'USERNAME', value: (u) => `@${u.username}` },
    { label: 'NAME', value: (u) => u.fullName || '' },
    { label: 'PK', value: (u) => u.pk },
    { label: 'PRIVATE', value: (u) => (u.private ? 'yes' : 'no') },
    { label: 'VERIFIED', value: (u) => (u.verified ? 'yes' : 'no') },
  ]);
}

module.exports = {
  loadFollowLog,
  resolveUser,
  follow,
  unfollow,
  bulk,
  followers,
  following,
  audienceDiff,
  peopleSearch,
  peopleInfo,
  pendingRequests,
  approveRequests,
  denyRequests,
  mute,
  unmute,
  followedLongAgo,
  printUsers,
  currentPk,
};
