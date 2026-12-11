#!/usr/bin/env sh
# insta installer — no git, no clone, one command.
#
#   curl -fsSL https://raw.githubusercontent.com/Kae1en/instagram-cli/main/install.sh | sh
#
# What it does: checks node + ffmpeg, downloads the release tarball, installs it
# globally with npm, and proves the command answers. Nothing is written into your
# current directory and git is never called.
#
#   INSTA_VERSION=v1.0.0   pin a tag  (default: main)
#   INSTA_PREFIX=/path     install prefix when npm cannot write globally
#   INSTA_NO_FFMPEG=1      skip the ffmpeg check

set -eu

REPO="Kae1en/instagram-cli"
VERSION="${INSTA_VERSION:-main}"
case "$VERSION" in
  main|master) TARBALL="https://github.com/${REPO}/archive/refs/heads/${VERSION}.tar.gz" ;;
  *)           TARBALL="https://github.com/${REPO}/archive/refs/tags/${VERSION}.tar.gz" ;;
esac

say()  { printf '\033[36m·\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1; }

say "insta installer"

# --- node -------------------------------------------------------------------
need node || die "node is missing — install it first (termux: pkg install nodejs-lts, debian: apt install nodejs npm)"
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$NODE_MAJOR" -ge 18 ] || die "node 18+ required, found $(node -v) — upgrade node"
ok "node $(node -v)"
need npm || die "npm is missing — install it with node"
ok "npm $(npm -v)"

# --- ffmpeg (warn only, the CLI runs without it) ------------------------------
if [ "${INSTA_NO_FFMPEG:-0}" != "1" ]; then
  if need ffmpeg && need ffprobe; then
    ok "ffmpeg $(ffmpeg -version 2>/dev/null | head -1 | cut -d' ' -f3)"
  else
    warn "ffmpeg missing — video conversion, cover frames and duration checks stay off"
    warn "install it: termux \`pkg install ffmpeg\`, debian \`apt install ffmpeg\`"
  fi
fi

# --- download ----------------------------------------------------------------
need curl || die "curl is missing — install it (termux: pkg install curl)"
WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/insta-install.XXXXXX")
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT INT TERM

say "downloading ${VERSION}"
# npm handles the codeload redirect more reliably on Android than a plain curl.
if (cd "$WORKDIR" && npm pack "$TARBALL" --silent >/dev/null 2>&1); then
  PKG=$(find "$WORKDIR" -maxdepth 1 -name '*.tgz' | head -1)
else
  # Last route: fetch the raw tarball, then let npm do all installation work.
  PKG="$WORKDIR/insta.tar.gz"
  curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 15 "$TARBALL" -o "$PKG" || \
    die "download failed — retry, or download the ZIP in a browser and run: npm install --global --install-links ."
fi
[ -n "$PKG" ] && [ -f "$PKG" ] || die "no package downloaded"
ok "package downloaded"

# --- install -----------------------------------------------------------------
say "installing insta and dependencies"
INSTALLED=0
if npm install --global --install-links "$PKG" --no-audit --no-fund; then
  INSTALLED=1
else
  warn "global npm install failed — installing in your home directory"
  PREFIX="${INSTA_PREFIX:-$HOME/.local}"
  BINDIR="$PREFIX/bin"
  mkdir -p "$BINDIR"
  if npm install --global --install-links "$PKG" --prefix "$PREFIX" --no-audit --no-fund; then
    INSTALLED=1
    case ":$PATH:" in
      *":$BINDIR:"*) ;;
      *) warn "add this to ~/.profile: export PATH=\"$BINDIR:\$PATH\"" ;;
    esac
  fi
fi
[ "$INSTALLED" = "1" ] || die "installation failed"

# --- prove it ----------------------------------------------------------------
BIN=""
if need insta; then BIN=$(command -v insta); fi
if [ -n "$BIN" ]; then
  FOUND=$("$BIN" --version 2>/dev/null | head -1 || true)
  ok "insta $FOUND at $BIN"
else
  warn "insta is installed but not on PATH yet — open a new shell"
fi

cat <<'DONE'

next:

  insta            # numbered menu, everything is in there
  insta login -u you@mail.com
  insta doctor

state lives in ~/.config/instagram-cli (session, config, queue, logs).
uninstall: npm uninstall -g instagram-cli   (or delete ~/.local/share/instagram-cli)

DONE
