# Guides

Recipes that use the whole toolchain. Each one is copy-paste runnable.

## 0. No flags, just numbers

```bash
insta
```

That is the whole interface. Pick a number, answer two or three prompts, the command
runs. `0` backs out one level, `q` at the top quits. Every menu entry maps to a real
command, so anything you learn in the menu you can script later.

Typical minute:

```
> 2        Post
  > 1      reel
  file path: clips/launch.mp4
  caption: new drop
  music to attach: phonk
```

```
> 5        Direct messages
  > 1      inbox
```

```
> 9        Automation
  > 2      welcome new followers
  message: thanks for following
```

### The / palette

Forgot which number something is? Type `/` at any prompt and every command is listed
with what it does:

```
insta › /
```

```
COMMAND        WHAT IT DOES
/login         log in and save the session (browser, cookies or password)
/post reel     publish a reel
/auto run      continuous autopilot: reply, welcome, engage, view, watch, unfollow
/trace         reverse-engineered request map
...
```

Type the command straight, with or without the slash — arguments work exactly as they
do in a script:

```
insta › /post reel ./clips/launch.mp4 -c "new drop"
insta › status
insta › /doctor
```

Tab completes after `/`. A typo gets a suggestion: `/sttus` → `did you mean /status?`.
`/help` reprints the list, `/exit` leaves, and `/menu` returns to the numbers.

`insta menu` is the same thing if you want to be explicit. Everything below is the
flag form, for scripts and cron.

## 1. First run

```bash
curl -fsSL https://raw.githubusercontent.com/Kae1en/instagram-cli/main/install.sh | sh
insta login -u YOURNAME
insta status
```

No clone is needed. The direct npm alternative is:

```bash
npm install --global https://github.com/Kae1en/instagram-cli/archive/refs/heads/main.tar.gz
```

After that, updating is the same idea — straight from GitHub, no git:

```bash
insta update --check    # what main has vs what is installed
insta update            # download and install main
```

`insta login` prompts for the password, handles 2FA, and writes
`~/.config/instagram-cli/session.json` with mode `0600`. If Instagram throws a
checkpoint instead:

```bash
# approve the login in the app, then:
insta verify -u YOURNAME
```

**On 2FA.** Instagram first asks for a code. If the account uses an authenticator app,
save the secret once and the CLI answers for you:

```bash
insta totp --secret JBSWY3DPEHPK3PXP   # base32, from the authenticator's export/setup
insta login -u YOURNAME
```

**When the password route is refused.** Modern accounts get "your version of Instagram
is out of date" on the old endpoint. The CLI announces a current app and switches to the
app's own login flow automatically; force it when you want:

```bash
insta login --caa -u YOURNAME            # app flow: device identity, attestation, encryption
insta login --caa --sms -u YOURNAME      # ask for the 2FA code by SMS instead
insta login --sessionid <sessionid>      # no password at all — copy the cookie once
```

Check what the account looks like from the API side before you build on it:

```bash
insta me
insta status
insta map
```

## 1b. Browser login (recommended)

Password login through the API is the path that gets flagged. Browser login is not:
Instagram sees a normal web session, and the CLI only picks up the cookies afterwards.

```bash
# termux
pkg install chromium
# desktop: any chrome/chromium/brave/edge works, or set CHROME_PATH

# fully automatic: handle or email + password, nothing to type in the window
insta login --browser -u you@mail.com -p 'secret'

# or let it prompt for the password
insta login --browser -u yourname
```

What happens:

1. The CLI starts a private Chrome profile at `~/.config/instagram-cli/browser-profile`
   with a debug port on `127.0.0.1` only.
2. A window opens on Instagram's login page. If the form sits behind a modal, the CLI
   clicks through to it.
3. The handle or email goes into the username field, the password into the password
   field, and the form is submitted. Both identifier kinds work — this is the web login,
   not the mobile one.
4. If Instagram asks for 2FA, the CLI spots the code field, asks in the terminal, and
   types the code in. If it throws a checkpoint, the window stays open, you clear it
   there, and the CLI keeps polling.
5. Every 1.5s the CLI checks the cookie jar over CDP for `sessionid` + `ds_user_id`.
6. On capture it reads `sessionid`, `ds_user_id`, `csrftoken`, `mid`, `ig_did`, `rur`,
   writes them into the client state, verifies with `current_user`, saves the session,
   and closes the browser (unless `--keep-open`).
7. `insta map` runs automatically and prints which endpoint groups answered.

Password sources, in order: `-p`, `$INSTA_PASSWORD`, hidden prompt. With `--attach` on a
browser that is already logged in, no password is needed at all.

