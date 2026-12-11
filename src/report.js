'use strict';

const { human, table, out, formatDate, ago, say } = require('./util');
const { collectFeed } = require('./download');
const { pendingRequests } = require('./social');

function engagementRate(likes, comments, followers) {
  if (!followers) return 0;
  return Number((((likes + comments) / followers) * 100).toFixed(2));
}

async function accountSummary(ig) {
  const me = await ig.account.currentUser();
  return {
    username: me.username,
    pk: me.pk,
    followers: me.follower_count,
    following: me.following_count,
    posts: me.media_count,
    private: me.is_private,
    verified: me.is_verified,
    business: me.is_business,
    bio: me.biography,
    profilePic: me.profile_pic_url,
  };
}

async function status(ig) {
  const me = await accountSummary(ig);
  const summary = {
    account: {
      username: me.username,
      followers: human(me.followers),
      following: human(me.following),
      posts: human(me.posts),
      private: me.private,
      business: me.business,
    },
    inbox: { threads: 0, unread: 0, pending: 0 },
    followRequests: 0,
    activeStories: 0,
  };

  try {
    const threads = await ig.feed.directInbox().items();
    summary.inbox.threads = threads.length;
    summary.inbox.unread = threads.filter((thread) => thread.read_state === 1).length;
  } catch (err) {
    summary.inbox.error = err.message;
  }

  try {
    const pending = await ig.feed.directPending().items();
    summary.inbox.pending = pending.length;
  } catch {
    /* endpoint not always present */
  }

  try {
    summary.followRequests = (await pendingRequests(ig)).length;
  } catch {
    /* account not private, no requests */
  }

  try {
    const items = await ig.feed.userStory(me.pk).items().catch(() => []);
    summary.activeStories = items.length;
  } catch {
    /* none */
  }

  return summary;
}

function printStatus(statusData) {
  out(statusData);
}

async function accountInsights(ig, { limit = 12 } = {}) {
  const me = await accountSummary(ig);
  const items = await collectFeed(ig.feed.user(me.pk), limit);
  const posts = items.map((media) => ({
    code: media.code,
    type: media.product_type || (media.media_type === 2 ? 'video' : 'photo'),
    likes: media.like_count || 0,
    comments: media.comment_count || 0,
    saves: media.saved_count ?? null,
    plays: media.play_count ?? media.view_count ?? null,
    reach: media.insights?.data?.find?.((d) => d.name === 'reach')?.values?.[0]?.value ?? null,
    when: formatDate((media.taken_at || 0) * 1000),
  }));

  const totalLikes = posts.reduce((sum, post) => sum + post.likes, 0);
  const totalComments = posts.reduce((sum, post) => sum + post.comments, 0);
  const totalPlays = posts.reduce((sum, post) => sum + (post.plays || 0), 0);
  const avgEngagement = posts.length
    ? Number((posts.reduce((sum, post) => sum + engagementRate(post.likes, post.comments, me.followers), 0) / posts.length).toFixed(2))
    : 0;

  return {
    account: {
      username: me.username,
      followers: me.followers,
      following: me.following,
      posts: me.posts,
    },
    window: { posts: posts.length, since: posts.at(-1)?.when || null },
    totals: {
      likes: totalLikes,
      comments: totalComments,
      plays: totalPlays,
      avgLikes: posts.length ? Math.round(totalLikes / posts.length) : 0,
      avgComments: posts.length ? Number((totalComments / posts.length).toFixed(1)) : 0,
      engagementRate: `${avgEngagement}%`,
    },
    bestPost: posts.slice().sort((a, b) => b.likes - a.likes)[0] || null,
    posts,
  };
}

async function topPosts(ig, { limit = 12, by = 'likes' } = {}) {
  const insights = await accountInsights(ig, { limit });
  return insights.posts
    .slice()
    .sort((a, b) => (b[by] || 0) - (a[by] || 0))
    .slice(0, 5);
}

function printInsights(data) {
  if (typeof data === 'string') {
    out(data);
    return;
  }
  say.head(`@${data.account.username} · ${human(data.account.followers)} followers`);
  say.dim(
    `window ${data.window.posts} posts · avg ${data.totals.avgLikes} likes / ${data.totals.avgComments} comments · engagement ${data.totals.engagementRate}`,
  );
  table(data.posts, [
    { label: 'CODE', value: (p) => p.code },
    { label: 'TYPE', value: (p) => p.type },
    { label: 'LIKES', value: (p) => p.likes },
    { label: 'COMMENTS', value: (p) => p.comments },
    { label: 'PLAYS', value: (p) => p.plays ?? '—' },
    { label: 'WHEN', value: (p) => p.when },
  ]);
}

module.exports = {
  accountSummary,
  status,
  printStatus,
  accountInsights,
  topPosts,
  printInsights,
  engagementRate,
};
