'use strict';

// The friendly face: one screen, numbered options, no flags to memorise.
// Every entry shells out to the real command with inherited stdio, so prompts,
// colours, tables and daemons behave exactly as they do from the shell.

const readline = require('readline');
const { stdin, stdout } = require('process');
const { spawn } = require('child_process');
const path = require('path');

const { say, paint, table } = require('./util');
const { loadConfig, loadSession } = require('./config');

const BIN = path.join(__dirname, '..', 'bin', 'insta.js');

// The reader is created on first use, not at import time: requiring this module
// (tests, tooling) must not attach a live handle to stdin.
let rl = null;
const pending = [];
const waiters = [];

function input() {
  if (rl) return rl;
  rl = readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY) });
  // Line queue: piped input arrives in one chunk, humans arrive one line at a time.
  // Both end up here, in order, so a prompt never loses a keystroke to a spawned child.
  rl.on('line', (line) => {
    if (waiters.length) waiters.shift()(line);
    else pending.push(line);
  });
  // Tab completes /commands, so nobody has to memorise a name.
  rl.completer = (line) => {
    if (!line.startsWith('/')) return [[], line];
    const partial = line.slice(1);
    const names = catalog()
      .map((row) => `/${row.name}`)
      .filter((name) => name.startsWith(`/${partial}`));
    return [names.length ? names : ['/help'], line];
  };
  return rl;
}

function readLine() {
  input();
  if (pending.length) return Promise.resolve(pending.shift());
  return new Promise((resolve) => waiters.push(resolve));
}

// Commands that read stdin get it; everything else gets /dev/null so the menu keeps
// its own input stream intact.
// `recover` prompts for the emailed code and the new password itself, so it keeps the
// terminal; everything else runs with /dev/null so the menu's reader stays intact.
const INTERACTIVE = new Set(['login', 'verify', 'unlock', 'recover']);

// --- command palette ---------------------------------------------------------

// Built from the real commander tree the first time someone types "/", so the
// palette can never drift from the commands that actually exist. It is lazy on
// purpose: opening the menu must not load the Instagram client.
let paletteCache = null;

function catalog() {
  if (paletteCache) return paletteCache;
  const { buildProgram } = require('./cli');
  const program = buildProgram();
  const rows = [];
  for (const command of program.commands) {
    const subs = command.commands || [];
    if (subs.length) {
      for (const sub of subs) {
        rows.push({
          name: `${command.name()} ${sub.name()}`,
          group: command.name(),
          description: sub.description() || '',
          args: [command.name(), sub.name()],
        });
      }
    } else {
      rows.push({
        name: command.name(),
        group: command.name(),
        description: command.description() || '',
        args: [command.name()],
      });
    }
  }
  paletteCache = rows;
  return rows;
}

function tokens(line) {
  return line.match(/"[^"]*"|'[^']*'|\S+/g)?.map((part) => part.replace(/^['"]|['"]$/g, '')) ?? [];
}

function editDistance(a, b) {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j += 1) rows[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return rows[a.length][b.length];
}

function resolveCommand(name) {
  const rows = catalog();
  const exact = rows.find((row) => row.name === name);
  if (exact) return exact;
  const single = rows.filter((row) => row.name.split(' ')[0] === name);
  if (single.length === 1) return single[0];
  const prefixed = rows.filter((row) => row.name.startsWith(name));
  if (prefixed.length === 1) return prefixed[0];
  return null;
}

function printCatalog() {
  const rows = catalog();
  rule('commands', 'type /name, or a number, or a bare command line');
  table(rows, [
    { label: 'COMMAND', value: (row) => `/${row.name}` },
    { label: 'WHAT IT DOES', value: (row) => row.description.slice(0, 58) },
  ]);
  stdout.write(`${paint('dim', '  /help  shows this · /login  signs in · /post  publishes · /exit  leaves')}\n`);
  stdout.write(`${paint('dim', '  or type the same command without the slash:  post ./clip.mp4 -c "ship it"')}\n`);
}

