'use strict';

const fs = require('fs');
const path = require('path');
const { Command } = require('commander');

const { loadConfig, saveConfig, setConfigPath, loadSession, PATHS, DEFAULTS } = require('./config');
const { say, out, parseList, table, formatDate, human, paint, ensureFile, readLines, isDryRun, isJson } = require('./util');
const client = require('./client');
const publisher = require('./publish');
const actions = require('./actions');
const social = require('./social');
const dm = require('./dm');
const feed = require('./feed');
const download = require('./download');
const schedule = require('./schedule');
const report = require('./report');
const auto = require('./auto');

const VERSION = require('../package.json').version;

function withClient(fn) {
  return client.withClient(fn);
}

function printPublish(result) {
  if (result.dryRun) {
    say.warn(`dry run — would publish ${result.type || 'media'}`);
    out(result);
    return;
  }
  const url = result.code ? `https://www.instagram.com/p/${result.code}/` : null;
  say.ok(`${result.type} published${url ? ` → ${url}` : ''}`);
  if (result.audio) say.dim(`music: ${result.audio}`);
  out(result);
}

async function resolveTagIds(ig, names) {
  const ids = [];
  for (const name of names) {
    ids.push(String((await social.resolveUser(ig, name)).pk));
  }
  return ids;
}

async function resolvePlace(ig, name, config) {
  if (!name) return null;
  const place = await publisher.findLocation(ig, name, config.location || { lat: 0, lng: 0 });
  if (!place) say.warn(`no location match for "${name}" — posting without location`);
  return place;
}

function printUsers(users) {
  if (!users.length) {
    say.dim('nobody');
    return;
  }
  social.printUsers(users);
}

