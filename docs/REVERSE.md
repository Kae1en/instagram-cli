# The call surface, reversed

`insta` does not talk to Instagram directly — it drives
[`instagram-private-api`](https://www.npmjs.com/package/instagram-private-api) and wraps the
one function every request passes through. This document is the map of that surface: what
each call looks like on the wire, how it is signed, what the client does with the answer,
and how the keep-alive layers act on it.

Verify anything here against your own account:

```bash
insta trace                      # endpoint map
insta trace --recent 20          # newest calls with status and latency
insta trace --recent 20 --errors # only the failures
```

The raw records live in `~/.config/instagram-cli/trace.json` (last 400 calls) and
`routes.json` (aggregated map). Only key names are stored, never values.

## The pipeline

```
command  ->  repository method (ig.media.like, ig.feed.timeline, ...)
         ->  Request.send(options)
              merge defaults: baseUrl https://i.instagram.com/, jar, gzip, proxy,
                              strictSSL false, resolveWithFullResponse true
              pacing.wait(class)          <- our adaptive gap, before the bytes move
              request-promise (optionally through the proxy pool)
              state.updateState(response) <- adopts rotated auth material
              trace.record(event)         <- our record of shape + answer
              handleResponseError         <- library error classes
```

Every command therefore inherits pacing and tracing, including calls made deep inside
autopilot loops that never touch `withClient` themselves.

## Signing

Two mechanisms, both handled by the library:

- **signed body** — `Request.sign()` takes the JSON body, HMAC-SHA256s it with
  `state.signatureKey`, and posts
  `{ ig_sig_key_version: state.signatureVersion, signed_body: "<hmac>.<json>" }`.
- **user breadcrumb** — `Request.userBreadcrumb(size)` HMACs
  `"<size> <term> <textChangeEventCount> <now>"` with `state.userBreadcrumbKey` and sends
  `<base64(hmac)>\n<base64(data)>\n`. It rides along on typing/feed calls.

`trace` shows the shape (`signed_body`, `ig_sig_key_version`, and the keys inside the JSON)
without ever storing the payload or the signature.

## Header set

`Request.getDefaultHeaders()` builds these per call. The ones that matter for identity:

| header | state field | note |
|---|---|---|
| `User-Agent` | `appUserAgent` | built from the app version + device string |
| `X-IG-App-ID` | `fbAnalyticsApplicationId` | the app identity used for auth |
| `X-IG-Device-ID` | `uuid` | reused per account from `devices.json` |
| `X-IG-Android-ID` | `deviceId` | reused per account from `devices.json` |
| `X-MID` | cookie `mid` | machine id; must match the cookie jar |
| `X-IG-WWW-Claim` | `igWWWClaim` | rotated by the server; refreshed from responses |
| `X-Pigeon-Session-Id` | `pigeonSessionId` | session tracing |
| `X-IG-Capabilities` | `capabilitiesHeader` | advertised feature set |
| `Authorization` | `authorization` | set only after the login handshake |
| `X-FB-HTTP-Engine` | constant | `Liger` |

`trace` stores a short hash of the device id, so two runs can be compared and a device
mismatch is visible as a different fingerprint.

## State adoption

The response headers rotate credentials mid-session. `Request.updateState()` copies:

| response header | state field |
|---|---|
| `x-ig-set-www-claim` | `igWWWClaim` |
| `ig-set-authorization` (unless it ends in `:`) | `authorization` |
| `ig-set-password-encryption-key-id` | `passwordEncryptionKeyId` |
| `ig-set-password-encryption-pub-key` | `passwordEncryptionPubKey` |

This is why a session that keeps hitting `429` and then re-authenticating still works: the
claim and authorization material are refreshed on the way past instead of being cached
forever.

## Failure taxonomy

The library turns HTTP answers into typed errors; `insta` classifies them once, in
`src/resilience.js`, and every command sees the same behaviour.

| library signal | class | client reaction |
|---|---|---|
| `spam: true`, `feedback_required`, `sentry_block` | `softblock` | short cooldown, proxy rotate, pacing widens, retry with backoff |
| `message: "challenge_required"`, `checkpoint_challenge_required` | `challenge` | pick contact point, send code, verify |
| `message: "login_required"`, `user_has_logged_out` | `auth` | silent re-authentication from stored credentials |
| `message: "Please wait a few minutes…"`, 429 | `rate` | persisted cooldown (`cooldownMinutes × hits`), proxy rotate |
| `message` matching `media_needs_reupload` | `upload` | exponential retry, then the media is re-sent |
| 5xx, `ECONNRESET`, `ETIMEDOUT`, `socket hang up` | `transient` | bounded exponential backoff |
| `Not authorized to view user` | `fatal` | reported as a private account, no retry |
| anything else | `fatal` | surfaced with the server message |

## Endpoint classes

Pacing treats classes differently because Instagram does. `trace` labels every route:

| class | matched routes | floor |
|---|---|---|
| `login` | `/accounts/login`, `/accounts/two_factor`, `/challenge`, `/accounts/create` | 2.5 s |
| `upload` | `/rupload_igphoto`, `/rupload_igvideo`, `/media/upload` | 3 s |
| `dm` | `/direct_v2/*`, `/direct/*`, `direct_message` | 7 s (or `delays.max`) |
| `write` | any `POST`/`PUT`/`PATCH`/`DELETE` not above — like, follow, comment, configure | 4.5 s (or `delays.max`) |
| `read` | everything else (`GET`) | 0.7 s |

## Adaptive pacing

```
on 429 / feedback_required / spam / sentry_block:
    gap = min(15 min, max(gap * 1.8, floor * 3))
    hits += 1

on any 2xx:
    gap = max(floor, gap * 0.96)
```

`gap` is persisted per class in `pacing.json` along with `lastAt`, so the next request of
that class cannot leave before `lastAt + gap`. Writes from different processes see each
other's timestamps; concurrency inside one process is serialised through a promise chain.

Two consequences worth knowing:

- `insta config set delays.max 9000` raises the `write` and `dm` floors, so every write in
  every command is spaced by at least nine seconds even if a command forgot to pace.
- A block teaches the client instead of being forgotten: the run that follows starts slow
  and only speeds up once Instagram answers cleanly again.

## Extending the map

- New endpoint class: add it to `FLOOR` in `src/pacing.js` and to `kindOf()` in
  `src/trace.js`.
- New failure shape: extend `classify()` in `src/resilience.js` and its row in the table
  above.
- Inspecting a single command: `insta trace --clear && insta status && insta trace`.

## Honest limits

- Instagram can change any of this without notice; the map reflects what the current
  library version sends.
- Nothing here creates accounts or bypasses a checkpoint that Instagram demands — a
  challenge is solved with the code Instagram sends, or cleared in the app.
- The map is a debugging and tuning surface. It is accurate, not magical: pacing lowers the
  odds of a block, it does not make an account immune.