// Runs one slash line. Returns 'exit' only when the user asked to leave.
async function slash(line) {
  const parts = tokens(line.replace(/^\//, ''));
  const name = String(parts[0] || '').toLowerCase();
  const rest = parts.slice(1);

  if (!name || name === 'help' || name === 'commands' || name === '?') {
    printCatalog();
    return 'ran';
  }
  if (name === 'exit' || name === 'quit' || name === 'q') return 'exit';
  if (name === 'menu') return 'menu';

  const row = resolveCommand(name);
  if (!row) {
    // Short names need a near miss; long ones can be a couple of edits off.
    const limit = name.length > 4 ? 2 : 1;
    const near = catalog()
      .map((entry) => ({ entry, distance: editDistance(name, entry.name.split(' ')[0]) }))
      .filter(({ distance }) => distance <= limit)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 3)
      .map(({ entry }) => `/${entry.name}`);
    say.warn(`no command "/${name}"${near.length ? ` — did you mean ${near.join(', ')}?` : ' — type / for the list'}`);
    return 'ran';
  }
  await run([...row.args, ...rest]);
  return 'ran';
}

// --- end command palette -----------------------------------------------------

function rule(title, subtitle = '') {
  const width = 56;
  stdout.write(`\n${paint('cyan', '─'.repeat(width))}\n`);
  if (title) {
    stdout.write(`${paint('bold', ` ${title}`)}\n`);
    if (subtitle) stdout.write(`${paint('dim', ` ${subtitle}`)}\n`);
    stdout.write(`${paint('cyan', '─'.repeat(width))}\n`);
  }
}

// Numbered menu. Returns the chosen entry, or null when the user backs out.
async function choose(title, items, { back = 'back', hint = '', subtitle = '' } = {}) {
  rule(title, subtitle);
  items.forEach((item, index) => {
    const label = typeof item === 'string' ? item : item.label;
    const note = typeof item === 'string' ? '' : item.note;
    stdout.write(` ${paint('cyan', String(index + 1).padStart(2, ' '))}  ${paint('bold', label)}\n`);
    if (note) stdout.write(`     ${paint('dim', note)}\n`);
  });
  if (hint) stdout.write(` ${paint('dim', hint)}\n`);
  stdout.write(` ${paint('cyan', ' 0')}  ${back}\n`);
  while (true) {
    stdout.write(`\n${paint('cyan', 'insta')} ${paint('dim', '›')} `);
    const answer = (await readLine()).trim();
    if (answer.startsWith('/')) {
      // The palette works from every screen, not just the front door.
      const result = await slash(answer);
      if (result === 'exit') return null;
      continue;
    }
    if (answer === '0' || /^q(uit)?$/i.test(answer)) return null;
    const index = Number(answer);
    if (Number.isInteger(index) && index >= 1 && index <= items.length) return items[index - 1];
    // A bare command line works too: "status", "post ./clip.mp4 -c hi".
    const bare = tokens(answer);
    const bareName = String(bare[0] || '').toLowerCase();
    const bareCommand = bareName ? resolveCommand(bareName) : null;
    if (bareCommand) {
      await run([...bareCommand.args, ...bare.slice(1)]);
      continue;
    }
    say.warn(`pick 1-${items.length}, 0 to go back, or / for every command`);
  }
}

async function ask(question, { required = false, fallback = '' } = {}) {
  while (true) {
    stdout.write(`${question}${fallback ? paint('dim', ` [${fallback}]`) : ''}: `);
    const answer = (await readLine()).trim();
    if (/^q(uit)?$/i.test(answer)) return null;
    if (answer) return answer;
    if (fallback) return fallback;
    if (!required) return '';
    say.warn('needed');
  }
}

async function askPassword(question) {
  const original = rl._writeToOutput?.bind(rl);
  if (stdin.isTTY) {
    rl._writeToOutput = (chunk) => {
      if (chunk.includes(question)) original(chunk);
      else original('*');
    };
  }
  try {
    stdout.write(`${question}: `);
    const answer = await readLine();
    stdout.write('\n');
    return answer;
  } finally {
    rl._writeToOutput = original;
  }
}

async function confirm(question, fallback = false) {
  stdout.write(`${question} ${paint('dim', fallback ? '[Y/n]' : '[y/N]')}: `);
  const answer = (await readLine()).trim().toLowerCase();
  if (!answer) return fallback;
  return answer === 'y' || answer === 'yes';
}

function displayCommand(args) {
  return args.map((arg, index) => (index > 0 && args[index - 1] === '-p' ? '••••••••' : arg)).join(' ');
}

// Runs a real command in this terminal. Returns the exit code, never throws.
async function run(args) {
  stdout.write(`\n${paint('dim', `insta ${displayCommand(args)}`)}\n`);
  const interactive = INTERACTIVE.has(args[0]);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      stdio: [interactive ? 'inherit' : 'ignore', 'inherit', 'inherit'],
    });
    child.on('exit', (value) => resolve(value ?? 0));
    child.on('error', (err) => {
      say.err(err.message);
      resolve(1);
    });
  });
  stdout.write(code === 0 ? `${paint('green', ' ✓ done')}\n` : `${paint('yellow', ` ! stopped (exit ${code})`)}\n`);
  return code;
}