function buildProgram() {
  const program = new Command();
  program
    .name('insta')
    .description('Instagram from the terminal — posts, reels, stories, DMs, automation, downloads, scheduling')
    .version(VERSION)
    .option('--json', 'machine readable output')
    .option('-n, --dry-run', 'show what would happen, change nothing')
    .showHelpAfterError();

  // ---------------------------------------------------------------- auth
  // Global flags are accepted after the subcommand too: `insta like x --dry-run`.
  const addGlobals = (command) => {
    command.option('--json', 'machine readable output');
    command.option('-n, --dry-run', 'change nothing');
    for (const child of command.commands) addGlobals(child);
  };

  program
    .command('login')
    .description('log in and save the session (browser, cookies or password)')
    .option('-u, --username <username|email>', 'handle or email, works for every login route')
    .option('-p, --password <password>', 'password (else prompt or $INSTA_PASSWORD)')
    .option('--browser', 'open a private browser, fill -u/-p, you solve 2FA/checkpoint')
    .option('--attach', 'use a chrome already started with --remote-debugging-port')
    .option('--api', 'skip the browser and use the API/web login endpoint')
    .option('--caa', 'force the android app login flow (handles 2FA, no browser)')
    .option('--sms', 'with --caa, ask instagram to send the 2FA code by SMS')
    .option('--port <port>', 'debug port for --attach', '9222')
    .option('--keep-open', 'leave the browser window open after capture')
    .option('--sessionid <id>', 'log in with a sessionid cookie')
    .option('--code <code>', 'verification code for the email/SMS checkpoint (else $INSTA_CODE or prompt)')
    .option('--cookies <header>', 'paste a cookie header from devtools')
    .option('--remember', 'store the credentials (0600); supplied passwords are saved by default')
    .option('--routes', 'show what each login route answers, then stop')
    .option('--no-map', 'skip the capability map after login')
    .action(async (options) => {
      const browser = require('./browser');
      const capability = require('./capability');

      if (options.routes) {
        // Every route answers; print the answers instead of collapsing them into one
        // error. This is the diagnostic that replaced "everything is refused".
        let pass = options.password || process.env.INSTA_PASSWORD;
        if (!pass && process.stdin.isTTY && !isJson()) {
          pass = await client.askSecret(`password for ${options.username || 'the account'}: `);
        }
        if (!options.username) throw new Error('--routes needs -u <username|email>');
        const probe = await client.probeRoutes({ identifier: options.username, password: pass });
        const rows = probe.results.map((entry) => ({
          route: entry.route,
          http: String(entry.status),
          verdict: entry.verdict,
          what: entry.detail.slice(0, 72),
        }));
        if (!isJson()) {
          table(rows, [
            { label: 'ROUTE', value: (row) => row.route },
            { label: 'HTTP', value: (row) => row.http },
            { label: 'VERDICT', value: (row) => row.verdict },
            { label: 'WHAT IT SAID', value: (row) => row.what },
          ]);
          const ok = probe.results.find((entry) => entry.verdict === 'ok');
          if (ok) say.ok(`route "${ok.route}" authenticated — rerun without --routes to keep the session`);
          else say.warn('no route authenticated with these credentials');
        }
        out({ results: probe.results });
        if (probe.session?.cookies) {
          // A working probe handed back cookies; keep them rather than asking again.
          const result = await client.loginWithCookies({ cookies: probe.session.cookies, username: options.username });
          if (!isJson()) say.ok(`logged in as @${result.user.username}`);
          out({ ok: true, username: result.user.username, method: 'web' });
        }
        return;
      }

      let user;
      let ig;
      let captured = null;
      let authMethod = 'password';
      let methodOverride = null;
      // Browser by default when Chrome exists. --api forces the web/API login route.
      const wantsBrowser =
        options.browser ||
        (!options.api && !options.caa && !options.cookies && !options.sessionid && Boolean(browser.findChrome()));

      if (wantsBrowser || options.attach) {
        // Browser route: fill what we were given, ask for the rest, let instagram
        // do 2FA/checkpoint in the same window. The session is captured afterwards.
        let password = options.password || process.env.INSTA_PASSWORD;
        if (!password) {
          const field =
            options.username && String(options.username).includes('@') ? 'email' : 'username';
          password = await client.askSecret(`password for ${options.username || field}: `);
        }
        const askCode = () => client.ask('2FA code from the app: ');
        try {
          captured = options.attach
            ? await browser.loginWithAttachedBrowser({
                port: Number(options.port),
                identifier: options.username,
                password,
                askCode,
              })
            : await browser.loginWithBrowser({
                keepOpen: options.keepOpen,
                identifier: options.username,
                password,
                askCode,
              });
        } catch (err) {
          if (!/no chrome|never opened the debug port/i.test(err.message)) throw err;
          say.warn(`${err.message}`);
          say.dim('falling back to the web login endpoint — same cookies, no browser');
          const result = await client.loginWithWeb({ identifier: options.username, password });
          user = result.user;
          ig = result.ig;
        }

        if (captured) {
          say.ok(`captured ${browser.describeCookies(captured.cookies)}`);
          if (captured.keepOpen) say.dim('browser left open — close it when you are done');
          const result = await client.loginWithCookies({ cookies: captured.cookies, username: options.username });
          user = result.user;
          ig = result.ig;
        }
      } else if (options.sessionid) {
        const resolved = await browser.resolveSessionid(options.sessionid);
        const cookies = browser.sessionidCookies(options.sessionid, {
          csrftoken: resolved.csrf,
          ds_user_id: resolved.userId,
        });
        const result = await client.loginWithCookies({ cookies, username: resolved.username || options.username });
        user = result.user;
        ig = result.ig;
      } else if (options.cookies) {
        const cookies = browser.parseCookieHeader(options.cookies);
        const result = await client.loginWithCookies({ cookies, username: options.username });
        user = result.user;
        ig = result.ig;
      } else if (options.caa) {
        let pass = options.password || process.env.INSTA_PASSWORD;
        if (!pass) pass = await client.askSecret(`password for ${options.username}: `);
        const result = await client.loginWithCaa({
          username: options.username,
          password: pass,
          otpMethod: options.sms ? 'sms' : 'totp',
          ask: (message) => client.ask(`${message}\ncode: `),
        });
        user = result.user;
        ig = result.ig;
        methodOverride = 'caa';
      } else {
        try {
          const result = await client.login({ username: options.username, password: options.password, code: options.code });
          user = result.user;
          ig = result.ig;
        } catch (err) {
          // No browser and the password route refused: offer the one route that always
          // works from a phone — paste the sessionid cookie — instead of dead-ending.
          if (isJson() || !process.stdin.isTTY) throw err;
          say.warn(err.message);
          say.dim('no browser needed: log in once in the app or a browser, then copy the sessionid cookie.');
          const sid = String(await client.ask('sessionid (blank to stop): ')).trim();
          if (!sid) throw err;
          const resolved = await browser.resolveSessionid(sid).catch(() => ({}));
          const cookies = browser.sessionidCookies(sid, {
            csrftoken: resolved.csrf,
            ds_user_id: resolved.userId,
          });
          const result = await client.loginWithCookies({ cookies, username: resolved.username || options.username });
          user = result.user;
          ig = result.ig;
          methodOverride = 'sessionid';
          say.ok(`sessionid accepted — @${user.username}`);
        }
      }

      const pass = options.password || process.env.INSTA_PASSWORD;
      if (pass && options.username) {
        client.rememberCredentials({ username: options.username, password: pass });
        say.dim('credentials saved — a dead session will re-authenticate on its own');
      } else if (options.remember) {
        say.warn('--remember needs -p or $INSTA_PASSWORD; nothing stored');
      }

      if (methodOverride) authMethod = methodOverride;
      else if (options.sessionid) authMethod = 'sessionid';
      else if (options.cookies) authMethod = 'cookies';
      else if (options.attach) authMethod = 'attach';
      else if (wantsBrowser) authMethod = captured ? 'browser' : 'web';

      say.ok(`logged in as @${user.username}`);
      out({ ok: true, username: user.username, method: authMethod, session: PATHS.session });

      if (options.map !== false) {
        say.info('mapping endpoints…');
        const report = await capability.probe(ig, { me: user });
        capability.save(report);
        capability.print(report);
      }
    });

  program
    .command('verify')
    .description('finish a checkpoint login with the code instagram sent')
    .option('-u, --username <username>', 'username')
    .option('-c, --code <code>', 'security code')
    .action(async (options) => {
      const result = await client.verifyCheckpoint({ username: options.username, code: options.code });
      out(result);
      if (result.ok) say.ok(`verified @${result.user}`);
      else say.warn(result.state?.challenge?.challenge_type || 'checkpoint still open');
    });

  program
    .command('logout')
    .description('end the session and delete it locally')
    .action(async () => {
      await client.logout();
      say.ok('logged out');
      out({ ok: true });
    });

  program
    .command('map')
    .description('probe every endpoint group and report what this session can reach')
    .option('--refresh', 'probe now instead of reading the last report')
    .action(async (options) => {
      const capability = require('./capability');
      let report = options.refresh ? null : capability.last();
      if (!report) report = await withClient(({ ig }) => capability.probe(ig).then(capability.save));
      capability.print(report);
    });

  program
    .command('unlock')
    .description('clear a checkpoint or challenge without leaving the terminal')
    .option('-c, --code <code>', 'verification code from email/sms')
    .option('--auto', 'pick the email/sms contact point automatically and ask for the code')
    .option('--reset', 'reset the challenge and start over')
    .option('--review', 'answer "this was me" (delta login review)')
    .action(async (options) => {
      const resilience = require('./resilience');
      const { user } = await withClient(
        async ({ ig }) => {
          if (options.reset) {
            await ig.challenge.reset().catch(() => null);
          }
          let step = null;
          if (options.review) {
            step = await ig.challenge.deltaLoginReview('1');
          } else if (options.code) {
            step = await ig.challenge.sendSecurityCode(String(options.code));
          } else {
            step = await resilience.solveChallenge(ig, { ask: client.ask });
          }
          const loggedIn = step?.logged_in_user || step?.action === 'close' || !step?.challenge;
          if (loggedIn) {
            const me = await ig.account.currentUser().catch(() => null);
            return { user: me || { username: client.sessionInfo()?.username }, step };
          }
          return { user: null, step };
        },
        { reauth: false },
      );

      if (user?.username) {
        say.ok(`challenge cleared — @${user.username} is live again`);
        out({ ok: true, username: user.username });
      } else {
        say.warn('challenge still open — run: insta unlock --reset, or login --browser');
        out({ ok: false });
      }
    });

  program
    .command('doctor')
    .description('diagnose the session: auth, cooldown, proxy, device, challenge ledger')
    .option('--probe', 'make one live read request to prove the session works')
    .option('--reset', 'clear the resilience ledger (cooldowns, rate hits)')
    .action(async (options) => {
      const resilience = require('./resilience');
      const fs = require('fs');
      const checks = [];

      if (options.reset) {
        resilience.reset();
        say.ok('resilience ledger cleared');
        checks.push({ check: 'ledger', state: 'reset', detail: 'cooldowns and rate hits dropped' });
      }

      const session = client.sessionInfo();
      checks.push({
        check: 'session',
        state: session ? 'ok' : 'missing',
        detail: session ? `${session.username} — saved ${session.savedAt}` : 'run: insta login',
      });
      checks.push({
        check: 'credentials',
        state: require('./config').loadSession()?.auth ? 'remembered' : 'not stored',
        detail: require('./config').loadSession()?.auth ? 'auto re-auth on session loss' : 'log in with a password to enable',
      });

      const ledger = resilience.report();
      checks.push({
        check: 'cooldown',
        state: ledger.cooldownSeconds ? 'cooling' : 'clear',
        detail: ledger.cooldownSeconds ? `${ledger.cooldownSeconds}s — ${ledger.lastBlock}` : 'no active cooldown',
      });
      checks.push({ check: 'rate hits / hour', state: String(ledger.rateHitsLastHour), detail: `${ledger.rateLimitsSeen} total` });
      checks.push({ check: 'writes / hour', state: String(ledger.writesLastHour), detail: `budget ${ledger.writesBudget}` });
      checks.push({
        check: 'proxy',
        state: ledger.proxy || 'direct',
        detail: ledger.proxyPoolSize ? `${ledger.proxyPoolSize}-slot pool` : 'single route',
      });
      checks.push({ check: 'device profiles', state: String(ledger.devices), detail: 'reused across logins' });
      checks.push({
        check: 'auto challenge',
        state: ledger.autoChallenge ? 'on' : 'off',
        detail: `${ledger.challengesSolved} solved`,
      });
      checks.push({
        check: 'soft blocks',
        state: String(ledger.softBlocksSeen),
        detail: 'flagged actions, cooled down automatically',
      });
      const pacingReport = require('./pacing').report();
      const widest = pacingReport.classes
        .filter((row) => row.kind !== 'other')
        .sort((a, b) => b.gapSeconds - a.gapSeconds)[0];
      checks.push({
        check: 'pacing',
        state: pacingReport.enabled ? 'adaptive' : 'off',
        detail: widest ? `${widest.kind} gap ${widest.gapSeconds}s (learned ${widest.hits})` : 'default floors',
      });
      const routes = require('./trace').summary();
      checks.push({
        check: 'endpoint map',
        state: `${routes.length} route(s)`,
        detail: 'insta trace',
      });
      checks.push({
        check: 'version',
        state: VERSION,
        detail: 'insta update --check pulls the newest from github',
      });
      const compat = require('./compat').report();
      checks.push({
        check: 'app identity',
        state: compat.appVersion,
        detail: `android ${compat.appVersionCode} · bloks ${compat.bloksVersionId}`,
      });
      checks.push({
        check: 'authenticator 2FA',
        state: client.totpSecret() ? 'configured' : 'codes asked in the terminal',
        detail: 'insta totp --secret <base32> to answer automatically',
      });
      checks.push({
        check: 'chrome',
        state: require('./browser').findChrome() ? 'found' : 'missing',
        detail: 'login --browser',
      });
      checks.push({
        check: 'ffmpeg',
        state: require('./publish').hasFfmpeg() ? 'found' : 'missing',
        detail: 'video conversion + covers',
      });

      if (options.probe) {
        try {
          const me = await withClient(({ ig }) => ig.account.currentUser(), { quiet: true });
          checks.push({ check: 'live probe', state: 'ok', detail: `@${me.username} answered` });
        } catch (err) {
          checks.push({ check: 'live probe', state: 'failed', detail: err.message.slice(0, 60) });
        }
      }

      table(checks, [
        { label: 'CHECK', value: (row) => row.check },
        { label: 'STATE', value: (row) => row.state },
        { label: 'DETAIL', value: (row) => row.detail },
      ]);
      if (isJson()) out(checks);
    });

  program
    .command('recover [query]')
    .description('forgot password: request a code, hand it back, set a new password')
    .option('-c, --code <code>', 'the code from the email or SMS (skips the prompt)')
    .option('-p, --password <password>', 'the new password (else prompted twice)')
    .option('-l, --link <url>', 'the link from the reset email (skips the code step)')
    .option('--token <token>', 'with --uidb36, the token alone from the link')
    .option('--uidb36 <value>', 'the uidb36 from the link, when passed with --token')
    .option('--web', 'force the web endpoint for sending the code')
    .option('--app', 'force the mobile endpoint for sending the code')
    .option('--caa', 'force the app recovery screens (com.bloks.www.caa.ar.*)')
    .option('--lookup', 'only resolve the identifier: username, channels, masked contact')
    .action(async (query, options) => {
      const recovery = require('./recovery');
      const config = loadConfig();
      const quiet = isJson();
      const ig = client.buildClient(config);

      if (options.lookup) {
        if (!query) throw new Error('recover --lookup needs a username, email or phone');
        const found = await recovery.lookup({ ig, query });
        if (isJson()) out({ identity: found.identity, contact: recovery.contacts(found.body), partial: found.partial });
        if (!isJson()) {
          const who = found.identity;
          say.info(who.username ? `@${who.username}${who.fullName ? ` — ${who.fullName}` : ''}` : 'no account matched');
          if (who.email) say.dim(`email: ${who.email}`);
          if (who.phone) say.dim(`phone: ${who.phone}`);
          if (who.canEmail !== undefined) say.dim(`email reset: ${who.canEmail ? 'yes' : 'no'} · sms reset: ${who.canSms ? 'yes' : 'no'}`);
          if (who.corrected && who.corrected !== query) say.dim(`instagram corrected the input to ${who.corrected}`);
          if (found.note) say.warn(found.note);
        }
        return;
      }

      const transport = options.caa ? 'caa' : options.web ? 'web' : options.app ? 'app' : 'auto';
      const link = options.link || (options.token ? { token: options.token, uidb36: options.uidb36 || '' } : null);

      if (isDryRun()) {
        // Recovery sends real codes and rewrites a real password — dry run stops here.
        out({
          dryRun: true,
          query: query || null,
          transport,
          link: Boolean(link),
          code: Boolean(options.code),
          password: Boolean(options.password),
        });
        if (!isJson()) say.warn(`dry run — would start recovery for ${query || 'the linked account'} over ${transport}`);
        return;
      }

      const result = await recovery.recover({
        ig,
        query,
        code: options.code,
        password: options.password,
        link,
        transport,
        quiet,
        ask: async (message) => {
          if (/password/i.test(message)) {
            const first = await client.askSecret(message);
            if (first !== undefined && first !== null && first !== '') return first;
            return client.ask(message);
          }
          return client.ask(message);
        },
      });

      if (result.status === 'password_set') {
        if (!isJson()) say.ok('the new password is live — insta login -u <handle> -p \'<new password>\'');
        out(result);
        return;
      }
      if (result.status === 'session') {
        // A successful app-side code submit can hand back a working session; keep it.
        await client.persistSession(ig, result.session?.loginResponse?.logged_in_user?.username || query);
        if (!isJson()) say.ok('the code logged the account in — session saved');
        out({ status: 'session', method: result.method });
        return;
      }
      if (result.status === 'code_required') {
        out(result);
        if (!isJson()) {
          say.warn(result.message || `a code is needed — run: insta recover ${query || ''} --code <code>`);
          if (result.challengeContext) say.dim('pass --password too, and the new password is set in one step');
        }
        process.exitCode = 2;
        return;
      }
      out(result);
      throw new Error(result.message || 'recovery did not complete');
    });

  program
    .command('totp')
    .description('authenticator-app codes: generate one, or save the secret for automatic 2FA')
    .option('-s, --secret <base32>', 'save this secret so 2FA is answered automatically')
    .option('--show', 'show whether a secret is stored')
    .action((options) => {
      const totp = require('./totp');
      if (options.show) {
        const stored = loadConfig().totpSecret;
        out({ stored: Boolean(stored), env: Boolean(process.env.INSTA_TOTP_SECRET) });
        if (!isJson()) say.info(stored ? 'secret stored in config' : 'no secret stored');
        return;
      }
      if (options.secret) {
        if (!totp.isValidSecret(options.secret)) throw new Error('that is not a valid base32 secret');
        setConfigPath('totpSecret', options.secret);
        say.ok('secret saved — 2FA codes are answered automatically from now on');
      }
      const secret = options.secret || process.env.INSTA_TOTP_SECRET || loadConfig().totpSecret;
      if (!secret) throw new Error('no secret yet — insta totp --secret <base32>, or export INSTA_TOTP_SECRET');
      const code = totp.generate(secret);
      const left = totp.secondsRemaining();
      out({ code, secondsRemaining: left });
      if (!isJson()) say.ok(`${code}  (${left}s left)`);
    });

  program
    .command('update')
    .description('pull the latest source from github and install it — no git, no clone')
    .option('--check', 'report what main has without installing')
    .option('--force', 'reinstall even when the version already matches')
    .action(async (options) => {
      const update = require('./update');
      await update.run({ check: options.check, force: options.force });
    });

  program
    .command('trace')
    .description('reverse-engineered request map: endpoints, classes, cadence and instagram answers')
    .option('--recent <n>', 'also list the newest N calls', '0')
    .option('--errors', 'with --recent, only failed calls')
    .option('--clear', 'wipe the recorded map and learned pacing')
    .action((options) => {
      const trace = require('./trace');
      if (options.clear) {
        trace.clear();
        out({ cleared: true, trace: trace.TRACE, routes: trace.ROUTES });
        if (!isJson()) say.ok('trace and learned pacing cleared');
        return;
      }
      trace.flush();
      const printed = trace.print({ limit: Number(options.recent) || 0, errorsOnly: Boolean(options.errors) });
      if (isJson()) out(printed || { routes: [], recent: [] });
    });

  program
    .command('safety')
    .description('inspect or change the keep-alive layer that survives blocks')
    .option('--reset', 'clear cooldowns, rate hits and proxy rotation')
    .option('--show', 'print the current ledger (default)')
    .option('--retries <n>', 'retry attempts per request')
    .option('--cooldown <minutes>', 'first cooldown after a 429')
    .option('--max-cooldown <minutes>', 'ceiling for the cooldown')
    .option('--proxy <urls>', 'comma separated proxy pool, rotates on block')
    .option('--budget <perHour>', 'max write actions per hour, 0 = unlimited')
    .option('--no-rotate', 'do not rotate the proxy on a block')
    .option('--no-auto-challenge', 'do not solve challenges automatically')
    .option('--no-pacing', 'do not space requests by endpoint class')
    .option('--reset-pacing', 'forget the learned gaps, keep cooldowns')
    .action(async (options) => {
      const resilience = require('./resilience');
      const pacing = require('./pacing');
      const { setConfigPath } = require('./config');
      if (options.retries) setConfigPath('safety.retries', Number(options.retries));
      if (options.cooldown) setConfigPath('safety.cooldownMinutes', Number(options.cooldown));
      if (options.maxCooldown) setConfigPath('safety.maxCooldownMinutes', Number(options.maxCooldown));
      if (options.proxy) {
        const pool = parseList(options.proxy);
        setConfigPath('safety.proxyPool', pool);
        if (pool[0]) setConfigPath('proxy', pool[0]);
      }
      if (options.budget !== undefined) setConfigPath('safety.maxWritesPerHour', Number(options.budget));
      if (options.rotate === false) setConfigPath('safety.rotateOnBlock', false);
      if (options.autoChallenge === false) setConfigPath('safety.autoChallenge', false);
      if (options.pacing === false) setConfigPath('safety.pacing', false);

      if (options.reset) {
        resilience.reset();
        say.ok('ledger cleared');
      }
      if (options.resetPacing) {
        pacing.reset();
        say.ok('learned gaps cleared — endpoints restart at their floors');
      }

      const ledger = { ...resilience.report(), pacing: pacing.report() };
      table(
        Object.entries(ledger).map(([key, value]) => ({
          key,
          value: typeof value === 'object' ? JSON.stringify(value) : String(value),
        })),
        [
          { label: 'KNOB', value: (row) => row.key },
          { label: 'VALUE', value: (row) => row.value },
        ],
      );
      if (isJson()) out(ledger);
    });

  program
    .command('menu')
    .description('open the numbered menu (same as running insta with no arguments)')
    .action(async () => {
      const { menu } = require('./ui');
      await menu();
    });

  program
    .command('whoami')
    .description('show the saved session')
    .action(() => {
      const info = client.sessionInfo();
      if (!info) {
        say.warn('no session — run: insta login -u <username>');
        out({ loggedIn: false });
        return;
      }
      say.info(`session for @${info.username} saved ${formatDate(info.savedAt)}`);
      out({ loggedIn: true, ...info });
    });

  program
    .command('status')
    .description('account health: followers, inbox, requests, stories')
    .action(async () => {
      const data = await withClient(({ ig }) => report.status(ig));
      if (require('./util').isJson()) {
        out(data);
        return;
      }
      say.head(`@${data.account.username}`);
      say.dim(
        `${data.account.followers} followers · ${data.account.following} following · ${data.account.posts} posts · ${data.account.private ? 'private' : 'public'}`,
      );
      say.dim(
        `inbox ${data.inbox.threads} threads / ${data.inbox.unread} unread · ${data.inbox.pending} requests · ${data.followRequests} follow requests · ${data.activeStories} active story items`,
      );
      out(data);
    });

  program
    .command('me')
    .description('your profile as instagram reports it')
    .action(async () => {
      const me = await withClient(({ ig }) => report.accountSummary(ig));
      say.head(`@${me.username}${me.verified ? ' ✓' : ''}`);
      say.dim(`${human(me.followers)} followers · ${human(me.following)} following · ${human(me.posts)} posts`);
      if (me.bio) say.dim(me.bio);
      out(me);
    });

  // ---------------------------------------------------------------- config
  const config = program.command('config').description('read or change settings');
  config
    .command('show', { isDefault: true })
    .description('print the merged config')
    .action(() => {
      const current = loadConfig();
      if (require('./util').isJson()) out(current);
      else {
        say.head(`config ${PATHS.config}`);
        out(current);
      }
    });
  config
    .command('set <pair>')
    .description('set a value, e.g. insta config set delays.min=800')
    .action((pair) => {
      const index = pair.indexOf('=');
      if (index === -1) throw new Error('expected key=value');
      const key = pair.slice(0, index);
      const value = pair.slice(index + 1);
      const result = setConfigPath(key, value);
      say.ok(`set ${key}`);
      out(result);
    });
  config
    .command('reset')
    .description('restore defaults')
    .action(() => {
      saveConfig(DEFAULTS);
      say.ok('config reset');
      out(DEFAULTS);
    });
  config
    .command('path')
    .description('print config directory')
    .action(() => out({ dir: PATHS.root, config: PATHS.config, session: PATHS.session }));

  // ---------------------------------------------------------------- post
  const post = program.command('post').description('publish photos, videos, reels, albums, stories');

  post
    .command('photo <file>')
    .description('upload a photo with caption')
    .option('-c, --caption <text>', 'caption', '')
    .option('-l, --location <name>', 'location name')
    .option('-u, --user-tags <users>', 'tag users, comma separated')
    .action(async (file, options) => {
      const result = await withClient(async ({ ig, config }) => {
        const tagIds = await resolveTagIds(ig, parseList(options.userTags));
        return publisher.postPhoto(ig, {
          file,
          caption: options.caption,
          location: await resolvePlace(ig, options.location, config),
          userTags: tagIds,
        });
      });
      printPublish(result);
    });

  post
    .command('video <file>')
    .description('upload a feed video')
    .option('-c, --caption <text>', 'caption', '')
    .option('--cover <file>', 'custom cover image')
    .option('-l, --location <name>', 'location name')
    .action(async (file, options) => {
      const result = await withClient(async ({ ig, config }) =>
        publisher.postVideo(ig, {
          file,
          caption: options.caption,
          cover: options.cover,
          location: await resolvePlace(ig, options.location, config),
        }),
      );
      printPublish(result);
    });

  post
    .command('reel <file>')
    .description('upload a reel, optionally with instagram music')
    .option('-c, --caption <text>', 'caption', '')
    .option('--cover <file>', 'custom cover image')
    .option('-a, --audio <query>', 'attach a track by search query')
    .option('--mute-audio', 'mute the original audio track')
    .action(async (file, options) => {
      const result = await withClient(async ({ ig }) => {
        let audio = null;
        if (options.audio) {
          audio = await publisher.findAudio(ig, options.audio);
          if (!audio) say.warn(`no track matched "${options.audio}" — posting without music`);
          else say.info(`music: ${audio.title} — ${audio.artist}`);
        }
        return publisher.postVideo(ig, {
          file,
          caption: options.caption,
          cover: options.cover,
          reel: true,
          audio,
          muteAudio: options.muteAudio,
        });
      });
      printPublish(result);
    });

  post
    .command('album <files...>')
    .description('upload a carousel (2-10 photos/videos)')
    .option('-c, --caption <text>', 'caption', '')
    .option('-l, --location <name>', 'location name')
    .action(async (files, options) => {
      if (files.length < 2) throw new Error('album needs at least 2 files');
      if (files.length > 10) throw new Error('album caps at 10 files');
      const result = await withClient(async ({ ig, config }) =>
        publisher.postAlbum(ig, {
          files,
          caption: options.caption,
          location: await resolvePlace(ig, options.location, config),
        }),
      );
      printPublish(result);
    });

  post
    .command('story <file>')
    .description('post a photo or video story')
    .option('--close-friends', 'share to close friends only')
    .option('--to <users>', 'send to specific users instead of the story tray')
    .action(async (file, options) => {
      const result = await withClient(async ({ ig }) => {
        const recipients = parseList(options.to);
        const pks = [];
        for (const name of recipients) pks.push(String((await social.resolveUser(ig, name)).pk));
        return publisher.postStory(ig, {
          file,
          closeFriends: options.closeFriends,
          shareTo: pks,
        });
      });
      printPublish(result);
    });

  post
    .command('delete <media>')
    .description('delete one of your posts')
    .action(async (media) => {
      const result = await withClient(({ ig }) => actions.deletePost(ig, media));
      say.ok(`deleted ${result.pk}${result.dryRun ? ' (dry run)' : ''}`);
      out(result);
    });

  post
    .command('edit <media>')
    .description('rewrite the caption on a post')
    .requiredOption('-c, --caption <text>', 'new caption')
    .action(async (media, options) => {
      const result = await withClient(({ ig }) => actions.editCaption(ig, { media, caption: options.caption }));
      say.ok(`caption updated on ${result.pk}`);
      out(result);
    });

  post
    .command('repost <media>')
    .description('re-upload someone else\'s post with credit')
    .option('-c, --caption <text>', 'caption override')
    .option('--no-credit', 'skip the author credit')
    .option('--as-reel', 'publish a video as a reel')
    .action(async (media, options) => {
      const result = await withClient(({ ig }) =>
        actions.repost(ig, { media, caption: options.caption, credit: options.credit, asReel: options.asReel }),
      );
      say.ok(`reposted @${result.author}`);
      out(result);
    });

  // ---------------------------------------------------------------- interact
  program
    .command('like <media...>')
    .description('like one or more posts (pk, shortcode or url)')
    .action(async (media) => {
      const result = await withClient(({ ig, config }) => actions.like(ig, media, config.delays));
      out(result);
      if (!require('./util').isJson()) say.ok(`liked ${result.length}`);
    });

  program
    .command('unlike <media...>')
    .description('remove like')
    .action(async (media) => {
      const result = await withClient(({ ig, config }) => actions.unlike(ig, media, config.delays));
      out(result);
      if (!require('./util').isJson()) say.ok(`unliked ${result.length}`);
    });

  program
    .command('save <media...>')
    .description('save post(s) to your collection')
    .action(async (media) => {
      const result = await withClient(({ ig, config }) => actions.save(ig, media, config.delays));
      out(result);
      if (!require('./util').isJson()) say.ok(`saved ${result.length}`);
    });

  program
    .command('unsave <media...>')
    .description('remove from saved')
    .action(async (media) => {
      const result = await withClient(({ ig, config }) => actions.unsave(ig, media, config.delays));
      out(result);
      if (!require('./util').isJson()) say.ok(`unsaved ${result.length}`);
    });

  const comment = program.command('comment').description('write, list, reply to, delete comments');
  comment
    .command('write <media>')
    .alias('add')
    .description('comment on a post')
    .requiredOption('-t, --text <text>', 'comment text')
    .action(async (media, options) => {
      const result = await withClient(({ ig }) => actions.comment(ig, { media, text: options.text }));
      say.ok(`commented ${result.commentId || ''}`);
      out(result);
    });
  comment
    .command('list <media>')
    .description('list comments')
    .option('--limit <n>', 'max comments', '30')
    .action(async (media, options) => {
      const rows = await withClient(({ ig }) => actions.comments(ig, { media, limit: Number(options.limit) }));
      actions.printComments(rows);
      if (require('./util').isJson()) out(rows);
    });
  comment
    .command('reply <media> <commentId>')
    .description('reply to a comment')
    .requiredOption('-t, --text <text>', 'reply text')
    .action(async (media, commentId, options) => {
      const result = await withClient(({ ig }) =>
        actions.comment(ig, { media, text: options.text, replyTo: commentId }),
      );
      say.ok('reply posted');
      out(result);
    });
  comment
    .command('delete <media> <ids...>')
    .description('delete comments by id')
    .action(async (media, ids) => {
      const result = await withClient(({ ig }) => actions.deleteComments(ig, { media, ids }));
      say.ok(`deleted ${result.deleted} comment(s)`);
      out(result);
    });

  program
    .command('likers <media>')
    .description('who liked a post')
    .option('--limit <n>', 'max users', '50')
    .action(async (media, options) => {
      const users = await withClient(({ ig }) => actions.likers(ig, { media, limit: Number(options.limit) }));
      printUsers(users);
      if (require('./util').isJson()) out(users);
    });

  program
    .command('info <media>')
    .description('metadata for a post or reel')
    .action(async (media) => {
      const data = await withClient(({ ig }) => actions.mediaInfo(ig, media));
      if (require('./util').isJson()) {
        out(data);
        return;
      }
      say.head(`${data.type} @${data.author} · ${data.likes} likes · ${data.comments} comments`);
      say.dim(`${data.url} · ${data.takenAt}${data.audio ? ` · ${data.audio}` : ''}`);
      out(data);
    });

  // ---------------------------------------------------------------- social
  program
    .command('follow <users...>')
    .description('follow accounts')
    .action(async (users) => {
      const result = await withClient(({ ig, config }) => social.follow(ig, users, { delays: config.delays }));
      table(result, [
        { label: 'USER', value: (r) => `@${r.username}` },
        { label: 'RESULT', value: (r) => (r.error ? r.error : r.requested ? 'requested' : r.dryRun ? 'dry run' : 'following') },
      ]);
      if (require('./util').isJson()) out(result);
    });

  program
    .command('unfollow <users...>')
    .description('unfollow accounts')
    .action(async (users) => {
      const result = await withClient(({ ig, config }) => social.unfollow(ig, users, { delays: config.delays }));
      table(result, [
        { label: 'USER', value: (r) => `@${r.username}` },
        { label: 'RESULT', value: (r) => (r.error ? r.error : r.dryRun ? 'dry run' : 'unfollowed') },
      ]);
      if (require('./util').isJson()) out(result);
    });

  const bulk = program.command('bulk').description('mass follow / unfollow from a file or list');
  for (const kind of ['follow', 'unfollow']) {
    bulk
      .command(`${kind} <file>`)
      .description(`${kind} accounts listed in a file (one per line, # comments ok)`)
      .option('--limit <n>', 'cap how many run this pass')
      .action(async (file, options) => {
        ensureFile(file);
        const result = await withClient(({ ig, config }) =>
          social.bulk(ig, {
            file,
            action: kind,
            limit: Number(options.limit) || config.limits[kind === 'follow' ? 'bulkFollow' : 'bulkUnfollow'],
            delays: config.delays,
          }),
        );
        if (require('./util').isJson()) out(result);
        say.ok(`${result.filter((r) => !r.error).length}/${result.length} ok`);
      });
  }

  program
    .command('followers')
    .description('list followers (yours or someone else\'s)')
    .option('--of <user>', 'another account')
    .option('--limit <n>', 'max', '100')
    .action(async (options) => {
      const users = await withClient(({ ig }) =>
        social.followers(ig, { of: options.of, limit: Number(options.limit) }),
      );
      printUsers(users);
      if (require('./util').isJson()) out(users);
    });

  program
    .command('following')
    .description('list accounts you (or someone) follow')
    .option('--of <user>', 'another account')
    .option('--limit <n>', 'max', '100')
    .action(async (options) => {
      const users = await withClient(({ ig }) =>
        social.following(ig, { of: options.of, limit: Number(options.limit) }),
      );
      printUsers(users);
      if (require('./util').isJson()) out(users);
    });

  program
    .command('fans')
    .description('followers who you do not follow back')
    .option('--limit <n>', 'scan depth', '300')
    .action(async (options) => {
      const diff = await withClient(({ ig }) => social.audienceDiff(ig, { limit: Number(options.limit) }));
      say.head(`fans (${diff.counts.fans}) — follow you, you do not follow back`);
      printUsers(diff.fans);
      if (require('./util').isJson()) out(diff);
    });

  program
    .command('ghosts')
    .description('accounts you follow that do not follow back')
    .option('--limit <n>', 'scan depth', '300')
    .action(async (options) => {
      const diff = await withClient(({ ig }) => social.audienceDiff(ig, { limit: Number(options.limit) }));
      say.head(`ghosts (${diff.counts.ghosts}) — you follow them, they do not follow back`);
      printUsers(diff.ghosts);
      if (require('./util').isJson()) out(diff);
    });

  const people = program.command('people').description('find and inspect accounts');
  people
    .command('search <query>')
    .description('search accounts')
    .option('--limit <n>', 'max', '20')
    .action(async (query, options) => {
      const users = await withClient(({ ig }) => social.peopleSearch(ig, query, Number(options.limit)));
      printUsers(users);
      if (require('./util').isJson()) out(users);
    });
  people
    .command('info <user>')
    .description('profile details and relationship status')
    .action(async (user) => {
      const data = await withClient(({ ig }) => social.peopleInfo(ig, user));
      if (require('./util').isJson()) {
        out(data);
        return;
      }
      say.head(`@${data.username}${data.verified ? ' ✓' : ''} — ${data.fullName || ''}`);
      say.dim(
        `${data.followers} followers · ${data.following} following · ${data.posts} posts · ${data.private ? 'private' : 'public'}`,
      );
      say.dim(
        `follows you: ${data.followsMe ? 'yes' : 'no'} · you follow: ${data.followedByMe ? 'yes' : data.requestedByMe ? 'requested' : 'no'}`,
      );
      if (data.bio) say.dim(data.bio);
      out(data);
    });

  program
    .command('requests')
    .description('pending follow requests on a private account')
    .option('--approve', 'approve all pending requests')
    .option('--deny', 'deny all pending requests')
    .action(async (options) => {
      const result = await withClient(async ({ ig }) => {
        if (options.approve) return social.approveRequests(ig);
        if (options.deny) return social.denyRequests(ig);
        return social.pendingRequests(ig);
      });
      if (Array.isArray(result) && result[0]?.username) printUsers(result);
      else {
        table(result, [
          { label: 'TARGET', value: (r) => r.target },
          { label: 'RESULT', value: (r) => (r.approved ? 'approved' : r.denied ? 'denied' : 'ok') },
        ]);
      }
      if (require('./util').isJson()) out(result);
    });

  program
    .command('mute <users...>')
    .description('mute posts and stories')
    .option('--posts-only', 'mute feed posts only')
    .option('--stories-only', 'mute stories only')
    .action(async (users, options) => {
      const result = await withClient(({ ig }) =>
        social.mute(ig, users, { posts: !options.storiesOnly, stories: !options.postsOnly }),
      );
      out(result);
      if (!require('./util').isJson()) say.ok(`muted ${result.length}`);
    });

  program
    .command('unmute <users...>')
    .description('unmute posts and stories')
    .action(async (users) => {
      const result = await withClient(({ ig }) => social.unmute(ig, users));
      out(result);
      if (!require('./util').isJson()) say.ok(`unmuted ${result.length}`);
    });

  program
    .command('saved')
    .description('list your saved posts')
    .option('--limit <n>', 'max', '20')
    .action(async (options) => {
      const items = await withClient(async ({ ig }) => {
        const { collectFeed } = download;
        const feedItems = await collectFeed(ig.feed.saved(), Number(options.limit));
        return feedItems.map((entry) => feed.entrySummary(entry.media || entry));
      });
      feed.printEntries(items);
      if (require('./util').isJson()) out(items);
    });

  // ---------------------------------------------------------------- dm
  const dms = program.command('dm').description('direct messages');

  dms
    .command('send <target>')
    .description('send a message, photo, video, post, reel or profile')
    .option('-t, --text <text>', 'message text')
    .option('-f, --file <file>', 'attach a photo or video')
    .option('--post <media>', 'share a post')
    .option('--reel <media>', 'share a reel')
    .option('--profile <user>', 'share a profile')
    .action(async (target, options) => {
      const result = await withClient(async ({ ig, config }) => {
        const output = [];
        if (options.text) output.push(await dm.sendText(ig, target, options.text));
        if (options.file) output.push(await dm.sendMedia(ig, target, options.file));
        if (options.post) output.push(await dm.sendPost(ig, target, options.post));
        if (options.reel) output.push(await dm.sendReel(ig, target, options.reel));
        if (options.profile) output.push(await dm.sendProfile(ig, target, options.profile));
        if (!output.length) throw new Error('nothing to send — use -t, -f, --post, --reel or --profile');
        return output;
      });
      out(result);
      if (!require('./util').isJson()) say.ok('sent');
    });

  dms
    .command('inbox')
    .description('recent threads')
    .option('--limit <n>', 'max threads', '20')
    .action(async (options) => {
      const rows = await withClient(({ ig }) => dm.inbox(ig, { limit: Number(options.limit) }));
      dm.printThreads(rows);
      if (require('./util').isJson()) out(rows);
    });

  dms
    .command('thread <target>')
    .description('read one conversation')
    .option('--limit <n>', 'max messages', '20')
    .action(async (target, options) => {
      const result = await withClient(({ ig }) => dm.threadMessages(ig, target, { limit: Number(options.limit) }));
      say.dim(`thread ${result.threadId}`);
      dm.printMessages(result.messages);
      if (require('./util').isJson()) out(result);
    });

  dms
    .command('search <text>')
    .description('find messages across threads')
    .option('--limit <n>', 'max hits', '20')
    .action(async (text, options) => {
      const hits = await withClient(({ ig }) => dm.searchMessages(ig, { text, limit: Number(options.limit) }));
      table(hits, [
        { label: 'THREAD', value: (h) => h.threadId },
        { label: 'WITH', value: (h) => h.users },
        { label: 'WHEN', value: (h) => h.when },
        { label: 'TEXT', value: (h) => h.text.slice(0, 70) },
      ]);
      if (require('./util').isJson()) out(hits);
    });

  dms
    .command('reply <target>')
    .description('reply in a thread')
    .requiredOption('-t, --text <text>', 'text')
    .action(async (target, options) => {
      const result = await withClient(({ ig }) => dm.sendText(ig, target, options.text));
      say.ok('replied');
      out(result);
    });

  dms
    .command('seen <target>')
    .description('mark a thread seen')
    .option('--item <id>', 'specific item id')
    .action(async (target, options) => {
      const result = await withClient(({ ig }) => dm.markSeen(ig, target, options.item));
      out(result);
      if (!require('./util').isJson()) say.ok(`seen ${result.threadId}`);
    });

  dms
    .command('react <target> <itemId>')
    .description('react to a message')
    .option('-e, --emoji <emoji>', 'reaction', '❤️')
    .action(async (target, itemId, options) => {
      const result = await withClient(({ ig }) => dm.react(ig, { target, itemId, emoji: options.emoji }));
      out(result);
      if (!require('./util').isJson()) say.ok(`reacted ${options.emoji}`);
    });

  dms
    .command('unsend <target> <itemId>')
    .description('delete a message you sent')
    .action(async (target, itemId) => {
      const result = await withClient(({ ig }) => dm.unsend(ig, target, itemId));
      out(result);
      if (!require('./util').isJson()) say.ok('message deleted');
    });

  dms
    .command('mute <target>')
    .description('mute a conversation')
    .action(async (target) => {
      out(await withClient(({ ig }) => dm.muteThread(ig, target)));
    });

  dms
    .command('unmute <target>')
    .description('unmute a conversation')
    .action(async (target) => {
      out(await withClient(({ ig }) => dm.unmuteThread(ig, target)));
    });

  dms
    .command('group <users...>')
    .description('create a group thread')
    .option('--title <title>', 'group name')
    .action(async (users, options) => {
      const result = await withClient(({ ig }) => dm.createGroup(ig, users, { title: options.title }));
      out(result);
      if (!require('./util').isJson()) say.ok(`group created${result.threadId ? ` ${result.threadId}` : ''}`);
    });

  dms
    .command('pending')
    .description('message requests waiting for approval')
    .option('--limit <n>', 'max', '20')
    .action(async (options) => {
      const rows = await withClient(({ ig }) => dm.pendingInbox(ig, { limit: Number(options.limit) }));
      dm.printThreads(rows.map((row) => ({ ...row, unread: true, when: '', lastSender: null })));
      if (require('./util').isJson()) out(rows);
    });

  dms
    .command('approve <targets...>')
    .description('approve message requests')
    .action(async (targets) => {
      const result = await withClient(({ ig }) => dm.approveThreads(ig, targets));
      out(result);
      if (!require('./util').isJson()) say.ok(`approved ${result.approved.length} thread(s)`);
    });

  // ---------------------------------------------------------------- feed
  program
    .command('feed')
    .description('your timeline')
    .option('--limit <n>', 'max posts', '10')
    .option('--like', 'like every post shown')
    .action(async (options) => {
      const rows = await withClient(async ({ ig, config }) => {
        const items = await feed.timeline(ig, { limit: Number(options.limit) });
        if (options.like) {
          for (const item of items) {
            await actions.like(ig, [item.pk], config.delays);
            say.ok(`liked ${item.code}`);
          }
        }
        return items;
      });
      feed.printEntries(rows);
      if (require('./util').isJson()) out(rows);
    });

  program
    .command('explore')
    .description('explore page')
    .option('--limit <n>', 'max posts', '10')
    .action(async (options) => {
      const rows = await withClient(({ ig }) => feed.explore(ig, { limit: Number(options.limit) }));
      feed.printEntries(rows);
      if (require('./util').isJson()) out(rows);
    });

  program
    .command('tag <tag>')
    .description('posts for a hashtag')
    .option('--limit <n>', 'max posts', '10')
    .option('--recent', 'recent tab instead of top')
    .action(async (tag, options) => {
      const rows = await withClient(({ ig }) =>
        feed.hashtag(ig, tag, { limit: Number(options.limit), tab: options.recent ? 'recent' : null }),
      );
      feed.printEntries(rows);
      if (require('./util').isJson()) out(rows);
    });

  program
    .command('posts <user>')
    .description('recent posts from an account')
    .option('--limit <n>', 'max posts', '10')
    .action(async (user, options) => {
      const rows = await withClient(({ ig }) => feed.userPosts(ig, user, { limit: Number(options.limit) }));
      feed.printEntries(rows);
      if (require('./util').isJson()) out(rows);
    });

  const reels = program.command('reels').description('reels tray and watch automation');
  reels
    .command('tray', { isDefault: true })
    .description('accounts with unseen reels/stories')
    .option('--limit <n>', 'max', '30')
    .action(async (options) => {
      const rows = await withClient(({ ig }) => feed.reelsTray(ig, { limit: Number(options.limit) }));
      table(rows, [
        { label: 'USERNAME', value: (r) => `@${r.username}` },
        { label: 'ITEMS', value: (r) => r.mediaCount },
        { label: 'LATEST', value: (r) => (r.latestAt ? formatDate(r.latestAt * 1000) : '—') },
      ]);
      if (require('./util').isJson()) out(rows);
    });
  reels
    .command('watch')
    .description('watch reels with human dwell time, mark them seen')
    .option('--count <n>', 'how many reels', '10')
    .option('--like-chance <n>', 'probability of liking each reel (0-1)', '0')
    .option('--user <users>', 'only these accounts, comma separated')
    .option('--dwell <range>', 'dwell ms range like 2000-8000', '3000-7000')
    .action(async (options) => {
      const [minDwell, maxDwell] = String(options.dwell).split('-').map(Number);
      const watched = await withClient(({ ig }) =>
        feed.watchReels(ig, {
          count: Number(options.count),
          likeChance: Number(options.likeChance),
          dwell: [minDwell || 3000, maxDwell || 7000],
          users: parseList(options.user),
        }),
      );
      out(watched);
    });

  const stories = program.command('stories').description('read and view stories');
  stories
    .command('list <user>')
    .description('active stories from an account')
    .option('--limit <n>', 'max', '20')
    .action(async (user, options) => {
      const rows = await withClient(({ ig }) => feed.storiesList(ig, user, { limit: Number(options.limit) }));
      table(rows, [
        { label: 'PK', value: (r) => r.pk },
        { label: 'TYPE', value: (r) => r.type },
        { label: 'POSTED', value: (r) => r.when },
        { label: 'EXPIRES', value: (r) => r.expiresAt },
      ]);
      if (require('./util').isJson()) out(rows);
    });
  stories
    .command('view [users...]')
    .description('mark stories seen (all tray accounts when no user given)')
    .option('--limit <n>', 'max accounts', '20')
    .option('--all', 'every account in the tray')
    .action(async (users, options) => {
      const result = await withClient(({ ig }) =>
        feed.viewStories(ig, { usernames: options.all ? [] : users, limit: Number(options.limit) }),
      );
      out(result);
      if (!require('./util').isJson()) say.ok(`viewed ${result.reduce((sum, r) => sum + (r.viewed || 0), 0)} item(s)`);
    });

  // ---------------------------------------------------------------- download
  const dl = program.command('download').description('save posts, reels, stories and whole accounts');
  dl
    .command('post <media...>', { isDefault: true })
    .description('download one or more posts/reels')
    .option('-o, --dir <dir>', 'target directory')
    .action(async (media, options) => {
      const files = [];
      for (const input of media) {
        const result = await withClient(({ ig }) => download.downloadPost(ig, input, { dir: options.dir }));
        files.push(...result.files);
      }
      out(files);
    });
  dl
    .command('user <user>')
    .description('download recent posts from an account')
    .option('--limit <n>', 'max posts', '12')
    .option('-o, --dir <dir>', 'target directory')
    .action(async (user, options) => {
      const files = await withClient(({ ig }) =>
        download.downloadUser(ig, user, { limit: Number(options.limit), dir: options.dir }),
      );
      out(files);
    });
  dl
    .command('saved')
    .description('download your saved posts')
    .option('--limit <n>', 'max posts', '12')
    .option('-o, --dir <dir>', 'target directory')
    .action(async (options) => {
      const files = await withClient(({ ig }) =>
        download.downloadSaved(ig, { limit: Number(options.limit), dir: options.dir }),
      );
      out(files);
    });
  dl
    .command('url <url>')
    .description('download a direct media url')
    .option('-o, --dir <dir>', 'target directory')
    .action(async (url, options) => {
      const result = await withClient(async () => download.downloadUrl(url, { dir: options.dir }));
      out(result.files);
    });

  // ---------------------------------------------------------------- schedule
  const sched = program.command('schedule').description('queue posts for later');
  const kinds = ['photo', 'video', 'reel', 'album', 'story'];
  for (const kind of kinds) {
    sched
      .command(`${kind} <files...>`)
      .description(`schedule a ${kind}`)
      .option('-c, --caption <text>', 'caption', '')
      .option('-a, --audio <query>', 'reel music search')
      .option('--cover <file>', 'cover image')
      .option('--at <datetime>', 'when, "2026-12-12 18:30" or ISO')
      .option('--repeat <interval>', 'repeat every 30m/6h/1d')
      .option('--close-friends', 'story to close friends')
      .action(async (files, options) => {
        const job = schedule.addJob({
          kind,
          files,
          caption: options.caption,
          audio: options.audio,
          cover: options.cover,
          at: options.at,
          repeat: options.repeat,
          closeFriends: options.closeFriends,
        });
        say.ok(`queued ${job.kind} ${job.id} for ${formatDate(job.at)}`);
        out(job);
      });
  }
  sched
    .command('list')
    .description('pending jobs')
    .option('--all', 'include finished and failed')
    .action((options) => {
      const jobs = schedule.listJobs({ all: options.all });
      table(jobs, [
        { label: 'ID', value: (j) => j.id },
        { label: 'KIND', value: (j) => j.kind },
        { label: 'AT', value: (j) => formatDate(j.at) },
        { label: 'REPEAT', value: (j) => (j.repeat ? `${j.repeat / 60000}m` : '—') },
        { label: 'STATUS', value: (j) => j.status },
        { label: 'FILES', value: (j) => path.basename(j.files[0] || '') },
      ]);
      if (require('./util').isJson()) out(jobs);
    });
  sched
    .command('remove <id>')
    .description('drop a queued job')
    .action((id) => {
      const result = schedule.removeJob(id);
      say.ok(`removed ${result.removed} job(s)`);
      out(result);
    });
  sched
    .command('run')
    .description('daemon: publish due jobs, repeat until ctrl-c')
    .option('--poll <seconds>', 'check interval', '30')
    .action(async (options) => {
      await withClient(({ ig }) => schedule.runLoop(ig, { poll: Number(options.poll) }));
    });

  // ---------------------------------------------------------------- automation
  const autom = program.command('auto').description('automations for creators');

  autom
    .command('reply')
    .description('answer inbound DMs matching keywords')
    .option('-k, --keyword <words>', 'comma separated keywords (default: all messages)')
    .option('-r, --reply <text>', 'reply template, repeatable', (value, previous) => [...previous, value], [])
    .option('--max <n>', 'max replies this run', '10')
    .option('--threads <n>', 'threads to scan', '15')
    .action(async (options) => {
      const result = await withClient(({ ig, config }) =>
        auto.autoReply(ig, {
          keywords: parseList(options.keyword),
          replies: options.reply,
          max: Number(options.max),
          scanThreads: Number(options.threads),
          delays: config.delays,
        }),
      );
      table(result, [
        { label: 'THREAD', value: (r) => r.threadId },
        { label: 'TRIGGER', value: (r) => (r.trigger || '').slice(0, 40) },
        { label: 'REPLY', value: (r) => (r.reply || '').slice(0, 40) },
      ]);
      if (require('./util').isJson()) out(result);
    });

  autom
    .command('dm <file>')
    .description('bulk DM accounts listed in a file')
    .requiredOption('-t, --text <text>', 'message')
    .option('--limit <n>', 'max recipients', '20')
    .action(async (file, options) => {
      ensureFile(file);
      const result = await withClient(({ ig, config }) =>
        auto.autoDm(ig, {
          file,
          message: options.text,
          limit: Number(options.limit),
          delays: config.delays,
        }),
      );
      out(result);
      if (!require('./util').isJson()) say.ok(`${result.filter((r) => r.sent).length}/${result.length} sent`);
    });

  autom
    .command('welcome')
    .description('DM new followers since the last run')
    .requiredOption('-t, --text <text>', 'message')
    .option('--max <n>', 'max this run', '20')
    .action(async (options) => {
      const result = await withClient(({ ig, config }) =>
        auto.autoWelcome(ig, {
          message: options.text,
          max: Number(options.max),
          delays: config.delays,
        }),
      );
      out(result);
      if (!require('./util').isJson()) say.ok(`${result.sent.length} welcomed`);
    });

  autom
    .command('unfollow')
    .description('unfollow accounts this CLI followed more than N days ago')
    .option('-d, --days <n>', 'age in days', '3')
    .option('--limit <n>', 'max this run', '30')
    .action(async (options) => {
      const result = await withClient(({ ig, config }) =>
        auto.autoUnfollow(ig, {
          days: Number(options.days),
          limit: Number(options.limit),
          delays: config.delays,
        }),
      );
      out(result);
      if (!require('./util').isJson()) say.ok(`${result.unfollowed.filter((r) => r.unfollowed).length} unfollowed`);
    });

  autom
    .command('engage <tag>')
    .description('like (optionally comment) recent posts on a hashtag')
    .option('--count <n>', 'posts to touch', '10')
    .option('-c, --comment <text>', 'comment template')
    .option('--no-like', 'skip likes')
    .action(async (tag, options) => {
      const result = await withClient(({ ig, config }) =>
        feed.engageHashtag(ig, {
          tag,
          count: Number(options.count),
          like: options.like,
          comment: options.comment,
          delays: config.delays,
        }),
      );
      out(result);
      if (!require('./util').isJson()) say.ok(`engaged ${result.filter((r) => !r.error).length}/${result.length}`);
    });

  autom
    .command('run')
    .description('continuous autopilot: reply, welcome, engage, view, watch, unfollow')
    .option('--interval <seconds>', 'reply loop cadence', '60')
    .option('--engage <tags>', 'hashtags to rotate through, comma separated')
    .option('--comment <text>', 'comment template while engaging')
    .option('-r, --reply <text>', 'reply template override, repeatable', (value, previous) => [...previous, value], [])
    .option('-k, --keyword <words>', 'keyword filter for replies, comma separated')
    .option('--no-stories', 'skip story viewing loop')
    .option('--no-reels', 'skip reels watch loop')
    .option('--reels-count <n>', 'reels per loop', '10')
    .option('--like-chance <n>', 'like probability while watching reels', '0.1')
    .option('--unfollow-days <n>', 'unfollow accounts followed more than N days ago')
    .option('--once', 'run every due loop once and exit')
    .action(async (options) => {
      const result = await withClient(({ ig, config }) =>
        auto.autoRun(ig, config, {
          interval: Number(options.interval),
          engage: parseList(options.engage),
          comment: options.comment,
          replies: options.reply,
          keywords: parseList(options.keyword),
          stories: options.stories,
          reels: options.reels,
          reelsCount: Number(options.reelsCount),
          likeChance: Number(options.likeChance),
          unfollowDays: options.unfollowDays ? Number(options.unfollowDays) : undefined,
          once: Boolean(options.once),
          // A dead session mid-run is re-authenticated from the stored password
          // and the loops keep going on the fresh client.
          reauth: async () => (await client.reauthenticate())?.ig || null,
        }),
      );
      out(result);
    });

  autom
    .command('state')
    .description('what the automations remember')
    .action(() => {
      const state = auto.loadState();
      out({
        ...state,
        replied: state.replied?.length || 0,
        welcomed: state.welcomed?.length || 0,
        followers: state.followers?.length || 0,
      });
    });

  // ---------------------------------------------------------------- report
  program
    .command('insights')
    .description('account and post performance')
    .option('--limit <n>', 'posts to analyse', '12')
    .action(async (options) => {
      const data = await withClient(({ ig }) => report.accountInsights(ig, { limit: Number(options.limit) }));
      if (require('./util').isJson()) out(data);
      else report.printInsights(data);
    });

  program
    .command('top')
    .description('your best posts in the window')
    .option('--limit <n>', 'posts to scan', '20')
    .option('--by <field>', 'likes | comments | plays', 'likes')
    .action(async (options) => {
      const rows = await withClient(({ ig }) =>
        report.topPosts(ig, { limit: Number(options.limit), by: options.by }),
      );
      table(rows, [
        { label: 'CODE', value: (r) => r.code },
        { label: 'TYPE', value: (r) => r.type },
        { label: 'LIKES', value: (r) => r.likes },
        { label: 'COMMENTS', value: (r) => r.comments },
        { label: 'PLAYS', value: (r) => r.plays ?? '—' },
        { label: 'WHEN', value: (r) => r.when },
      ]);
      if (require('./util').isJson()) out(rows);
    });

  // --- android: talk to the private mobile API as the app does -----------------
  const resilience = require('./resilience');
  const android = program
    .command('android')
    .description('emulated Android client: identity, raw private-API calls, route probes');

  android
    .command('device')
    .description('show the emulated phone this client presents to instagram')
    .option('--host <host>', 'api host', 'i.instagram.com')
    .action((options) => {
      const { AndroidClient } = require('./android');
      const config = loadConfig();
      const ig = client.buildClient(config);
      const user = loadSession() || {};
      const device = resilience.generateDevice(ig, user.username || 'insta');
      const emulated = new AndroidClient(ig, { seed: user.username || 'insta', host: options.host });
      const report = emulated.report();
      if (require('./util').isJson()) {
        out(report);
        return;
      }
      say.head(`${report.device} · Android ${report.android} (sdk ${report.sdk}) · ${report.screen}`);
      say.dim(`build   ${report.build}`);
      say.dim(`ua      ${report.userAgent}`);
      for (const [key, value] of Object.entries(report.ids)) {
        say.dim(`${key.padEnd(16)}${value}`);
      }
      if (device) say.dim(`fingerprint loaded for @${user.username}`);
    });

  android
    .command('call <method> <path>')
    .description('hit one private endpoint exactly as the emulated client would')
    .option('--form <pair>', 'form field k=v, repeatable', (value, previous) => [...previous, value], [])
    .option('--query <pair>', 'query field k=v, repeatable', (value, previous) => [...previous, value], [])
    .option('--header <pair>', 'extra header k=v, repeatable', (value, previous) => [...previous, value], [])
    .option('--signed', 'wrap the form in the signed_body envelope')
    .option('--timeout <ms>', 'request timeout', '30000')
    .option('--raw', 'print the response body verbatim')
    .action(async (method, path, options) => {
      const { AndroidClient } = require('./android');
      const config = loadConfig();
      const ig = client.buildClient(config);
      const session = loadSession() || {};
      if (session.state) ig.state.deserialize(session.state);
      resilience.generateDevice(ig, session.username || 'insta');
      const emulated = new AndroidClient(ig, { seed: session.username || 'insta' });

      const pairs = (list) =>
        Object.fromEntries(
          list.map((entry) => {
            const at = entry.indexOf('=');
            if (at === -1) throw new Error(`expected k=v, got ${entry}`);
            return [entry.slice(0, at), entry.slice(at + 1)];
          }),
        );

      const response = await emulated.call(method, path, {
        form: pairs(options.form),
        query: pairs(options.query),
        headers: pairs(options.header),
        signed: Boolean(options.signed),
        timeoutMs: Number(options.timeout),
      });
      emulated.close();

      if (options.raw) {
        process.stdout.write(response.body || '');
        return;
      }
      if (require('./util').isJson()) {
        out({ status: response.statusCode, body: response.json ?? response.text });
        return;
      }
      say.info(`${response.method} ${response.path.split('?')[0]} → ${response.statusCode}`);
      const body = response.json;
      if (body) process.stdout.write(JSON.stringify(body, null, 2) + '\n');
      else process.stdout.write((response.text || '').slice(0, 4000) + '\n');
      const headers = response.headers;
      const stateish = ['x-ig-set-www-claim', 'ig-set-authorization', 'ig-set-password-encryption-key-id', 'ig-set-x-mid'];
      for (const name of stateish) {
        if (headers[name]) say.dim(`${name}: ${String(headers[name]).slice(0, 40)}`);
      }
    });

  android
    .command('probe [group]')
    .description('sweep the private API route groups and report what this client can reach')
    .action(async (group) => {
      const { AndroidClient, ROUTES } = require('./android');
      const config = loadConfig();
      const ig = client.buildClient(config);
      const session = loadSession() || {};
      if (session.state) ig.state.deserialize(session.state);
      resilience.generateDevice(ig, session.username || 'insta');
      const emulated = new AndroidClient(ig, { seed: session.username || 'insta' });

      const groups = group ? [group] : Object.keys(ROUTES);
      for (const name of groups) {
        if (!ROUTES[name]) throw new Error(`unknown group ${name} — one of ${Object.keys(ROUTES).join(', ')}`);
      }

      const rows = [];
      for (const name of groups) {
        for (const route of ROUTES[name]) {
          const [result] = await emulated.probe([{ ...route, query: route.query, form: route.form }]);
          rows.push({ group: name, ...result });
        }
      }
      emulated.close();

      if (require('./util').isJson()) {
        out(rows);
        return;
      }
      table(rows, [
        { label: 'GROUP', value: (r) => r.group },
        { label: 'METHOD', value: (r) => r.method },
        { label: 'ROUTE', value: (r) => r.path },
        { label: 'HTTP', value: (r) => r.status },
        { label: 'SAID', value: (r) => (r.errorType ? String(r.errorType).slice(0, 44) : r.ok ? 'ok' : '—') },
      ]);
      const reachable = rows.filter((r) => r.ok).length;
      say.info(`${reachable}/${rows.length} routes answered ok`);
    });

  android
    .command('login')
    .description('log in over the private mobile API as the emulated client')
    .option('-u, --username <username>', 'handle or email')
    .option('-p, --password <password>', 'password (else INSTA_PASSWORD or a prompt)')
    .option('--keep', 'save the session on success')
    .action(async (options) => {
      const { AndroidClient } = require('./android');
      const config = loadConfig();
      const ig = client.buildClient(config);
      const saved = loadSession() || {};
      const username = options.username || saved.username;
      const password = options.password || process.env.INSTA_PASSWORD || (await client.askSecret('password: '));
      if (!username) throw new Error('need a username — insta android login -u <handle>');
      if (!password) throw new Error('need a password — -p, INSTA_PASSWORD, or the prompt');

      resilience.generateDevice(ig, username);
      const emulated = new AndroidClient(ig, { seed: username });

      // 1. Seed the RSA pair from launcher/sync. It arrives on headers, not in the body.
      const sync = await emulated.post('/api/v1/launcher/sync/', {
        id: emulated.identity.uuid,
        server_config_retrieval: '1',
      });
      const primed = Boolean(ig.state.passwordEncryptionPubKey);
      if (!isJson()) {
        say.dim(`launcher/sync ${sync.statusCode} · password key ${primed ? `id ${ig.state.passwordEncryptionKeyId}` : 'missing'}`);
      }
      if (!primed) throw new Error('instagram did not return a password encryption key');

      // 2. Seal the password and submit it inside the signed envelope.
      const { encrypted, time } = ig.account.encryptPassword(password);
      const response = await emulated.postSigned('/api/v1/accounts/login/', {
        username,
        enc_password: `#PWD_INSTAGRAM:4:${time}:${encrypted}`,
        guid: emulated.identity.uuid,
        phone_id: emulated.identity.phoneId,
        _csrftoken: ig.state.cookieCsrfToken,
        device_id: emulated.identity.deviceId,
        adid: emulated.identity.adid,
        google_tokens: '[]',
        login_attempt_count: 0,
        country_codes: JSON.stringify([{ country_code: '1', source: 'default' }]),
        jazoest: emulated.identity.jazoest,
      });
      emulated.close();

      const body = response.json || {};
      const verdict = body.authenticated
        ? 'authenticated'
        : body.two_factor_required
          ? 'two_factor_required'
          : body.checkpoint_url || body.message === 'checkpoint_required'
            ? 'checkpoint'
            : body.error_type || body.message || 'refused';

      if (isJson()) {
        out({ status: response.statusCode, verdict, body });
      } else {
        say.info(`${response.statusCode} · ${verdict}`);
        if (body.message && body.message !== verdict) say.dim(String(body.message).slice(0, 140));
        if (body.error_type) say.dim(`error_type: ${body.error_type}`);
        if (body.two_factor_required) say.dim(`2FA via ${body.two_factor_info?.two_factor_identifier ? 'identifier returned' : 'no identifier'}`);
      }

      if (body.authenticated && options.keep) {
        await client.persistSession(ig, body.logged_in_user?.username || username);
        if (!isJson()) say.ok(`session saved for @${body.logged_in_user?.username || username}`);
      }
      if (!body.authenticated) process.exitCode = 1;
    });

  for (const command of program.commands) addGlobals(command);
  return program;
}

module.exports = { buildProgram };
