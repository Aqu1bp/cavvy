#!/bin/bash
# Search in the iPhone app, before and after a change: the real app in the Simulator, against a local test server.
#   CAVVY_SEARCH_FIXTURE=<file> bash scripts/native-search/iphone.sh <before checkout> <after checkout>
# simulator.ts starts the server and this. Both checkouts are only read; all that's built goes in a temporary folder.
set -euo pipefail
umask 077
[ $# -eq 2 ] && [ -f "${CAVVY_SEARCH_FIXTURE:-}" ] || { echo "usage: CAVVY_SEARCH_FIXTURE=<file> iphone.sh <before> <after>" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd -P)
tmp=$(cd "$(mktemp -d)" && pwd -P)
phone=
clean() {
    if [ -n "$phone" ]; then xcrun simctl shutdown "$phone"; xcrun simctl delete "$phone"; fi >/dev/null 2>&1 || true
    rm -rf "$tmp"
}
trap clean EXIT
trap 'exit 130' INT TERM

fixture() { bun --no-env-file "$here/iphone-fixture.ts" "$@"; }
# The whole log stays private: on a failure, only what failed.
quiet() {
    local what=$1; shift
    if ! "$@" >"$tmp/log" 2>&1; then
        echo "$what failed" >&2
        grep -E 'error:|FAILED' "$tmp/log" | sed "s#$tmp/##g" | sort -u | head -20 >&2 || true
        exit 1
    fi
}
xcode() {
    local side=$1; shift
    (cd "$tmp/$side" && xcodebuild "$@" -project Cavvy.xcodeproj -scheme SearchTest -destination "id=$phone" \
        -derivedDataPath build -clonedSourcePackagesDirPath "$tmp/packages" -skipPackagePluginValidation \
        ONLY_ACTIVE_ARCH=YES COMPILER_INDEX_STORE_ENABLE=NO)
}

# Its own iPhone, so no other Simulator's data is touched.
xcrun simctl list runtimes -j >"$tmp/runtimes.json"
sdk=$(xcrun --sdk iphonesimulator --show-sdk-version)
device=$(fixture device "$sdk" <"$tmp/runtimes.json")
read -r type runtime <<<"$device"
echo "Testing both builds on $type ($runtime)"
phone=$(xcrun simctl create cavvy-search "$type" "$runtime")
# It starts while the app builds.
xcrun simctl boot "$phone"

build() {
    local side=$1 from=$2
    echo "Building the app ($side)"
    cp -R "$from/mobile/app" "$tmp/$side"
    mkdir -p "$tmp/$side/SearchTest"
    sed "s/@BUILD@/$side/g" "$here/iphone-test.swift" >"$tmp/$side/SearchTest/Search.swift"
    cp "$here/iphone.yml" "$tmp/$side/search.yml"
    quiet "Bundling core.js ($side)" fixture core "$from" "$tmp/$side/Script"
    (cd "$tmp/$side" && quiet "xcodegen ($side)" xcodegen --spec search.yml)
    quiet "Building the app ($side)" xcode "$side" build-for-testing
}
search() {
    local side=$1 n=$2 data
    # Nothing kept from the build before.
    xcrun simctl uninstall "$phone" dev.cavvy.prototype 2>/dev/null || true
    quiet "Search ($side)" xcode "$side" test-without-building -parallel-testing-enabled NO -test-timeouts-enabled YES -default-test-execution-time-allowance 300
    data=$(xcrun simctl get_app_container "$phone" dev.cavvy.prototype data)
    # Engine.swift names each stored key's file in base64: "bench".
    cp "$data/Library/Application Support/core/YmVuY2g=" "$tmp/$side-$n.json"
    echo "Search ($side) passed"
}

build before "$1"
build after "$2"
quiet "Starting the Simulator" xcrun simctl bootstatus "$phone" -b
# XCTest waits for endless animations to stop.
xcrun simctl spawn "$phone" defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
# In this order, so a Simulator still warming up counts against neither.
search before 1
search after 1
search after 2
search before 2
fixture report "$tmp"
