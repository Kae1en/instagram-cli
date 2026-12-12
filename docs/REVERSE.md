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

## Modern app identity (why the old login was refused)

The published `instagram-private-api` still announces `APP_VERSION 222.0.0.13.114`, a
2018 Chrome build and an Android 6 device sample. Instagram answers the legacy
`POST /api/v1/accounts/login/` with `needs_upgrade` ("Your version of Instagram is out
of date") for an identity like that, so a perfectly good password comes back refused.

`src/compat.js` writes current values into the library's constants module at startup —
the same effect as the `patch-package` patch upstream ships, without patching
`node_modules` on install:

| knob | value |
|---|---|
| `APP_VERSION` | `449.0.0.52.84` |
| `APP_VERSION_CODE` | `1079242191` |
| `BLOKS_VERSION_ID` | `799db3e387d7a21a19c72918b8698b6cd28a1516ade363792c100ed45a0f9f0b` |
| web user agent | Chromium 131 instead of 70 |
| device string | Android 14 (Pixel 8 / Pixel 8 Pro / S23), picked per account |

`insta doctor` reports the identity that is actually in use. A saved device fingerprint
from `devices.json` still wins over the generated one.

## The Android login flow (CAA)

`POST /api/v1/accounts/login/` is closed for modern accounts, so `insta login -u handle`
falls through to the app flow when it sees `needs_upgrade` or a checkpoint, and
`insta login --caa` forces it. Ported from `supreme-gg-gg/instagram-cli` (MIT), which in
turn follows instagrapi:

| step | request |
|---|---|
| 0 | `GET /api/v1/qe/sync/` — password-encryption public key |
| 1 | `POST /graphql_www` — USDID registration (locally generated P-256 device identity) |
| 2 | `POST /api/v1/bloks/async_action/com.bloks.www.bloks.caa.login.process_client_data_and_redirect/` — server-issued `aac` context |
| 3 | `POST /api/v1/attestation/create_android_keystore/` — nonce for `X-IG-Attest-Params` |
| 4 | `POST /api/v1/bloks/async_action/com.bloks.www.caa.login.oauth.token.fetch.async/` — credential preflight |
| 5 | `POST /api/v1/bloks/async_action/com.bloks.www.bloks.caa.login.async.send_login_request/` — the login itself |

The result is embedded in the Bloks action payload: `IG-Set-Authorization`, the
`x-ig-set-www-claim` claim, and the `Set-Cookie` lines, all applied to client state. If
instead Instagram routes to a profile-code screen or two-step verification, the CLI
walks those screens (`ap.two_step_verification.*`, `two_step_verification.*`) and asks
for the code in the terminal.

Transport notes, both learned upstream: TLS 1.3 only, a single cipher suite, no TLS
1.2-era extensions, over HTTP/2 — anything else and the edge answers `send_login_request`
with an empty 429. `src/caa.js` uses `node:http2` with exactly that profile.

## Authenticator codes

```bash
insta totp --secret JBSWY3DPEHPK3PXP   # save it once, 0600
insta totp                             # print the current code and its lifetime
```

With a secret stored (`totpSecret` in config, or `$INSTA_TOTP_SECRET`), a TOTP prompt
is answered automatically — both in the CAA flow and on the legacy 2FA path. SMS and
8-digit backup codes still get asked for in the terminal.

## Account recovery (forgot password)

The recovery surface is four calls plus a password write. Every path below was read off a
live client, and the ones a browser sends are listed beside the ones the app sends.

| step | endpoint | transport |
|---|---|---|
| resolve the identifier | `POST /api/v1/users/lookup/` `{q, skip_recovery: 1}` → `user.username`, `can_email_reset`, `can_sms_reset`, `obfuscated_email`, `corrected_input` | mobile, unsigned |
| send the code (web) | `POST /api/v1/web/accounts/account_recovery_send_ajax/` `{email_or_username, recaptcha_challenge_field}` → `status`, `contact_point` | signed-out web session (`csrftoken` cookie + `x-csrf`/`x-ig-app-id`) |
| send the code (web, legacy host) | `POST /accounts/account_recovery_send_ajax/` — same fields, answer sometimes arrives as text | as above |
| send the code (mobile) | `POST /api/v1/accounts/send_password_reset/` `{username}` → `obfuscated_email`; older: `POST /api/v1/accounts/send_recovery_flow_email/` `{query, adid, guid}` → `email_sent` | mobile, signed |
| verify the code | `POST /api/v1/accounts/account_recovery_code_verify/` `{recover_code, recovery_handle, recovery_handle_type, device_id, guid}` → `status`, sometimes `challenge_context` | mobile, unsigned |
| turn the code into a challenge | `POST /api/v1/accounts/account_recovery_code_login/` `{query, recover_code, source: account_recover_code, waterfall_id, phone_id}` | mobile, unsigned |
| redeem the emailed link | `POST /api/v1/accounts/password_reset/` `{source: one_click_login_email, uidb36, token, waterfall_id, phone_id}` → `uri`, `cni`, `nonce_code`, `challenge_context` | mobile, unsigned |
| write the password | `POST /api/v1/bloks/apps/com.instagram.challenge.navigation.take_challenge/` `{challenge_context, enc_new_password1, enc_new_password2, has_follow_up_screens, bk_client_context, bloks_versioning_id}` → `status: ok` | mobile, unsigned |

Two link shapes carry the token. The long one is
`/accounts/password/reset/confirm/?uidb36=<b36>&token=<tok>:one_click_login_email`; the
short one is `/_n/emaillogin?uid=<b36>&token=<tok>&auto_send=0`. In both, the token is the
part before the `:` and `source` is the part after it.

The password envelope is `#PWD_INSTAGRAM:4:<ts>:<b64>` — AES-256-GCM under a session key
sealed with Instagram's RSA key. The key pair arrives on the
`ig-set-password-encryption-key-id` / `ig-set-password-encryption-pub-key` response headers,
not in a body, so one `/api/v1/qe/sync/` is what makes encryption possible while logged out.
The same string is what `accounts/change_password/` takes for a logged-in change.

Context values are echoed back untouched. `challenge_context` is opaque, and the only
success signals worth trusting are `status: ok` with `action: close` (or a
`CHALLENGE_REDIRECTION` type). A `PASSWORD_RESET` challenge is the branch that lands on
`take_challenge`.

### The app-side screens

`com.bloks.www.caa.ar.*` is the current app recovery UI, on the same Bloks transport as the
login (`src/caa.js`). The chain is `search.async` → `authentication_confirmation` →
`send_code.async` → `submit_code.async`, with `resend_code.async`, `sms_captcha.async`,
`uhl.nav.async` and `auth_option_selection.async` as branches. `search` takes
`search_query` plus a `text_input_id`; the rest carry `context_data` forward.

A successful `submit_code.async` can embed a full `login_response` (with `IG-Set-Authorization`
and the `sessionid` cookie) inside `layout.bloks_payload.action`. When that happens the
account is logged in and no password is written — the CLI saves the session instead.

## Login routes, verified live

The bundled library's login endpoint is closed. Measured against instagram.com today:

| route | endpoint | answer |
|---|---|---|
| app (legacy) | `POST /api/v1/accounts/login/` | `400 {"status":"fail","error_type":"needs_upgrade"}` — for every account, with a current version string or without |
| web | `POST /api/v1/web/accounts/login/ajax/` | works — `{"user":true,"authenticated":true}` plus a `sessionid` Set-Cookie |
| web 2FA | `POST /api/v1/web/accounts/login/ajax/two_factor/` | works — `400 {"message":"Invalid Parameters"}` on a bad identifier is a live route |
| app (CAA) | `b.i.instagram.com` Bloks flow | works — reaches credential submit and reports `CAA_LOGIN_FALLBACK` for bad credentials |

`/api/v1/web/accounts/two_factor_login/ajax/` is a 404. It was used before; it is not the route.

### The web request, field by field

Fields: `username`, `enc_password` = `#PWD_INSTAGRAM_BROWSER:0:<ts>:<base64 plaintext>`,
`queryParams={}`, `optIntoOneTap=false`, `stopDeletionNonce=`, `stopDeletionTS=`, `lsd`,
`jazoest`, `_csrftoken`. Headers: `x-csrftoken`, `x-ig-app-id: 936619743392459`,
`x-ig-www-claim: 0`, `x-asbd-id: 129477`, `x-requested-with: XMLHttpRequest`,
`x-instagram-ajax: <rollout_hash>`, `x-fb-lsd: <lsd>`, referer/origin on instagram.com.

- `lsd` and `rollout_hash` are served in the login page HTML and rotate per session.
- `jazoest` is `"2"` + the sum of the csrftoken's character codes.
- `trustedDeviceRecords` is sent by other tools and answers **HTTP 500** here. Verified by
  bisecting one field at a time against the live endpoint. It is deliberately absent.
- `{"user":true,"authenticated":false,"status":"ok"}` carries **no information at all**.
  Measured: a handle that exists and a handle invented on the spot return byte-identical
  replies, with the right password and with a deliberately wrong one. It is not a
  wrong-credentials signal and it is not a user-existence signal. Code must not read it
  as either.

### Two bugs that mattered

1. `cookieString()` used the tough-cookie callback form. The library's jar is
   request-promise's `RequestJar`, which is promise-based — the callback never fires, so
   every CAA login hung forever at the first request. Fixed with a dual-shape `jarCall()`
   and a 1 s ceiling.
2. The password encryption key is returned on the headers of
   **`POST /api/v1/launcher/sync/`**, not `qe/sync` (which now answers 404). Without it,
   the CAA flow stopped at "instagram did not provide a password encryption key".

`insta login --routes` runs each route and prints the verdict, so a refusal names itself:
route, http status, verdict, and what Instagram actually said.

### The gates, measured

Every password route was walked until it either authenticated or proved it was not
reading the password. Nothing here is inferred; each line is a reply that was seen.

| route | what it does with a password | evidence |
|---|---|---|
| app, `POST /api/v1/accounts/login/` | never looks at it | `needs_upgrade` at **449, 460, 470, 480, 490, 500, 510, 520, 530, 540** — eleven versions, same answer. Not a version floor, a closed door. |
| web, email identifier | never looks at it | right password and deliberately wrong password both return `400 checkpoint_required / AuthPlatformAntiScriptingException`. |
| web, handle identifier | never looks at it | right password and wrong password both return the identical `200 {"user":true,"authenticated":false,"status":"ok"}`. An invented handle returns that same body. |
| app, CAA Bloks flow | never looks at it | a known-wrong password and the supplied one produce the same 9079-byte reply, byte for byte, apart from one random ref key. Both say `CAA_LOGIN_FALLBACK:fallback_triggered`. |

The `apc` parameter on `/auth_platform/?apc=…` is **1352 base64url chars → 1014 bytes,
249 of 256 distinct byte values, no zlib/gzip/brotli header**. It is ciphertext or an
opaque server-side handle. It cannot be decoded, forged, or replayed into another
session. `GET /auth_platform/?apc=…&__a=1` answers `{"__ar":1,"error":1357055,
"errorSummary":"Your Request Couldn't be Processed"}`.

`POST /api/v1/web/auth_platform/`, `/api/v1/accounts/auth_platform/` and
`/api/v1/web/accounts/password/reset/` are all **404**. The web recovery send endpoint
(`/api/v1/web/accounts/account_recovery_send_ajax/`) is still live; the reset **link**
routes on the same host are not.

**The consequence, stated plainly:** no route on this surface evaluates a password
without a device attestation that Termux cannot produce (Play Integrity on the app
side, the anti-scripting checkpoint on the web side). A password login from a
scripted client is not blocked by a bug that can be patched out — it is blocked by
attestation. The two routes that do end in a session are `--sessionid` (a real cookie)
and `insta recover` (a code delivered to the account owner). Both need one human
moment; neither can be automated from outside the account.

### The qe/sync landmine

`ig.account.login()` calls `qe.syncLoginExperiments()` before anything else whenever
`state.passwordEncryptionPubKey` is unset. That endpoint is 404, so **every** mobile
password login died before it reached the login endpoint — the error surfaced as
`404 /api/v1/qe/sync/`, not as a login failure. `compat.primePasswordKey()` seeds the
RSA pair from launcher/sync first, through the CAA transport (a bare POST to
launcher/sync answers `400` with no key headers; the full CAA header set is what makes
it answer, key id 226). With the key present the library skips qe/sync entirely and the
route returns its real verdict.

## The emulated Android client

`src/android.js` is the layer underneath the library: device identity, the header set the
current app sends, the `signed_body` envelope, HTTP/2 with an Android TLS profile, and a
cookie jar shared with `IgApiClient` so both clients see one session.

Identity is derived from the account seed, so a session always wakes up on the same phone:

| id | shape | source |
|---|---|---|
| `uuid` / `X-IG-Device-ID` | RFC-4122 v4 | sha256(seed) bytes 0-36 |
| `phoneId` | UUID v4 | sha256(seed) bytes 24-60 |
| `deviceId` / `X-IG-Android-ID` | `android-` + 40 hex | sha256(seed) bytes 0-40 |
| `androidId` | 16 hex | sha256(seed) bytes 40-56 |
| `machineId` / `X-MID` | 32 hex | sha256(seed) bytes 48-80, replaced by `ig-set-x-mid` when the server sends one |

The device block is a real phone from `compat.DEVICES` — manufacturer, model, build,
sdk, dpi and resolution all come from one profile, so the `deviceString` and the user
agent can never disagree.

Signing is the app's, not the library's guess: `signed_body = <hex hmac-sha256(seed)>.<json>`
with `ig_sig_key_version` beside it, and `breadcrumb()` for the base64 `SIGNATURE\nDATA\n`
form that direct and search routes want.

```bash
insta android device                                  # the phone this CLI presents
insta android call GET /api/v1/users/25025320/info/    # any private endpoint
insta android call POST /api/v1/launcher/sync/ --form id=x --form server_config_retrieval=1
insta android call POST /api/v1/launcher/sync/ --signed --form id=x   # signed envelope
insta android probe                                   # every route group, one row each
insta android login -u <handle>                       # password login over the mobile API
```

Measured through this client, logged out:

| route | answer |
|---|---|
| `POST /api/v1/launcher/sync/` | `200` with the full config payload — the client is accepted |
| `POST /api/v1/accounts/login/` | `400 needs_upgrade` — the same wall the library hits |
| `GET /api/v1/friendships/show/<pk>/` | `403 login_required` |
| `GET /api/v1/users/<pk>/info/` | `200 {"status":"fail","message":"We're sorry, but something went wrong."}` |
| `GET /api/v1/qe/sync/` | `404` |

`launcher/sync` answering 200 with a complete payload proves the header set, the TLS
profile and the identity are all accepted. Every route that returns data needs a session
cookie; none of them are reachable logged out, which is why `--sessionid` is the shortest
path to a working install.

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

## Credits

The CAA login flow, the HTTP/2 transport profile, the TOTP implementation and the
modern app constants were ported from
[supreme-gg-gg/instagram-cli](https://github.com/supreme-gg-gg/instagram-cli) (MIT,
Copyright (c) 2025 Jet Chiang, James Zheng). Their source is vendored under
`vendor/supreme-gg-gg-instagram-cli/` for reference, with the upstream LICENSE; the
ports live in `src/caa.js`, `src/totp.js` and `src/compat.js` and are covered by
`test/caa.js`.

## Honest limits

- Instagram can change any of this without notice; the map reflects what the current
  library version sends.
- Nothing here creates accounts or bypasses a checkpoint that Instagram demands — a
  challenge is solved with the code Instagram sends, or cleared in the app.
- The map is a debugging and tuning surface. It is accurate, not magical: pacing lowers the
  odds of a block, it does not make an account immune.