// --- screens -----------------------------------------------------------------

async function accountScreen() {
  while (true) {
    const choice = await choose('Account', [
      { label: 'status', note: 'followers, unread DMs, requests, stories' },
      { label: 'log in', note: 'browser, handle or email + password · app flow when refused' },
      { label: 'forgot password', note: 'code by email or SMS, then a new password' },
      { label: 'authenticator 2FA', note: 'current code, or save the secret' },
      { label: 'who am i', note: 'session file' },
      { label: 'endpoint map', note: 'what this account can reach' },
      { label: 'doctor', note: 'session, cooldown, proxy, device' },
      { label: 'unlock', note: 'clear a checkpoint' },
      { label: 'log out' },
    ]);
    if (!choice) return;

    if (choice.label === 'status') await run(['status']);
    else if (choice.label === 'who am i') await run(['whoami']);
    else if (choice.label === 'endpoint map') await run(['map', '--refresh']);
    else if (choice.label === 'doctor') await run(['doctor', '--probe']);
    else if (choice.label === 'forgot password') await recoverScreen();
    else if (choice.label === 'authenticator 2FA') await totpScreen();
    else if (choice.label === 'unlock') await run(['unlock']);
    else if (choice.label === 'log out') {
      if (await confirm('log out and delete the session?')) await run(['logout']);
    } else if (choice.label === 'log in') {
      const identifier = await ask('username or email', { required: true });
      const password = await askPassword('password (blank = let the browser ask)');
      const args = ['login'];
      if (identifier) args.push('-u', identifier);
      if (password) args.push('-p', password);
      await run(args);
    }
  }
}

// --- recovery and codes ------------------------------------------------------

async function recoverScreen() {
  while (true) {
    const choice = await choose('Recover', [
      { label: 'forgot password', note: 'send a code to the email or SMS, then set a new password' },
      { label: 'find an account', note: 'email or phone → username and which reset channels are open' },
      { label: 'paste the reset link', note: 'from the email — skips the code step' },
      { label: 'i have the code', note: 'set a new password straight away' },
      { label: 'authenticator 2FA', note: 'current code, or save the secret' },
    ], { subtitle: 'all of it runs in this terminal — no browser, no app' });
    if (!choice) return;

    const label = choice.label;
    if (label === 'forgot password') {
      const identifier = await ask('username, email or phone', { required: true });
      if (identifier) await run(['recover', identifier]);
      continue;
    }
    if (label === 'find an account') {
      const identifier = await ask('email or phone', { required: true });
      if (identifier) await run(['recover', identifier, '--lookup']);
      continue;
    }
    if (label === 'paste the reset link') {
      const link = await ask('link from the email', { required: true });
      if (!link) continue;
      if (await confirm('open it with the web endpoint instead of the app?', false)) {
        await run(['recover', '--link', link, '--web']);
      } else {
        await run(['recover', '--link', link]);
      }
      continue;
    }
    if (label === 'i have the code') {
      const identifier = await ask('username, email or phone', { required: true });
      if (!identifier) continue;
      const code = await ask('code from the email or SMS', { required: true });
      if (!code) continue;
      const password = await askPassword('new password');
      const args = ['recover', identifier, '--code', code];
      if (password) args.push('-p', password);
      await run(args);
      continue;
    }
    if (label === 'authenticator 2FA') await totpScreen();
  }
}

