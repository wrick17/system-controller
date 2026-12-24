#!/bin/sh
# Checks the archive that build.sh made: ./smoke.sh v1.2.3
set -eu
archive=$(cd "$(dirname "$0")/dist" && pwd)/system-controller-macos-arm64.tar.xz
port=47199
folder=$(mktemp -d)
service=
trap 'if [ -n "$service" ]; then kill "$service"; fi; rm -rf "$folder"' EXIT
fail() {
  echo "smoke test: $1" >&2
  exit 1
}

(cd "$(dirname "$archive")" && shasum -a 256 -c "$(basename "$archive").sha256")
tar -xJf "$archive" -C "$folder"
cd "$folder/system-controller-${1:?usage: ./smoke.sh TAG}"
export SYSTEM_CONTROLLER_DIR="$folder/data" SYSTEM_CONTROLLER_PORT="$port"
controller() {
  ./bun --aot-program-file system-controller.aot "$@"
}
hook() {
  printf '{"tool_input":{"command":"%s"}}' "$1" | ./bun --aot-program-file heavy.aot --hook
}

[ -z "$(hook 'git status')" ] || fail 'the hook refused a light command'
[ -z "$(hook 'bun test')" ] || fail 'the hook refused a single test run'
hook 'xcodebuild' | grep -q '"permissionDecision":"deny"' || fail 'the hook allowed a heavy command'
if message=$(controller status 2>&1); then fail 'status found a service before the start'; fi
echo "$message" | grep -q 'the service is not running' || fail "status said: $message"

./bun --aot-program-file system-controller.aot serve &
service=$!
curl -fsS --retry 20 --retry-delay 1 --retry-connrefused -o "$folder/status" "http://127.0.0.1:$port/status"
controller status | grep -q 'This Mac' || fail 'status did not reach the service'
curl -fsS "http://127.0.0.1:$port/" | grep -q '<script>' || fail 'the dashboard is missing'
SYSTEM_CONTROLLER_URL="http://127.0.0.1:$port" AGENT_HEAVY_DIR="$folder/locks" \
  ./bun --aot-program-file heavy.aot -- /bin/echo ran | grep -qx ran || fail 'heavy did not run a job'
echo 'smoke test: passed'
