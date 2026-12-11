'use strict';

const { PATHS, readJson, writeJson } = require('./config');
const { table, out, human, paint, isJson } = require('./util');

// Read-only probes. Nothing here writes to the account.
function probes(ig, me) {
  const userId = me?.pk;
  return [
    { name: 'account', run: () => ig.account.currentUser() },
    { name: 'profile', run: () => ig.user.info(userId) },
    { name: 'relationship', run: () => ig.friendship.show(userId) },
    { name: 'timeline', run: () => ig.feed.timeline().items() },
    { name: 'explore', run: () => ig.feed.discover().items() },
    { name: 'hashtag', run: () => ig.feed.tags('photography', 'recent').items() },
    { name: 'user feed', run: () => ig.feed.user(userId).items() },
    { name: 'followers', run: () => ig.feed.accountFollowers(userId).items() },
    { name: 'following', run: () => ig.feed.accountFollowing(userId).items() },
    { name: 'saved', run: () => ig.feed.saved().items() },
    { name: 'liked', run: () => ig.feed.liked().items() },
    { name: 'search', run: () => ig.user.search('photo') },
    { name: 'inbox', run: () => ig.feed.directInbox().items() },
    { name: 'dm requests', run: () => ig.feed.directPending().items() },
    { name: 'stories tray', run: () => ig.feed.reelsTray().items() },
    { name: 'reels', run: () => ig.feed.reelsMedia({ userIds: [userId] }).items() },
    { name: 'news', run: () => ig.news.inbox() },
    { name: 'music', run: () => ig.feed.musicSearch('music').items() },
    { name: 'location', run: () => ig.locationSearch.index(0, 0, 'london') },
    {
      name: 'insights',
      run: () => ig.insights.account({ timeframe: 'ONE_WEEK' }),
      optional: true,
    },
    {
      name: 'story insights',
      run: () => ig.feed.storiesInsights('ONE_DAY').items(),
      optional: true,
    },
  ];
}

async function probe(ig, { me } = {}) {
  const user = me || (await ig.account.currentUser());
  const results = [];
  for (const item of probes(ig, user)) {
    const started = Date.now();
    try {
      const value = await item.run();
      const ms = Date.now() - started;
      let detail = 'ok';
      if (Array.isArray(value)) detail = `${value.length} item(s)`;
      else if (value?.users) detail = `${value.users.length} user(s)`;
      else if (value?.items) detail = `${value.items.length} item(s)`;
      else if (value?.body) detail = 'ok';
      results.push({ capability: item.name, status: 'ok', ms, detail });
    } catch (err) {
      const message = err?.response?.body?.message || err.message || String(err);
      const status = item.optional ? 'unavailable' : 'blocked';
      results.push({ capability: item.name, status, ms: Date.now() - started, detail: message.slice(0, 70) });
    }
  }
  return { username: user.username, followerCount: user.follower_count, checkedAt: new Date().toISOString(), results };
}

function save(report) {
  writeJson(PATHS.capabilities, report);
  return report;
}

function last() {
  return readJson(PATHS.capabilities, null);
}

function print(report) {
  if (isJson()) {
    out(report);
    return;
  }
  const ok = report.results.filter((row) => row.status === 'ok').length;
  const total = report.results.length;
  table(report.results, [
    { label: 'CAPABILITY', value: (row) => row.capability },
    { label: 'STATUS', value: (row) => (row.status === 'ok' ? '✓ ok' : row.status === 'blocked' ? '✗ blocked' : '· n/a') },
    { label: 'MS', value: (row) => row.ms },
    { label: 'DETAIL', value: (row) => row.detail },
  ]);
  out(report);
  process.stderr.write(`\n${ok}/${total} endpoints answered for @${report.username}\n`);
}

module.exports = {
  probes,
  probe,
  save,
  last,
  print,
};