async function totpScreen() {
  while (true) {
    const secret = loadConfig().totpSecret || process.env.INSTA_TOTP_SECRET || '';
    const choice = await choose('Authenticator 2FA', [
      { label: 'current code', note: secret ? 'prints the code and how long it lasts' : 'needs a secret saved first' },
      { label: 'save a secret', note: 'base32 from the 2FA setup screen — stored 0600' },
      { label: 'is one stored?', note: 'checks config and $INSTA_TOTP_SECRET' },
    ], { subtitle: secret ? 'secret saved — 2FA answers itself' : 'no secret saved yet' });
    if (!choice) return;

    if (choice.label === 'current code') {
      if (!secret) {
        say.warn('no secret yet — pick "save a secret" first');
        continue;
      }
      await run(['totp']);
      continue;
    }
    if (choice.label === 'save a secret') {
      const value = await askPassword('base32 secret');
      if (!value) continue;
      if (await confirm('save it so 2FA is answered automatically?', true)) {
        await run(['totp', '--secret', value]);
      } else {
        await run(['totp', '--secret', value, '--show']);
      }
      continue;
    }
    if (choice.label === 'is one stored?') await run(['totp', '--show']);
  }
}

async function postScreen() {
  while (true) {
    const choice = await choose('Post', [
      { label: 'reel', note: 'vertical video, optional music' },
      { label: 'video', note: 'feed video' },
      { label: 'photo', note: 'single image' },
      { label: 'album', note: '2-10 items' },
      { label: 'story', note: 'photo or video, 24h' },
      { label: 'delete a post' },
      { label: 'edit a caption' },
      { label: 'repost something' },
    ]);
    if (!choice) return;

    const label = choice.label;
    if (label === 'delete a post') {
      const media = await ask('post url, shortcode or id', { required: true });
      if (await confirm('delete it?')) await run(['post', 'delete', media]);
      continue;
    }
    if (label === 'edit a caption') {
      const media = await ask('post url, shortcode or id', { required: true });
      const caption = await ask('new caption', { required: true });
      await run(['post', 'edit', media, '-c', caption]);
      continue;
    }
    if (label === 'repost something') {
      const media = await ask('post url, shortcode or id', { required: true });
      const caption = await ask('caption (blank keeps the original)');
      const args = ['post', 'repost', media];
      if (caption) args.push('-c', caption);
      if (await confirm('publish it as a reel?', false)) args.push('--as-reel');
      await run(args);
      continue;
    }

    const file = await ask('file path', { required: true });
    if (!file) continue;
    const caption = await ask('caption');
    const args = ['post', label, file];
    if (caption) args.push('-c', caption);
    if (label === 'reel') {
      const music = await ask('music to attach (blank = none)');
      if (music) args.push('--audio', music);
    }
    if (label === 'album') {
      const more = await ask('more files, separated by spaces');
      if (more) args.push(...more.split(/\s+/).filter(Boolean));
    }
    if (label === 'story' && (await confirm('close friends only?', false))) {
      args.push('--close-friends');
    }
    const at = await ask('publish at (blank = now, YYYY-MM-DD HH:mm)');
    if (at) {
      args[0] = 'schedule';
      args.push('--at', at);
      const repeat = await ask('repeat (blank = once, e.g. 1d)');
      if (repeat) args.push('--repeat', repeat);
    }
    await run(args);
  }
}