No Chrome installed? The command says so and falls back to the web login endpoint with
the same credentials — same cookies, no window.

Leaving the browser open for another account swap:

```bash
insta login --browser --keep-open
```

Already have Chrome running with debugging?

```bash
google-chrome --remote-debugging-port=9222
insta login --attach --port 9222
```

No browser automation at all:

```bash
insta login --sessionid "$(pbpaste)"     # one value, csrf + user id resolved for you
insta login --cookies "sessionid=...; csrftoken=...; ds_user_id=..."
```

Plain password login, no browser. An email identifier is routed to the web endpoint
automatically; a handle goes to the mobile endpoint and falls back to web if the handle
is rejected:

```bash
insta login -u you@mail.com
insta login -u yourname
```

The sessionid route fetches the homepage to grab `csrftoken` and calls the web
`current_user` endpoint to learn the numeric id — one cookie, three pieces of state.

### What `insta map` tells you

```
CAPABILITY      STATUS    MS   DETAIL
account         ✓ ok      180  ok
profile         ✓ ok      220  ok
relationship    ✓ ok      190  ok
timeline        ✓ ok      510  12 item(s)
explore         ✓ ok      470  10 item(s)
hashtag         ✓ ok      600  20 item(s)
followers       ✓ ok      380  50 item(s)
inbox           ✓ ok      430  18 item(s)
dm requests     ✓ ok      390  0 item(s)
stories tray    ✓ ok      360  9 item(s)
reels           ✓ ok      540  6 item(s)
music           ✓ ok      410  10 item(s)
location        ✓ ok      350  ok
insights        · n/a     120  only for creator/business accounts
```

`blocked` means the endpoint refused for this account (usually creator-only data).
`n/a` means optional data the account type does not expose. The report is written to
`~/.config/instagram-cli/capabilities.json`, so scripts can check it before running:

```bash
insta --json map | jq -r '.results[] | select(.status != "ok") | .capability'
```

## 2. Creator posting routine

```bash
# today's reel, with music attached from instagram's catalog
insta post reel clips/launch.mp4 \
  -c "new drop — link in bio" \
  --audio "phonk" \
  --cover frames/launch.jpg

# carousel of stills
insta post album shots/01.jpg shots/02.jpg shots/03.jpg -c "three frames"

# story to close friends first, then public
insta post story stories/teaser.jpg --close-friends
insta post story stories/teaser.jpg

# fix a caption after the fact
insta post edit https://www.instagram.com/reel/XXXX/ -c "rebuilt caption"
```

Reels are capped at 180s, feed video at 60s, photos at 8MB. Anything not MP4 or JPEG
is converted with ffmpeg automatically.

## 3. Repost pipeline

```bash
# one post, credit added to the caption
insta post repost https://www.instagram.com/p/XXXX/ -c "via @someone"

# same, but publish the video as a reel
insta post repost https://www.instagram.com/reel/XXXX/ --as-reel

# strip the credit
insta post repost XXXX --no-credit
```

Repost = download the source asset, re-upload it on your account. Carousels stay
carousels. The private API has no native repost endpoint, this is the honest version.

## 4. DM funnel

```bash
# answer keyword DMs, three templates rotated, max 10 per pass
insta auto reply \
  -k "price,link,shipping" \
  -r "sent you the details just now" \
  -r "check requests, sent it over" \
  --max 10

# bulk outreach from a file
insta auto dm leads.txt -t "saw your reel — open to a collab?" --limit 20

# welcome new followers
insta auto welcome -t "thanks for following — new drop friday" --max 15

# everything at once, continuously
insta auto run \
  -k "price,link" -r "sent you the details" \
  --engage streetphotography --comment "clean frame" \
  --reels-count 12 --like-chance 0.15 \
  --unfollow-days 3
```

`auto run` is one daemon running every loop on its own cadence:

| loop | default cadence | what it does |
|---|---|---|
| reply | `--interval` (60s) | keyword-matched replies to new DMs |
| welcome | 15m | DM to new followers, diffed against the last snapshot |
| engage | 30m | like (+ optional comment) on a rotating hashtag |
| stories | 20m | view the tray |
| reels | 45m | watch N reels, dwell, like at `--like-chance` |
| unfollow | 6h | drop follows older than `--unfollow-days` |

A failing loop backs off (`min(every * 2^n, 30m)`) and the rest keep going. `--once`
runs every due loop once and exits — cron and Termux:Boot friendly.

`auto reply` remembers each answered message id in `auto-state.json`, so restarting
the daemon never double-replies. `auto welcome` diffs your follower list against the
previous snapshot.

Everything is config-driven, so a bare `insta auto run` works:

