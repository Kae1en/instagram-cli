# insta — Instagram from the terminal

One account, every action, no app. Uploads, reels with music, stories, carousels, DMs,
comments, bulk follow/unfollow, downloads, a post scheduler, and creator automations —
all scriptable, all from a shell.

Built on the private mobile API via [`instagram-private-api`](https://github.com/dilame/instagram-private-api).
Pure JavaScript, no native build step, runs on Node 18+ and installs on Android/Termux
with `npm install`.

## Start here

```bash
insta                 # the launch command — menu, numbers and a /command palette
```

```
────────────────────────────────────────────────────────
 insta
 @account · auto-recovery on · 3 scheduled · 1500-4500ms pacing
────────────────────────────────────────────────────────
  1  Account       status, login, doctor
  2  Recover       forgot password · reset link · 2FA codes
  3  Post          publish now or later · reels, photos, stories
  ...
insta › /
/login   log in   /post reel  publish a reel   /auto run  autopilot   ...
insta › /post reel ./clip.mp4 -c "new drop"
```

Prefer flags? Same engine underneath:

```
insta post reel launch.mp4 -c "new drop" --audio "phonk"
insta dm inbox
insta bulk follow prospects.txt --limit 30
insta schedule story teaser.jpg --at "2026-12-12 18:30"
insta auto reply -k "price,link" -r "sent you a DM"
insta download user someone --limit 50 -o ./archive
insta map
```

Login can be browser-driven: `insta login --browser` opens a private Chrome window,
you sign in normally (password, 2FA, checkpoint — Instagram sees a real browser), the
CLI captures the session cookies and immediately probes every endpoint group so you
know exactly what the account can reach.

## Contents

- [Install](#install)
- [Login](#login)
- [Command reference](#command-reference)
- [Publishing](#publishing)
- [Feed, reels, stories](#feed-reels-stories)
- [Engagement](#engagement)
- [Direct messages](#direct-messages)
- [Follow / unfollow](#follow--unfollow)
- [Downloads](#downloads)
- [Scheduling](#scheduling)
- [Automation](#automation)
- [Reporting](#reporting)
- [Surviving blocks](#surviving-blocks)
- [Reverse-engineered request map](#reverse-engineered-request-map)
- [Adaptive pacing](#adaptive-pacing)
- [Keeping it current](#keeping-it-current)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Tests](#tests)
- [Guides](docs/GUIDES.md)
- [Call surface](docs/REVERSE.md)
- [Limits and honest notes](#limits-and-honest-notes)
- [License](#license)

## Install

### One command, no repository clone (Linux, macOS, Termux)

```bash
curl -fsSL https://raw.githubusercontent.com/Kae1en/instagram-cli/main/install.sh | sh
```

The installer checks Node and ffmpeg, downloads the package, installs `insta`
globally, and verifies the command. **Git is not required.**

If that URL is blocked, install directly with npm instead:

```bash
npm install --global https://github.com/Kae1en/instagram-cli/archive/refs/heads/main.tar.gz
insta
```

Termux prerequisites:

```bash
pkg install nodejs-lts curl ffmpeg
```

Already downloaded a ZIP/tarball in a browser? Extract it, enter the folder with
`package.json`, and run:

```bash
npm install --global --install-links .
```

The extracted folder can be deleted afterward. All installation routes end with
`insta --version` and `insta`.

### Keeping it current

```bash
insta update --check    # what main has vs what is installed
insta update            # pull main from github and install it (no git, no clone)
insta update --force    # reinstall even when the version matches
```

`insta update` is the same pipeline as `install.sh`: `npm pack` downloads the source
tarball, `npm install -g` unpacks it, and the new binary is asked its version before the
command returns. Nothing is written into the current directory and `git` is never called.

### Requirements

| piece | why |
|---|---|
| Node 18+ | global `fetch`, ESM interop |
| ffmpeg + ffprobe | transcode, cover frame, photo conversion, duration checks |
| Chrome/Chromium (optional) | only for `insta login --browser`; termux: `pkg install chromium` |
| ~/.config/instagram-cli | session, config, queue, logs (created on first run) |

## Menu mode

```bash
insta            # opens the menu — the launch command
insta menu       # same thing, explicit
```

```
────────────────────────────────────────────────────────
 insta
 @account · auto-recovery on · 3 scheduled · 1500-4500ms pacing
────────────────────────────────────────────────────────
  1  Account
     status, login, doctor
  2  Recover
     forgot password · reset link · 2FA codes
  ...
 11  Settings
     config, pacing, safety, updates, request map
 number to open · / for every command · type a command directly · q quits
  0  quit
```

Three ways to drive it, all from the same prompt:

| type this | what happens |
|---|---|
| `3` | opens group 3 (Post) and asks follow-up questions |
| `/` or `/help` | lists every command with a one-line description |
| `/post reel ./clip.mp4 -c "ship it"` | runs that exact command |
| `post reel ./clip.mp4 -c "ship it"` | same thing without the slash |
| `q` | leaves the menu (inside a group, `0` goes back) |

The palette is generated from the real command tree, so it can never drift out of date.
Tab completes after `/`, a typo gets a suggestion (`/sttus` → `did you mean /status?`),
and any command can be scripted later exactly as it was typed here.

Every entry asks only what it needs, then hands off to the same command layer.
Posting accepts either an immediate caption or a publication date, so publishing and
scheduling share one flow. Commands finish with a visible success/failure marker and
passwords are never echoed in the equivalent command line.
Nothing is hidden behind the menu that is not also a flag — the menu is a front door,
not a different tool.

## Login

Three ways in. All end with the same session file and a capability map.

```bash
# 1. browser login — the default when chrome exists. handle or email, password,
#    nothing to type in the window
insta login -u you@mail.com -p 'secret'
insta login -u yourname                    # prompts for the password
insta login --browser                      # force it even without a username
insta login --api                          # skip the browser, use the API/web endpoint

# 2. attach to a Chrome you already started with remote debugging
google-chrome --remote-debugging-port=9222
insta login --attach --port 9222 -u yourname -p 'secret'

# 3. cookie login — no browser automation at all
insta login --sessionid <sessionid>
insta login --cookies "sessionid=...; csrftoken=...; ds_user_id=..."

# 4. password login through the API (handle), or the web endpoint (email)
insta login -u yourname
insta login -u you@mail.com
insta verify -u yourname            # only if Instagram threw a checkpoint
```

With Chrome installed, `insta login` uses the browser by default — a private profile
(separate from your daily browser), the handle/email and password typed into the real
login form and submitted, then whatever Instagram asks next:

- **2FA** — the CLI spots the code field, asks in the terminal, types the code in.
- **checkpoint** — the window stays open, you clear it there ("this was me"), the CLI
  keeps polling and captures the session the moment it lands.

It then reads `sessionid`, `ds_user_id`, `csrftoken`, `mid`, `ig_did` and `rur` over
CDP. `--keep-open` leaves the window up. No Chrome installed? The command falls back
to the web login endpoint with the same credentials instead of failing.

Password handling: `-p`, `$INSTA_PASSWORD`, or a hidden prompt. `--browser` needs it
only for the autofill; `--sessionid` and `--attach` on an already-logged-in browser
never see it.

### If the password login is refused

Instagram answers a bad or flagged login with a one-line reason now, and the CLI offers
the route that always works from a phone:

```
✗ instagram says the password is wrong — check it and retry, or log in with: insta login --sessionid <id>
! no browser needed: log in once in the app or a browser, then copy the sessionid cookie.
sessionid (blank to stop):
```

Where each refusal leads:

| refusal | what it means | do this |
|---|---|---|
| `the password is wrong` | password or handle/email mismatch | recheck, or use `--sessionid` |
| `checkpoint required` | new device/login review | approve in the app, or `--sessionid` |
| `rate limited` | too many attempts | wait a few minutes, or `--sessionid` |
| `flagged this login as automation` | Instagram wants a human login | log in once in a browser, then `--sessionid` |
| `rejected the login (http 400)` | no reason given by the server | try `--browser`, or `--sessionid` |

`--sessionid` takes one value: it fetches `csrftoken` from the homepage and the user id
from the web `current_user` endpoint, so you do not have to hunt for three cookies.

### The web checkpoint (email / SMS code)

A fresh account or a new device makes the web login answer with
`checkpoint_url: /auth_platform/?apc=...` instead of a session. The page is a Relay
app, so the CLI talks to its GraphQL operations directly: it opens the checkpoint,
reads the challenge (email or SMS), sends the code, follows the redirect and keeps the
`sessionid` it lands on.

```bash
insta login -u you@mail.com -p 'secret' --code 123456   # one-shot, no browser
INSTA_CODE=123456 insta login -u you@mail.com -p 'secret'
insta login -u you@mail.com -p 'secret'                 # prompts when stdin is a TTY
insta verify -u you@mail.com --code 123456              # finish an existing checkpoint
```

The password is encrypted with the page's current v10 envelope (X25519 + NaCl box,
AES-256-GCM, timestamp as AAD) read from the login page at request time, so the
server's rotating key is always the one it just handed out.

### The Android app login (CAA)

Instagram has closed the legacy password endpoint for modern accounts — it answers
"your version of Instagram is out of date" for any identity. `insta` therefore announces a
current app (458.0.0.58.163 on Android 14) and, when the legacy route is refused, switches
to the app's own Bloks login flow: a real device identity, an attestation nonce, password
encryption, then the credentials. 2FA and profile-code screens are walked in the same
terminal.

```bash
insta login -u yourname -p 'secret'   # switches automatically when needed
insta login -u yourname -p 'secret' --routes   # what each route says, then stop
insta login --caa -u yourname         # force the app flow
insta login --caa --sms -u yourname   # ask instagram for the code by SMS
```

### Authenticator-app 2FA

```bash
insta totp --secret JBSWY3DPEHPK3PXP   # save the base32 secret once (0600)
insta totp                             # print the current code and how long it lasts
insta totp --show                      # is a secret stored?
```

With a secret saved (`totpSecret` in config, or `$INSTA_TOTP_SECRET`), TOTP prompts are
answered automatically and the login finishes without a pause. SMS codes and 8-digit
backup codes are still asked for in the terminal.

### Forgot password

The recovery flow runs entirely in the terminal — no browser, no app:

```bash
insta recover --lookup you@mail.com        # who is this? username, channels, masked contact
insta recover yourname                     # send a code, then it asks for the code and a new password
insta recover yourname --code 123456       # one step, when you already have the code
insta recover --link 'https://instagram.com/accounts/password/reset/confirm/?uidb36=…&token=…'
insta recover --token <tok> --uidb36 <b36> --password '<new>'
```

It resolves the identifier (`users/lookup`), requests the code through the signed-out web
endpoint and falls back to the mobile one when that is refused, verifies the code, then
writes the new password through the challenge endpoint with a real
`#PWD_INSTAGRAM:4:` envelope. When the app-side recovery screens answer with a live
session instead of a challenge, the session is saved and `insta login` is not needed.

`--web`, `--app` and `--caa` force a transport. Failures name the next step:
`no users found`, `rate limited`, `invalid code`, `password refused`.

After a successful login the CLI runs `insta map` automatically (`--no-map` to skip):

```
CAPABILITY   STATUS   MS   DETAIL
account      ✓ ok     210  ok
profile      ✓ ok     240  ok
timeline     ✓ ok     480  12 item(s)
explore      ✓ ok     430  10 item(s)
…
insights     · n/a     90  only for creator/business accounts
```

```bash
insta map              # last report
insta map --refresh    # probe again
insta map --json       # machine readable
```

Saved to `~/.config/instagram-cli/capabilities.json`. `map` is read-only: it asks each
endpoint group for one page and records what answered, what refused and how fast.

The session lives at `~/.config/instagram-cli/session.json` with mode `0600` and
includes the cookie jar and device fingerprint, so later runs look like the same phone.

| command | does |
|---|---|
| `insta login [-u <user\|email>] [-p <pass>]` | browser login with autofill when chrome exists |
| `insta login --browser [--keep-open]` | force the browser route |
| `insta login --api` | force the API/web endpoint, no browser |
| `insta login --caa [--sms]` | force the Android app login flow (handles 2FA) |
| `insta login --routes` | run every login route and print what each one answered |
| `insta totp [--secret <base32>]` | authenticator codes, and save a secret for automatic 2FA |
| `insta recover [query] [--code] [--password] [--link]` | forgot-password flow, end to end |
| `insta recover --lookup <email\|phone\|user>` | resolve an identifier to a username and its reset channels |
| `insta login --attach [--port 9222]` | reuse a Chrome already in debug mode |
| `insta login --sessionid <id>` | cookie login from one value |
| `insta login --cookies <header>` | cookie login from a pasted header |
| `insta login -u <user> [-p <pass>]` | password + 2FA login |
| `insta verify -u <user> [-c <code>]` | finish a checkpoint challenge |
| `insta map [--refresh]` | endpoint capability report |
| `insta logout` | server logout + delete the local session |
| `insta whoami` | session file and age |
| `insta me` | profile as Instagram reports it |
| `insta status` | followers, unread DMs, requests, active stories |

## Command reference

Every command supports `--json` (machine output) and `--dry-run` (change nothing).
Both flags work before or after the subcommand.

```
insta menu | login | verify | logout | whoami | me | status | map | doctor | unlock | safety | trace | totp | update
insta recover [query] [--lookup] [--code <code>] [--password <pass>] [--link <url>]
insta config show | set <key=value> | reset | path

insta post photo|video|reel|album|story|delete|edit|repost
insta like | unlike | save | unsave
insta comment write|list|reply|delete
insta likers <media> | insta info <media> | insta saved

insta follow | unfollow | bulk follow|unfollow | followers | following
insta fans | ghosts | people search|info | requests | mute | unmute

insta dm send|inbox|thread|search|reply|seen|react|unsend|mute|unmute|group|pending|approve

insta feed | explore | tag <hashtag> | posts <user>
insta reels [tray] | reels watch
insta stories list <user> | stories view [users...]

insta download <media...> | download user <user> | download saved | download url <url>
insta schedule photo|video|reel|album|story | list | remove | run
insta auto reply|dm|welcome|unfollow|engage|run|state
insta insights | top
```

`<media>` accepts a numeric pk, a shortcode, or any `instagram.com/p|reel|tv/...` URL.

## Publishing

```bash
insta post photo shot.jpg -c "caption" -u alice,bob
insta post video clip.mp4 -c "caption" --cover frame.jpg
insta post reel clip.mp4 -c "caption" --audio "track name" [--mute-audio]
insta post album a.jpg b.jpg c.mp4 -c "carousel"
insta post story story.jpg [--close-friends] [--to alice,bob]
insta post edit <media> -c "rewritten caption"
insta post delete <media>
insta post repost <media> [-c "caption"] [--no-credit] [--as-reel]
```

Enforced before upload: photo ≤ 8MB, feed video ≤ 60s, reel ≤ 180s, video ≤ 1GB,
album 2–10 items. Non-JPEG images and non-MP4 videos are converted with ffmpeg. A
missing cover is extracted at the 1s mark.

**Music.** `--audio "query"` searches Instagram's music catalog and attaches the first
match to the reel's configure call (`music_params`). If nothing matches, the reel posts
without music and prints the track it was looking for — never a silent drop.

**Location.** `-l "place"` resolves through Instagram's location search, falling back to
posting without a tag (with a warning) when nothing matches.

**Tags.** `-u alice,bob` resolves usernames to ids and spreads them across the frame.

## Feed, reels, stories

```bash
insta feed --limit 15 [--like]
insta explore --limit 10
insta tag streetphotography [--recent]
insta posts someuser --limit 10
insta reels                              # tray: accounts with unseen reels
insta reels watch --count 20 --like-chance 0.1 --dwell 3000-9000 [--user a,b]
insta stories list someuser
insta stories view [--all] [users...]
insta info <media>
```

`reels watch` dwells a random 3–9s per reel, marks each seen, and likes at the given
probability. That is what a view is from the API's side.

## Engagement

```bash
insta like <media...> | insta unlike <media...>
insta save <media...> | insta unsave <media...>
insta comment write <media> -t "text"
insta comment list <media> --limit 50
insta comment reply <media> <commentId> -t "text"
insta comment delete <media> <commentIds...>
insta likers <media> --limit 50
insta saved --limit 20
```

## Direct messages

```bash
insta dm inbox --limit 20
insta dm thread alice --limit 30
insta dm send alice -t "hey"
insta dm send alice -f photo.jpg
insta dm send alice --post <media> --reel <media> --profile someuser
insta dm reply alice -t "on it"
insta dm search "invoice"                # across all threads
insta dm seen alice [--item <id>]
insta dm react alice <itemId> -e 🔥
insta dm unsend alice <itemId>
insta dm mute alice | insta dm unmute alice
insta dm group alice bob carol --title "project"
insta dm pending | insta dm approve <threadId...>
```

Targets are a username, a user pk, or a thread id. Text, photo, video, post share, reel
share and profile share work in a single send call.

## Follow / unfollow

```bash
insta follow alice bob
insta unfollow carol
insta bulk follow targets.txt --limit 50
insta bulk unfollow lost.txt --limit 50
insta followers --limit 200 [--of someone]
insta following --limit 200 [--of someone]
insta fans                        # follow you, you don't follow back
insta ghosts                      # you follow, they don't follow back
insta people search "street photographer"
insta people info someuser
insta requests [--approve] [--deny]
insta mute someuser [--posts-only|--stories-only]
insta unmute someuser
```

Bulk files: one username per line, `#` comments and blanks ignored. Every follow is
stamped in `follow-log.json`, which `auto unfollow` uses — it never guesses.

## Downloads

```bash
insta download <media...> -o ./media
insta download user someuser --limit 30 -o ./archive
insta download saved --limit 20
insta download url "https://.../file.mp4"
```

Each post saves its media plus a `.txt` with author, url, counts, timestamp and caption.
Carousels download every slide.

## Scheduling

```bash
insta schedule reel intro.mp4 -c "launch day" --at "2026-12-12 18:30"
insta schedule video promo.mp4 -c "offer" --at "2026-12-13 09:00" --repeat 1d
insta schedule photo teaser.jpg -c "soon" --at "2026-12-12 20:00"
insta schedule story teaser.jpg --close-friends --at "2026-12-12 21:00"
insta schedule list [--all]
insta schedule remove <id>
insta schedule run --poll 30
```

`--repeat` takes `30m`, `6h`, `1d`. Failed jobs retry twice then stop. Daemon under
`nohup` or `tmux`:

```bash
nohup insta schedule run --poll 30 >~/.config/instagram-cli/scheduler.log 2>&1 &
```

## Automation

```bash
insta auto reply -k "price,link" -r "sent you a DM" -r "check requests" --max 10
insta auto dm leads.txt -t "saw your reel — open to a collab?" --limit 20
insta auto welcome -t "thanks for following" --max 15
insta auto unfollow --days 3 --limit 30
insta auto engage streetphotography --count 15 -c "clean shot" --no-like
insta auto state
```

`auto reply` answers each incoming message once and remembers item ids in
`auto-state.json`. `auto welcome` diffs the follower list against the last snapshot.
`auto unfollow` only touches accounts this CLI followed, older than `--days`.

### Autopilot — everything at once, continuously

```bash
insta auto run \
  -k "price,link,shipping" -r "sent you the details" -r "check requests" \
  --engage streetphotography,portrait \
  --comment "clean frame" \
  --reels-count 12 --like-chance 0.15 \
  --unfollow-days 3
```

Each loop runs on its own cadence, in one process: replies every `--interval` seconds,
welcome DM every 15m, hashtag engagement every 30m, story viewing every 20m, reels
watching every 45m, unfollow sweep every 6h. A failing loop backs off exponentially and
the others keep running — no single error parks the daemon. `--once` runs every due loop
once and exits (good for cron/Termux:Boot). `--no-stories` / `--no-reels` drop loops.

Cadence and limits live in config, so a bare `insta auto run` picks them up:

```bash
insta config set auto.replies='["sent you the details","check requests"]'
insta config set auto.keywords='["price","link"]'
insta config set auto.engageTags='["streetphotography"]'
insta config set auto.welcomeMessage="thanks for following"
insta config set auto.reelsCount=12
insta config set auto.unfollowDays=3
insta auto run
```

## Reporting

```bash
insta insights --limit 12
insta top --by plays
insta --json insights --limit 30 | jq '.totals, .bestPost'
```

## Surviving blocks

Instagram pushes back in six ways. All of them are handled inside `withClient`, so no
command has to think about them.

| pushback | what happens |
|---|---|
| `429` / "wait a few minutes" | cooldown is written to `resilience.json`, the command sleeps it out, the proxy rotates, the class gap widens |
| `login_required` / dead session | silent re-authentication, then the original call retries |
| `challenge_required` / checkpoint | challenge solver picks email or sms, sends the code, verifies it |
| `feedback_required` / `spam` / `sentry_block` | the action is flagged, not the session: short cooldown, proxy rotation, pacing widens, retry |
| `media_needs_reupload` / 5xx / network reset | bounded retry with exponential backoff, then the upload is redone |
| captcha | reported cleanly instead of looping — clear it in the app or relog in with `--browser` |

```bash
insta doctor            # session, cooldown, proxy, device, pacing, endpoint map
insta doctor --probe    # one live read request to prove the session
insta doctor --reset    # wipe cooldowns and rate hits
insta unlock            # clear a checkpoint: picks email/sms automatically
insta unlock --code 123456
insta unlock --review   # answer "this was me"
insta safety            # current keep-alive ledger + learned pacing gaps
insta safety --reset-pacing   # forget learned gaps, keep the cooldown ledger
```

**Cooldowns are persistent.** A 429 writes a timestamp to disk, so a daemon restart
after a block waits instead of hammering. Repeated hits inside an hour scale the pause
(`cooldownMinutes × hits`, capped by `maxCooldownMinutes`).

**Proxy pool.** Add several routes and the client rotates on the first block:

```bash
insta safety --proxy "socks5://1.2.3.4:1080,socks5://5.6.7.8:1080"
```

`insta safety --no-rotate` pins one route. With no pool, `config.proxy` is used.

**Write budget.** Hard cap on write actions per hour, for accounts on a short leash:

```bash
insta safety --budget 40
```

**Device identity is remembered.** `~/.config/instagram-cli/devices.json` keeps the
device string, id, uuid, phone id, ad id and build per account, and every login reuses
them. A session that looks like the same phone gets challenged far less than one that
looks brand new.

**Silent re-auth.** a password login stores the credentials in the session file
(mode `0600`) so a dead session re-authenticates and the command continues. With cookie-only login,
session loss still says `run: insta login`.

```bash
insta login -u you@mail.com -p 'secret'
insta safety --retries 5 --cooldown 5 --max-cooldown 30
```

## Reverse-engineered request map

Every call is recorded at the one seam the library has — `request.send` — so the client
can show exactly what it asks Instagram for, and what came back.

```bash
insta trace                     # endpoint map: method, route, class, calls, failures, latency
insta trace --recent 20         # plus the newest 20 calls
insta trace --recent 20 --errors  # only the calls that failed
insta trace --clear             # wipe the map and the learned pacing
```

Ids and tokens are normalised (`/api/v1/media/:id/like`), only key names are stored, never
values, so the trace is safe to paste anywhere. See
[`docs/REVERSE.md`](docs/REVERSE.md) for the full call surface: signing, headers, state
adoption and the failure taxonomy.

## Adaptive pacing

Instagram never publishes its limits, so the client learns them from its own answers.
Every request belongs to a class — `read`, `write`, `dm`, `upload`, `login` — and waits at
least that class's gap before it leaves the phone.

- a `429`, `feedback_required` or `spam` widens the class gap by 1.8× (capped at 15 min)
- each clean answer narrows it by 4%, never below the floor
- the write floor follows `delays.max`, so `insta config set delays.max 9000` slows the
  transport itself, not just the command that called `pace()`
- gaps persist in `pacing.json`, so autopilot, the scheduler and a restarted shell inherit
  what the last run learned

```bash
insta safety                     # learned gaps per class, with hit counts
insta safety --no-pacing         # disable adaptive spacing
insta config set delays.max 9000 # raise the write floor
```

## Configuration

Config is JSON at `~/.config/instagram-cli/config.json`, merged over defaults:

```json
{
  "delays": { "min": 1500, "max": 4500, "jitter": 0.35 },
  "limits": { "bulkFollow": 100, "bulkUnfollow": 100, "bulkDm": 50, "feedScan": 30 },
  "location": { "lat": 0, "lng": 0 },
  "proxy": "",
  "locale": "en_US"
}
```

```bash
insta config show
insta config set delays.min=3000
insta config set delays.max=9000
insta config set limits.bulkFollow=40
insta config reset
```

Environment: `INSTA_CONFIG_DIR` moves the whole state directory, `INSTA_PASSWORD`
skips the login prompt, `NO_COLOR` disables ANSI, `DEBUG=1` prints stack traces.

## How it works

```
bin/insta.js      entry point, global flags
src/cli.js        command tree (40 commands, 13 groups)
src/client.js     login (browser/cookie/password), 2FA, checkpoint, session
src/browser.js    chrome discovery, CDP cookie capture, sessionid resolution
src/capability.js endpoint probe used by `insta map` and after login
src/publish.js    photo/video/reel/album/story, ffmpeg, music attach
src/actions.js    like, save, comment, delete, edit, repost
src/social.js     follow/unfollow/bulk, follower diffs, requests
src/dm.js         inbox, threads, send, search, reactions
src/feed.js       timeline, explore, hashtags, reels watch, stories
src/download.js   media asset downloads
src/schedule.js   queue, retries, daemon
src/auto.js       reply, welcome, bulk DM, unfollow, autopilot
src/report.js     status, insights, top posts
src/ui.js         numbered menu, prompts, hands off to real commands
src/resilience.js retries, cooldowns, proxy pool, challenge solver, device identity
src/pacing.js     learned per-class request spacing
src/trace.js      request recorder, endpoint map, `insta trace`
src/caa.js        the Android (CAA/Bloks) login flow and its HTTP/2 transport
src/totp.js       authenticator-app codes
src/compat.js     current app version, bloks id, Chrome UA, modern device list
src/update.js     `insta update`: pull and install from github
src/config.js     paths, config, session files
src/util.js       pacing, id decoding, tables, colours
```

Every request is recorded at the library's single `request.send` seam (`src/trace.js`) and
spaced by the learned gap for its class (`src/pacing.js`) before it leaves the phone.
On top of that, every write goes through a randomised delay window from `config.delays`.
Bulk commands add their own cap. Errors from the library are classified once in
`src/resilience.js` and mapped to actionable behaviour: a 429 writes a persistent cooldown
and rotates the proxy, a flagged action eases off without failing the session, a dead
session re-authenticates silently, a challenge is solved with the code Instagram sent.
`--json` prints one JSON document per invocation; `--dry-run` resolves targets and prints
the plan without touching the account.

## Tests

```bash
npm test
```

Offline suite: shortcode↔pk decoding, ffmpeg mp4/cover/duration path, reel publish
injection (`product_type=reels`, `music_params`), story audience handling, cookie→client
state conversion, session file round-trip through disk, browser cookie parsing,
`enc_password` envelope, web-login guards, autopilot defaults, error classification,
cooldown scaling, guarded retries, challenge solving, proxy rotation, write budget,
device reuse, pacing, dry-run guards, config nesting. No account and no browser needed. CI runs the same suite on Node 20/22.

## Limits and honest notes

- Private mobile API, not the Graph API. Instagram changes shapes; the library tracks
  it, and anything built on top is best-effort by nature.
- Music attach uses the reel configure call. If a specific track is rejected, the reel
  posts without music and says so.
- Poll/story-question results, live, ads and shopping are not exposed by the library and
  are not in this CLI.
- Bulk actions are the fastest way to get an account limited. Keep runs small, keep the
  delay window wide, one account per session file.
- Nothing here is endorsed by Instagram. You are responsible for the account you point
  it at.

See [docs/GUIDES.md](docs/GUIDES.md) for workflows: creator posting routine, repost
pipeline, DM funnel, scheduler on a phone, bulk follow hygiene, growth loop, archiving,
reporting and a troubleshooting table.

## License

MIT — see [LICENSE](LICENSE).
