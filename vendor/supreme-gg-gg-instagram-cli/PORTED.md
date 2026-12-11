# Vendored: supreme-gg-gg/instagram-cli

Source copied from <https://github.com/supreme-gg-gg/instagram-cli> (MIT,
Copyright (c) 2025 Jet Chiang, James Zheng) as a reference for this project's
reverse-engineering work. The upstream `LICENSE` is kept in this directory.

What is here:

```
source/     their TypeScript CLI (TUI, commands, utils, mocks)
patches/    their patch-package patch for instagram-private-api@1.46.1
data/       their static data files
docs/       their documentation
package.json
LICENSE
README.md
```

What was ported into `insta` (JavaScript, this repository's own style):

| upstream | here | why |
|---|---|---|
| `source/utils/totp.ts` | `src/totp.js` | authenticator-app 2FA, answered without a human |
| `source/utils/caa-login.ts` | `src/caa.js` | the Android login flow Instagram actually accepts now |
| `source/utils/caa-transport.ts` | `src/caa.js` | TLS 1.3-only HTTP/2 transport that avoids the empty 429 |
| `patches/instagram-private-api+1.46.1.patch` | `src/compat.js` | current app version, bloks id and Chrome UA |
| `source/utils/totp.ts` device list | `src/compat.js` | Android 14 devices instead of the bundled Android 6 samples |

The upstream patch is applied at runtime instead of through `patch-package`: the
library reads its constants through getters, so writing them once in `compat.js` has
the same effect and survives a plain `npm install`.

Upstream files are kept for reference. Nothing in `insta` imports from this
directory — the ports live in `src/` and are covered by `test/caa.js`.
