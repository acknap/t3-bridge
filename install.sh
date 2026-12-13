#!/bin/sh
# Installs or updates t3-bridge for the current user, then runs `t3-bridge setup`:
#
#   curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/install.sh | sh
#
# It installs from github.com/acknap/t3-bridge into ~/.local, without sudo. Running it again updates the bridge;
# enabled plugins and the bridge's state in ~/.t3-bridge stay as they are.
# Arguments go to `t3-bridge setup`: `curl ... | sh -s -- --yes` restarts the T3 service without asking,
# `--no-restart` never restarts it. T3_BRIDGE_REF installs another branch, tag or commit (default: main).
set -eu

repo=https://github.com/acknap/t3-bridge.git
ref=${T3_BRIDGE_REF:-main}
prefix=$HOME/.local
# Also reaches the npm that `npm pack` starts for the build.
export NPM_CONFIG_UPDATE_NOTIFIER=false

say() { printf 't3-bridge install: %s\n' "$*"; }
fail() { printf 't3-bridge install: %s\n' "$*" >&2; exit 1; }

[ -z "${SUDO_USER:-}" ] || fail "run this as the user that runs T3, without sudo"
case $(uname -s) in
  Linux) flock_hint="install util-linux with your package manager" ;;
  Darwin) flock_hint="brew install flock" ;;
  *) fail "t3-bridge supports Linux and macOS only" ;;
esac
node_hint="install it from https://nodejs.org or with your package manager"
command -v node >/dev/null 2>&1 || fail "Node.js 24 or later is required: $node_hint"
major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || major=0
[ "$major" -ge 24 ] 2>/dev/null || fail "Node.js 24 or later is required, but node is $(node --version 2>/dev/null): $node_hint"
command -v npm >/dev/null 2>&1 || fail "npm is required: it comes with Node.js from https://nodejs.org, and some package managers ship it as npm"
command -v git >/dev/null 2>&1 || fail "git is required: install it with your package manager"
command -v flock >/dev/null 2>&1 || fail "the flock command is required: $flock_hint"

work=$(mktemp -d "${TMPDIR:-/tmp}/t3-bridge-install.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT TERM

say "downloading $ref from $repo"
git init -q "$work/src"
git -C "$work/src" fetch -q --depth 1 "$repo" "$ref"
git -C "$work/src" -c advice.detachedHead=false checkout -q FETCH_HEAD
commit=$(git -C "$work/src" rev-parse HEAD)
say "building $commit"
(cd "$work/src" && npm ci --include=dev --no-audit --no-fund --loglevel=error >/dev/null &&
  npm pack --pack-destination "$work" --loglevel=error >/dev/null)
say "installing into $prefix"
npm install --global --prefix "$prefix" --no-audit --no-fund --loglevel=error "$work"/t3-bridge-*.tgz >/dev/null
bridge=$prefix/bin/t3-bridge
[ -x "$bridge" ] || fail "$bridge is missing after npm install"
say "installed $bridge from $commit"

# Under `curl ... | sh` the script itself is on stdin, so setup reads its answer from the terminal, if there is one.
if (exec </dev/tty) 2>/dev/null; then "$bridge" setup "$@" </dev/tty; else "$bridge" setup "$@" </dev/null; fi

echo
echo "Next, enable a plugin:"
echo "  t3-bridge enable <plugin>"
echo "<plugin> is the name of a plugin that ships with t3-bridge or the path of a plugin's folder; the README lists the plugins: https://github.com/acknap/t3-bridge#readme"
echo "If t3-bridge is not found, run it by its full path: $bridge"