async function feedScreen() {
  while (true) {
    const choice = await choose('Feed and reels', [
      { label: 'timeline', note: 'your feed' },
      { label: 'explore' },
      { label: 'hashtag' },
      { label: 'watch reels', note: 'dwell, optional likes' },
      { label: 'view stories', note: 'your tray' },
      { label: 'someone\'s posts' },
      { label: 'post info' },
    ]);
    if (!choice) return;

    if (choice.label === 'timeline') await run(['feed']);
    else if (choice.label === 'explore') await run(['explore']);
    else if (choice.label === 'hashtag') {
      const tag = await ask('hashtag', { required: true });
      await run(['tag', tag.replace(/^#/, '')]);
    } else if (choice.label === 'watch reels') {
      const count = await ask('how many', { fallback: '10' });
      const likeChance = await ask('like probability 0-1', { fallback: '0.1' });
      await run(['reels', 'watch', '--count', count, '--like-chance', likeChance]);
    } else if (choice.label === 'view stories') {
      await run(['stories', 'view', '--all']);
    } else if (choice.label === "someone's posts") {
      const user = await ask('username', { required: true });
      await run(['posts', user]);
    } else if (choice.label === 'post info') {
      const media = await ask('post url, shortcode or id', { required: true });
      await run(['info', media]);
    }
  }
}

async function engageScreen() {
  while (true) {
    const choice = await choose('Engage', [
      { label: 'like a post' },
      { label: 'unlike a post' },
      { label: 'save a post' },
      { label: 'write a comment' },
      { label: 'read comments' },
      { label: 'who liked a post' },
      { label: 'saved posts' },
    ]);
    if (!choice) return;

    if (choice.label === 'saved posts') {
      await run(['saved']);
      continue;
    }
    const media = await ask('post url, shortcode or id', { required: true });
    if (choice.label === 'like a post') await run(['like', media]);
    else if (choice.label === 'unlike a post') await run(['unlike', media]);
    else if (choice.label === 'save a post') await run(['save', media]);
    else if (choice.label === 'write a comment') {
      const text = await ask('comment', { required: true });
      await run(['comment', 'write', media, '-t', text]);
    } else if (choice.label === 'read comments') await run(['comment', 'list', media]);
    else if (choice.label === 'who liked a post') await run(['likers', media]);
  }
}

async function dmScreen() {
  while (true) {
    const choice = await choose('Direct messages', [
      { label: 'inbox' },
      { label: 'open a thread' },
      { label: 'send a message' },
      { label: 'send a file' },
      { label: 'search messages' },
      { label: 'pending requests' },
    ]);
    if (!choice) return;

    if (choice.label === 'inbox') {
      await run(['dm', 'inbox']);
      continue;
    }
    if (choice.label === 'search messages') {
      const query = await ask('search for', { required: true });
      await run(['dm', 'search', query]);
      continue;
    }
    if (choice.label === 'pending requests') {
      await run(['dm', 'pending']);
      continue;
    }

    const who = await ask('username, id or thread id', { required: true });
    if (choice.label === 'open a thread') await run(['dm', 'thread', who]);
    else if (choice.label === 'send a message') {
      const text = await ask('message', { required: true });
      await run(['dm', 'send', who, '-t', text]);
    } else if (choice.label === 'send a file') {
      const file = await ask('file path', { required: true });
      await run(['dm', 'send', who, '-f', file]);
    }
  }
}

async function socialScreen() {
  while (true) {
    const choice = await choose('Follow and unfollow', [
      { label: 'follow someone' },
      { label: 'unfollow someone' },
      { label: 'bulk follow from a file' },
      { label: 'bulk unfollow from a file' },
      { label: 'my followers' },
      { label: 'who i follow' },
      { label: 'fans', note: 'follow you, you do not follow back' },
      { label: 'ghosts', note: 'you follow, they do not follow back' },
      { label: 'search people' },
      { label: 'follow requests', note: 'private account' },
    ]);
    if (!choice) return;

    const label = choice.label;
    if (label === 'bulk follow from a file' || label === 'bulk unfollow from a file') {
      const file = await ask('path to a file, one username per line', { required: true });
      const limit = await ask('how many', { fallback: '30' });
      const verb = label.startsWith('bulk follow') ? 'follow' : 'unfollow';
      await run(['bulk', verb, file, '--limit', limit]);
      continue;
    }
    if (label === 'my followers') { await run(['followers']); continue; }
    if (label === 'who i follow') { await run(['following']); continue; }
    if (label === 'fans') { await run(['fans']); continue; }
    if (label === 'ghosts') { await run(['ghosts']); continue; }
    if (label === 'follow requests') { await run(['requests']); continue; }
    if (label === 'search people') {
      const query = await ask('search for', { required: true });
      await run(['people', 'search', query]);
      continue;
    }
    if (label === 'follow someone') {
      const user = await ask('username', { required: true });
      await run(['follow', user]);
      continue;
    }
    if (label === 'unfollow someone') {
      const user = await ask('username', { required: true });
      await run(['unfollow', user]);
      continue;
    }
  }
}

async function downloadScreen() {
  const choice = await choose('Download', [
    { label: 'one or more posts' },
    { label: 'everything from an account' },
    { label: 'my saved posts' },
  ]);
  if (!choice) return;

  if (choice.label === 'one or more posts') {
    const media = await ask('post url, shortcode or id', { required: true });
    const more = await ask('more, separated by spaces');
    const args = ['download', media];
    if (more) args.push(...more.split(/\s+/).filter(Boolean));
    await run(args);
  } else if (choice.label === "everything from an account") {
    const user = await ask('username', { required: true });
    const limit = await ask('how many posts', { fallback: '30' });
    await run(['download', 'user', user, '--limit', limit]);
  } else {
    await run(['download', 'saved']);
  }
}

async function scheduleScreen() {
  while (true) {
    const choice = await choose('Schedule', [
      { label: 'queue a reel' },
      { label: 'queue a video' },
      { label: 'queue a photo' },
      { label: 'queue an album' },
      { label: 'queue a story' },
      { label: 'list the queue' },
      { label: 'remove a job' },
      { label: 'start the scheduler', note: 'leave it running' },
    ]);
    if (!choice) return;

    const label = choice.label;
    if (label === 'list the queue') { await run(['schedule', 'list', '--all']); continue; }
    if (label === 'remove a job') {
      const id = await ask('job id', { required: true });
      await run(['schedule', 'remove', id]);
      continue;
    }
    if (label === 'start the scheduler') { await run(['schedule', 'run', '--poll', '30']); continue; }

    const kind = label.split(' ').pop();
    const file = await ask('file path', { required: true });
    if (!file) continue;
    const caption = await ask('caption');
    const args = ['schedule', kind, file];
    if (kind === 'album') {
      const more = await ask('more files, separated by spaces', { required: true });
      if (more) args.push(...more.split(/\s+/).filter(Boolean));
    }
    if (caption) args.push('-c', caption);
    const at = await ask('when (YYYY-MM-DD HH:mm)', { required: true });
    if (!at) continue;
    args.push('--at', at);
    const repeat = await ask('repeat every (blank = once, e.g. 1d)');
    if (repeat) args.push('--repeat', repeat);
    await run(args);
  }
}

async function autoScreen() {
  while (true) {
    const choice = await choose('Automation', [
      { label: 'reply to keyword DMs' },
      { label: 'welcome new followers' },
      { label: 'engage a hashtag' },
      { label: 'unfollow old follows' },
      { label: 'run everything', note: 'continuous autopilot' },
      { label: 'show automation state' },
    ]);
    if (!choice) return;

    const label = choice.label;
    if (label === 'show automation state') { await run(['auto', 'state']); continue; }
    if (label === 'run everything') { await run(['auto', 'run', '--interval', '60']); continue; }
    if (label === 'unfollow old follows') {
      const days = await ask('older than how many days', { fallback: '3' });
      await run(['auto', 'unfollow', '--days', days]);
      continue;
    }
    if (label === 'reply to keyword DMs') {
      const keywords = await ask('keywords, comma separated', { fallback: '' });
      const reply = await ask('reply text', { required: true });
      const args = ['auto', 'reply', '-r', reply];
      if (keywords) args.push('-k', keywords);
      await run(args);
      continue;
    }
    if (label === 'welcome new followers') {
      const text = await ask('message', { required: true });
      await run(['auto', 'welcome', '-t', text]);
      continue;
    }
    if (label === 'engage a hashtag') {
      const tag = await ask('hashtag', { required: true });
      const comment = await ask('comment (blank = likes only)');
      const args = ['auto', 'engage', tag.replace(/^#/, '')];
      if (comment) args.push('-c', comment);
      await run(args);
    }
  }
}

async function settingsScreen() {
  while (true) {
    const choice = await choose('Settings', [
      { label: 'show config' },
      { label: 'slower pacing', note: 'safer for new accounts' },
      { label: 'normal pacing' },
      { label: 'set a value', note: 'delays.min=4000' },
      { label: 'safety ledger', note: 'cooldowns, proxy, budget' },
      { label: 'reverse-engineered map', note: 'endpoints, classes, pacing gaps' },
      { label: 'android client identity', note: 'the phone this CLI presents to instagram' },
      { label: 'probe the private mobile API', note: 'which routes this client can reach' },
      { label: 'check for an update', note: 'compares with the published source' },
      { label: 'update insta', note: 'pull and install the newest build, no git' },
      { label: 'reset config' },
    ]);
    if (!choice) return;

    const label = choice.label;
    if (label === 'show config') await run(['config', 'show']);
    else if (label === 'slower pacing') {
      await run(['config', 'set', 'delays.min=4000']);
      await run(['config', 'set', 'delays.max=12000']);
    } else if (label === 'normal pacing') {
      await run(['config', 'set', 'delays.min=1500']);
      await run(['config', 'set', 'delays.max=4500']);
    } else if (label === 'set a value') {
      const pair = await ask('key=value', { required: true });
      if (pair) await run(['config', 'set', pair]);
    } else if (label === 'safety ledger') await run(['safety']);
    else if (label === 'reverse-engineered map') await run(['trace', '--recent', '5']);
    else if (label === 'android client identity') await run(['android', 'device']);
    else if (label === 'probe the private mobile API') {
      const group = await ask('group (identity, feed, social, config — blank for all)', { optional: true });
      await run(['android', 'probe', ...(group ? [group] : [])]);
    }
    else if (label === 'check for an update') await run(['update', '--check']);
    else if (label === 'update insta') {
      if (await confirm('pull and install the newest build now?')) await run(['update', '--force']);
    }
    else if (label === 'reset config') {
      if (await confirm('reset config to defaults?')) await run(['config', 'reset']);
    }
  }
}

// --- main --------------------------------------------------------------------

function overview() {
  const session = loadSession();
  const config = loadConfig();
  let pending = 0;
  try {
    pending = require('./schedule').listJobs().length;
  } catch {
    /* queue is optional */
  }
  const account = session?.username ? `@${session.username}` : 'not logged in';
  const recovery = session?.auth ? ' · auto-recovery on' : '';
  const twoFactor = (config.totpSecret || process.env.INSTA_TOTP_SECRET) ? ' · 2FA auto' : '';
  return `${account}${recovery}${twoFactor} · ${pending} scheduled · ${config.delays.min}-${config.delays.max}ms pacing`;
}

async function menu() {
  const groups = [
    { label: 'Account', note: 'status, login, doctor', screen: accountScreen },
    { label: 'Recover', note: 'forgot password · reset link · 2FA codes', screen: recoverScreen },
    { label: 'Post', note: 'publish now or later · reels, photos, stories', screen: postScreen },
    { label: 'Feed and reels', note: 'browse, watch, view stories', screen: feedScreen },
    { label: 'Engage', note: 'like, save, comment', screen: engageScreen },
    { label: 'Direct messages', note: 'inbox, send, search', screen: dmScreen },
    { label: 'Follow and unfollow', note: 'single, bulk, fans, ghosts', screen: socialScreen },
    { label: 'Download', note: 'posts, accounts, saved', screen: downloadScreen },
    { label: 'Schedule', note: 'queue and run scheduled posts', screen: scheduleScreen },
    { label: 'Automation', note: 'replies, welcome, autopilot', screen: autoScreen },
    { label: 'Settings', note: 'config, pacing, safety, updates, request map', screen: settingsScreen },
  ];

  while (true) {
    const choice = await choose('insta', groups.map(({ label, note }) => ({ label, note })), {
      back: 'quit',
      subtitle: overview(),
      hint: 'number to open · / for every command · type a command directly · q quits',
    });
    if (!choice) break;
    const group = groups.find((entry) => entry.label === choice.label);
    if (group) await group.screen();
  }

  stdout.write(`\n${paint('dim', '  closed. run `insta` to return.')}\n\n`);
  rl?.close();
}

module.exports = { menu, choose, ask, confirm, run, displayCommand, catalog, tokens, slash };
