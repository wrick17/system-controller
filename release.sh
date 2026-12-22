#!/bin/sh
# Tests, builds and publishes a release from this Mac: ./release.sh v1.2.3
set -eu
cd "$(dirname "$0")"
tag="${1:?usage: ./release.sh TAG}"
fail() {
  echo "release: $1" >&2
  exit 1
}

case "$tag" in v[0-9]*) ;; *) fail 'the tag must look like v1.2.3' ;; esac
[ -z "$(git status --porcelain)" ] || fail 'commit your changes first'
git fetch --quiet origin
commit=$(git rev-parse HEAD)
[ "$commit" = "$(git rev-parse origin/master)" ] || fail 'this commit is not the tip of origin/master'
existing=$(git ls-remote --tags origin "refs/tags/$tag")
[ -z "$existing" ] || fail "$tag already exists"

bun install --frozen-lockfile
bun run verify
./build.sh "$tag"
./smoke.sh "$tag"
# This also creates the tag, so a failed test or build leaves nothing behind.
gh release create "$tag" --target "$commit" --generate-notes dist/*.tar.xz dist/*.tar.xz.sha256 install.sh