```bash
insta config set auto.replies='["sent you the details","check requests"]'
insta config set auto.keywords='["price","link"]'
insta config set auto.engageTags='["streetphotography"]'
insta config set auto.engageComment="clean frame"
insta config set auto.welcomeMessage="thanks for following"
insta config set auto.reelsCount=12
insta config set auto.unfollowDays=3
insta auto run
```

## 5. Scheduler on a phone (Termux)

```bash
mkdir -p ~/.config/instagram-cli
nohup insta schedule run --poll 30 \
  >~/.config/instagram-cli/scheduler.log 2>&1 &

# queue a week of posts
insta schedule reel monday.mp4   -c "monday drop" --at "2026-12-14 09:00"
insta schedule reel tuesday.mp4  -c "tuesday drop" --at "2026-12-15 09:00"
insta schedule story teaser.jpg  -c ""            --at "2026-12-15 12:00"
insta schedule list
```

Repeat jobs: `--repeat 6h`, `--repeat 1d`. Failed jobs retry twice, then sit marked
`failed` in `schedule list --all`. Survive a reboot with Termux:Boot running the
nohup line above.

## 6. Bulk follow hygiene

```bash
# stage the list first, dry run
head -50 prospects.txt > batch.txt
insta -n bulk follow batch.txt --limit 50

# real run, small and slow
insta config set delays.min=4000
insta config set delays.max=11000
insta bulk follow batch.txt --limit 30

# who is dead weight 3 days later
insta auto unfollow --days 3 --limit 30
```

Every follow this CLI performs is stamped in `follow-log.json`. `auto unfollow` reads
that log, so it only ever drops accounts you followed through the tool, and only after
the age you set. It never guesses.

## 7. Growth loop

```bash
# view the tray stories once a day
insta stories view --limit 25

# watch 20 reels, like 10% of them
insta reels watch --count 20 --like-chance 0.1 --dwell 3000-8000

# engage a niche hashtag
insta auto engage streetphotography --count 15 -c "clean frame" --no-like

# find out who is worth following back
insta fans --limit 300
insta ghosts --limit 300
```

## 8. Archive an account

```bash
insta download user someaccount --limit 100 -o archive/someaccount
insta download saved --limit 50 -o archive/saved
```

Each post lands as `user_shortcode.mp4` / `.jpg` plus a `.txt` with author, url,
counts, timestamp and caption. Carousels download every slide.

## 9. Reporting

```bash
insta insights --limit 20
insta top --by plays
insta status
```

`insights` gives followers, window totals, average engagement rate and the best post
in the window. `--json` on any of these pipes clean data into another script:

```bash
insta --json insights --limit 30 | jq '.totals, .bestPost'
```

## 9b. When the account gets blocked

Six pushbacks, six answers, all automatic:

```bash
insta doctor                 # what state the account is in
insta doctor --probe         # prove the session still answers
insta unlock                 # checkpoint: code goes to email, then typed in
insta unlock --review        # "this was me" — clears delta login reviews
insta doctor --reset         # drop the cooldown ledger after a bad hour
insta trace --recent 20 --errors   # exactly which calls were refused, and why
```

**Rate limited.** A 429 writes a cooldown to `resilience.json` and the command waits it
out instead of failing. Repeated hits inside the hour multiply the pause. To soften the
whole account:

```bash
insta safety --cooldown 15 --max-cooldown 90
insta safety --budget 30          # 30 writes/hour, hard cap
insta config set delays.min=4000
insta config set delays.max=12000
```

**Flagged action** (`feedback_required`, `spam`, `sentry_block`). The action is refused,
the session is fine. The client cools down briefly, rotates the proxy and widens that
endpoint class's gap, then continues. Check what the client learned:

```bash
insta safety                      # gaps per class, hit counts
insta trace --recent 20 --errors  # the refused call and its status
insta safety --reset-pacing       # forget learned gaps, keep cooldowns
```

**Pacing that learns.** Every class — read, write, dm, upload, login — keeps its own gap.
A refusal widens it by 1.8×; clean answers narrow it 4% at a time back to the floor. The
write and dm floors follow `delays.max`, so raising that setting slows the transport, not
just one command:

```bash
insta config set delays.max 9000
```

**Proxy pool.** Rotate routes on the first block:

```bash
insta safety --proxy "socks5://1.2.3.4:1080,socks5://5.6.7.8:1080"
insta safety --no-rotate          # back to a single pinned route
insta safety                      # see which route is live
```

**Challenge in the middle of a batch.** `autoChallenge` is on by default: the client
calls the challenge API, picks email or sms, asks for the code in the terminal, verifies
it, and the batch continues. Turn it off when you would rather handle it by hand:

