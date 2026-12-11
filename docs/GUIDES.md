# Guides

Recipes that use the whole toolchain. Each one is copy-paste runnable.

## 1. First run

```bash
git clone https://github.com/Kae1en/instagram-cli.git
cd instagram-cli
npm install
npm link
insta login -u YOURNAME
insta status
```

`insta login` prompts for the password, handles 2FA, and writes
`~/.config/instagram-cli/session.json` with mode `0600`. If Instagram throws a
checkpoint instead:

```bash
# approve the login in the app, then:
insta verify -u YOURNAME
```

Check what the account looks like from the API side before you build on it:

```bash
insta me
insta status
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

# everything on a timer
insta auto run --interval 90
```

`auto reply` remembers each answered message id in `auto-state.json`, so restarting
the daemon never double-replies. `auto welcome` diffs your follower list against the
previous snapshot.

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
├── downloads/       default download target
├── tmp/             ffmpeg conversions and cover frames
└── scheduler.log    when you run the daemon with nohup
```

The directory can be moved with `INSTA_CONFIG_DIR=/some/path insta ...`.
