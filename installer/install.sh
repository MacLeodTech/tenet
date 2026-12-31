#!/bin/sh
# tenet-installer: installs or removes tenet on macOS and Linux, without admin rights.
#   curl -sSfL https://github.com/MacLeodTech/tenet/releases/latest/download/install.sh | sh
#   sh install.sh --uninstall
set -eu

node_version=@NODE_VERSION@

die() { echo "tenet installer: $*" >&2; exit 1; }

# A download address or, for testing, a folder.
fetch() {
  case $1 in
    https://*)
      if command -v curl >/dev/null 2>&1; then curl -sSfL --proto '=https' -o "$2" "$1"
      else wget -q --https-only -O "$2" "$1"; fi ;;
    *) cp "$1" "$2" ;;
  esac || die "could not download $1"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# 24 or later, but not 26.0.0 to 26.15.0 (the same rule as supportedNode in doctor.mjs).
good_node() {
  v=$("$1" -p process.versions.node 2>/dev/null) || return 1
  echo "$v" | awk -F. '{ exit !($1 == 26 ? ($2 > 15 || ($2 == 15 && $3 >= 1)) : $1 >= 24) }'
}

# The Node to use, if one is already here: the one on PATH, the private copy, else the one tenet was installed with.
find_node() {
  node=$(command -v node || true)
  if [ -n "$node" ] && good_node "$node"; then return 0; fi
  for node in "$root"/node/node-v*/bin/node; do
    if [ -x "$node" ] && good_node "$node"; then return 0; fi
  done
  node=$(cat "$root/node-path" 2>/dev/null) && [ -x "$node" ] && good_node "$node"
}

get_node() {
  case $(uname -s) in Linux) system=linux ;; Darwin) system=darwin ;; *) die "no Node download for $(uname -s): install Node 24 or later" ;; esac
  case $(uname -m) in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) die "no Node download for $(uname -m): install Node 24 or later" ;; esac
  case $system-$arch in
    linux-x64) want=@NODE_SHA_LINUX_X64@ ;;
    linux-arm64) want=@NODE_SHA_LINUX_ARM64@ ;;
    darwin-x64) want=@NODE_SHA_DARWIN_X64@ ;;
    darwin-arm64) want=@NODE_SHA_DARWIN_ARM64@ ;;
  esac
  name=node-v$node_version-$system-$arch
  echo "Fetching Node $node_version for tenet's own use..."
  fetch "${TENET_NODE_FROM:-https://nodejs.org/dist}/v$node_version/$name.tar.gz" "$tmp/node.tar.gz"
  [ "$(sha256 "$tmp/node.tar.gz")" = "$want" ] || die "the Node download does not match its checksum"
  tar -xzf "$tmp/node.tar.gz" -C "$tmp"
  "$tmp/$name/bin/node" -v >/dev/null 2>&1 || die "the downloaded Node does not run here: install Node 24 or later"
  mkdir -p "$root/node"
  if [ -e "$root/node/$name" ] && [ ! -e "$root/node/$name/.tenet-installer" ]; then
    die "$root/node/$name exists and was not put there by this installer"
  fi
  rm -rf "$root/node/$name"
  : > "$tmp/$name/.tenet-installer"   # uninstall removes only folders with this mark
  mv "$tmp/$name" "$root/node/$name"
  node=$root/node/$name/bin/node
}

main() {
  from=${TENET_INSTALL_FROM:-https://github.com/MacLeodTech/tenet/releases/latest/download}
  root=${TENET_INSTALL_ROOT:-$HOME/.tenet}
  case $root in /*) ;; *) root=$PWD/$root ;; esac
  export TENET_INSTALL_ROOT="$root"

  if [ "${1:-}" = --uninstall ]; then
    current=$(cat "$root/current" 2>/dev/null) || die "tenet is not installed in $root"
    find_node || die "Node 24 or later is needed to uninstall"
    "$node" "$root/versions/$current/installer/install.mjs" --uninstall
    return
  fi
  [ $# -eq 0 ] || die "the only option is --uninstall"

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  fetch "$from/tenet.tar.gz" "$tmp/tenet.tar.gz"
  fetch "$from/tenet.tar.gz.sha256" "$tmp/tenet.tar.gz.sha256"
  [ "$(sha256 "$tmp/tenet.tar.gz")" = "$(cut -d' ' -f1 "$tmp/tenet.tar.gz.sha256")" ] ||
    die "the download does not match its checksum: nothing was changed"
  fetched=
  find_node || { get_node; fetched=$root/node/$name; }
  mkdir "$tmp/package"
  tar -xzf "$tmp/tenet.tar.gz" -C "$tmp/package"
  if ! TENET_NODE=$node "$node" "$tmp"/package/tenet-*/installer/install.mjs; then
    # Nothing was installed, so a Node fetched for it goes too: uninstall could not find it.
    if [ -n "$fetched" ]; then
      rm -rf "$fetched"
      rmdir "$root/node" "$root/versions" "$root" 2>/dev/null || true
    fi
    exit 1
  fi
}

main "$@"