```bash
insta safety --no-auto-challenge
insta unlock
```

**Session dies mid-run.** Password logins remember credentials automatically:

```bash
insta login -u you@mail.com -p 'secret'
```

Cookie-only sessions still ask you to log in again. The password is stored in `session.json` at mode `0600` in plain text, so only use it on a device
you control.

**A bad hour, then back to normal.** `insta doctor --reset` clears cooldowns and rate
hits; the ledger starts clean.

**Bulk work that must not get flagged.** Keep runs small, spread them, and check the
ledger between them:

```bash
insta safety --budget 25
insta bulk follow batch1.txt --limit 20
insta doctor
```

## 10. Troubleshooting

| symptom | cause | fix |
|---|---|---|
| `not logged in` | no session file | `insta login -u USER` |
| `session expired` | cookies stale | `insta login -u USER` |
| `checkpoint required` | new device/location | approve in app, `insta verify -u USER` |
| `rate limited by instagram` | too fast | `insta config set delays.min=4000` / `delays.max=12000` |
| `instagram 400: media_needs_reupload` | transcode race | retry; larger videos need more time |
| `ffmpeg required` | missing binary | `pkg install ffmpeg` (Termux) / `apt install ffmpeg` |
| `no track matched` | music search empty | try artist + title, or title only |
| reel rejected | too long / wrong codec | ≤180s, H.264 MP4; CLI converts on import |
| `no thread with X` | never messaged | send once with `insta dm send X -t hi` |
| scheduler silent | daemon dead | check `~/.config/instagram-cli/scheduler.log` |
| `no chrome/chromium found` | no browser binary | `pkg install chromium`, set `CHROME_PATH`, or ignore it — login falls back to the web endpoint |
| browser login times out | window closed / wrong account | retry; cookies are polled for 5 minutes |
| `nothing listening on 127.0.0.1:9222` | chrome not in debug mode | start it with `--remote-debugging-port=9222` |
| `sessionid rejected` | cookie expired or wrong account | grab a fresh sessionid from devtools |
| map shows `blocked` everywhere | session dead | `insta login --browser` again |
| `challenge required` | instagram threw a checkpoint | `insta unlock`, or approve in the app and retry |
| `rate limited` and it will not clear | cooldown ledger | `insta doctor` then `insta doctor --reset` |
| `session expired` mid-run | cookies died | password logins re-auth automatically; cookie logins need `insta login` |
| everything blocked at once | IP is burnt | `insta safety --proxy "socks5://a:1080,socks5://b:1080"` |
| `cooldown ... left` | a 429 was recorded | let it run, or `insta doctor --reset` |
| `challenge is a captcha` | solver cannot type an image | `insta login --browser`, clear it in the window |
| `instagram rejected the login` | password route refused, no browser | `insta login --sessionid <id>` (copy the cookie from the app/browser) |
| `the password is wrong` on a password you know | handle/email mismatch, or the account needs a human login | try `--browser`, then `--sessionid` |
| `instagram wants the app login flow` | the legacy endpoint is closed for this account | wait for the CAA flow to finish, or rerun with `login --caa` |
| 2FA asked every time | no authenticator secret saved, or TOTP drift | `insta totp --secret <base32>`; codes are 6 digits, 30s |
| `instagram flagged this action` | spam/feedback block, session alive | let the cooldown run; `insta safety` shows the widened gap |
| everything suddenly slow | pacing learned a block | `insta safety` then `insta safety --reset-pacing` |
| need to know what the client calls | — | `insta trace`, `insta trace --recent 20 --errors` |

Debug a crash with the stack:

```bash
DEBUG=1 insta status
```

## 11. Where everything lives

```
~/.config/instagram-cli/
├── session.json     saved cookies + device fingerprint (0600)
├── config.json      delays, limits, automation templates, proxy
├── schedule.json    queued jobs
├── follow-log.json  every follow this tool made, timestamped
├── auto-state.json  answered message ids, follower snapshot
├── capabilities.json  last `insta map` report
├── resilience.json    cooldowns, rate hits, proxy index, challenge history
├── pacing.json        learned request gap per endpoint class
├── trace.json         last 400 calls: shape, status, latency (no values)
├── routes.json        aggregated endpoint map that `insta trace` prints
├── devices.json       device fingerprint per account, reused on every login
├── browser-profile/   private chrome profile used by `login --browser`
├── downloads/       default download target
├── tmp/             ffmpeg conversions and cover frames
└── scheduler.log    when you run the daemon with nohup
```

The directory can be moved with `INSTA_CONFIG_DIR=/some/path insta ...`.
