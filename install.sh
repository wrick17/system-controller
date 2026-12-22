#!/bin/sh
# Installs or updates System Controller from its latest GitHub release.
# Everything is in a function, so a download that stops halfway runs nothing.
main() {
  set -eu
  base=https://github.com/wrick17/system-controller/releases/latest/download
  archive=system-controller-macos-arm64.tar.xz
  programs="$HOME/.local/share/system-controller"

  # The hardware is asked directly, because uname -m says x86_64 in a Rosetta terminal.
  if [ "$(uname -s)" != Darwin ] || [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" != 1 ]; then
    echo 'System Controller: this needs a Mac with Apple silicon.' >&2
    exit 1
  fi

  # The program installs into the home folder of the account, whatever HOME says.
  if ! [ "$HOME" -ef "$(/usr/bin/perl -e 'print((getpwuid $>)[7])')" ]; then
    echo "System Controller: HOME is $HOME, which is not the home folder of this account. Nothing was installed." >&2
    exit 1
  fi

  temporary=$(mktemp -d)
  trap 'rm -rf "$temporary"' EXIT
  for file in "$archive" "$archive.sha256"; do
    curl -fsSL --proto '=https' --connect-timeout 20 -o "$temporary/$file" "$base/$file"
  done
  expected=$(cut -d ' ' -f 1 "$temporary/$archive.sha256")
  actual=$(shasum -a 256 <"$temporary/$archive" | cut -d ' ' -f 1)
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    echo 'System Controller: the download does not match its checksum.' >&2
    exit 1
  fi
  mkdir "$temporary/new"
  tar -xJf "$temporary/$archive" -C "$temporary/new"
  name=$(ls "$temporary/new")
  codesign --verify --strict -R '=anchor apple generic and certificate leaf[subject.OU] = "7FRXF46ZSN"' \
    "$temporary/new/$name/bun"

  # Each install gets its own folder, so programs that run from an older one are never overwritten.
  version="$name-${temporary##*.}"
  mkdir -p "$programs"
  mv "$temporary/new/$name" "$programs/$version"
  unset BUN_OPTIONS
  if ! "$programs/$version/bun" --aot-program-file "$programs/$version/system-controller.aot" install "$@"; then
    # A failed install puts the previous launchers back. Keep the new folder only if a launcher still needs it.
    grep -qsF "$version" "$HOME/.local/bin/system-controller" "$HOME/.local/bin/heavy" || rm -rf "${programs:?}/$version"
    exit 1
  fi
}

# The braces make a cut in this line a syntax error, so it never runs without its arguments.
{ main "$@"; }
