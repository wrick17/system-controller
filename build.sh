#!/bin/sh
# Builds the release archive and its checksum in dist: ./build.sh v1.2.3
set -eu
cd "$(dirname "$0")"
name="system-controller-${1:?usage: ./build.sh TAG}"
archive=system-controller-macos-arm64.tar.xz
bun="dist/$name/bun"

rm -rf dist
mkdir -p "dist/$name"
# A program file runs only on the Bun that built it, so the archive carries that Bun.
cp "$(bun -e 'console.log(process.execPath)')" "$bun"
codesign --verify --strict -R '=anchor apple generic and certificate leaf[subject.OU] = "7FRXF46ZSN"' "$bun"
"$bun" build --compile --aot --no-compile-runtime src/cli.ts --outfile "dist/$name/system-controller.aot"
"$bun" build --compile --aot --no-compile-runtime src/heavy-hook.ts --outfile "dist/$name/heavy.aot"
cd dist
COPYFILE_DISABLE=1 tar -cJf "$archive" "$name"
shasum -a 256 "$archive" >"$archive.sha256"
