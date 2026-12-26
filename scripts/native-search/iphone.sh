#!/bin/bash
# Run locally: bash scripts/native-search/iphone.sh <before checkout> <after checkout>
# Actions runs the same stages as separate steps on one runner.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
if [ "$#" -eq 2 ] || [ "${1:-}" = prepare ]; then
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/cavvy-search.XXXXXXXX")
    tmp=$(cd "$tmp" && pwd -P)
    touch "$tmp/.cavvy-search"
else
    tmp=${CAVVY_SEARCH_DIR:?}
    [[ "$tmp" == */cavvy-search.???????? && -f "$tmp/.cavvy-search" ]] || exit 2
fi
export CAVVY_SEARCH_FIXTURE="$tmp/fixture.json"
phone=
if [ -s "$tmp/device" ]; then phone=$(cat "$tmp/device"); fi

clean() {
    local status=0
    if [ -s "$tmp/server" ]; then kill "$(cat "$tmp/server")" 2>/dev/null || true; fi
    if [ -n "$phone" ]; then
        xcrun simctl shutdown "$phone" >/dev/null 2>&1 || true
        xcrun simctl delete "$phone" || status=1
    fi
    rm -rf "$tmp"
    return "$status"
}
fixture() { bun --no-env-file "$here/iphone-fixture.ts" "$@"; }
# The whole log stays private: on a failure, only what failed.
quiet() {
    local what=$1; shift
    echo "$what"
    if ! "$@" >"$tmp/log" 2>&1; then
        echo "$what failed" >&2
        grep -E 'error:|FAILED' "$tmp/log" | sed "s#$tmp/##g" | sort -u | head -20 >&2 || true
        return 1
    fi
}
xcode() {
    local side=$1; shift
    (cd "$tmp/$side" && xcodebuild "$@" -project Cavvy.xcodeproj -scheme SearchTest -destination "id=$phone" \
        -derivedDataPath build -clonedSourcePackagesDirPath "$tmp/packages" -skipPackagePluginValidation \
        -jobs 2 ONLY_ACTIVE_ARCH=YES COMPILER_INDEX_STORE_ENABLE=NO)
}

prepare() {
    bun --no-env-file "$here/simulator.ts" "$CAVVY_SEARCH_FIXTURE" </dev/null >"$tmp/server.log" 2>&1 &
    local pid=$!
    echo "$pid" >"$tmp/server"
    until [ -s "$CAVVY_SEARCH_FIXTURE" ]; do
        if ! kill -0 "$pid" 2>/dev/null || [ "$SECONDS" -ge 90 ]; then
            echo "The local test server did not start" >&2
            exit 1
        fi
        sleep 1
    done
    xcrun simctl list runtimes -j >"$tmp/runtimes.json"
    local sdk device type runtime
    sdk=$(xcrun --sdk iphonesimulator --show-sdk-version)
    device=$(fixture device "$sdk" <"$tmp/runtimes.json")
    read -r type runtime <<<"$device"
    echo "Testing both builds on $type ($runtime)"
    phone=$(xcrun simctl create cavvy-search "$type" "$runtime")
    echo "$phone" >"$tmp/device"
}
build() {
    local side=$1 from=$2
    cp -R "$from/mobile/app" "$tmp/$side"
    mkdir -p "$tmp/$side/SearchTest"
    sed "s/@BUILD@/$side/g" "$here/iphone-test.swift" >"$tmp/$side/SearchTest/Search.swift"
    cp "$here/iphone.yml" "$tmp/$side/search.yml"
    quiet "Bundling core.js ($side)" fixture core "$from" "$tmp/$side/Script"
    (cd "$tmp/$side" && quiet "xcodegen ($side)" xcodegen --spec search.yml)
    quiet "Building the app ($side)" xcode "$side" build-for-testing
}
boot() {
    # Keep the Simulator off the runner while Xcode compiles the two apps.
    xcrun simctl boot "$phone"
    quiet "Starting the Simulator" xcrun simctl bootstatus "$phone" -b
    xcrun simctl spawn "$phone" defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
}
search() {
    local side=$1 n=$2 data failed=0
    kill -0 "$(cat "$tmp/server")" || { echo "The test server stopped" >&2; exit 1; }
    xcrun simctl uninstall "$phone" dev.cavvy.prototype 2>/dev/null || true
    quiet "Search ($side $n)" xcode "$side" test-without-building -parallel-testing-enabled NO -test-timeouts-enabled YES -default-test-execution-time-allowance 300 || failed=1
    data=$(xcrun simctl get_app_container "$phone" dev.cavvy.prototype data)
    # Engine.swift names each stored key's file in base64: "bench".
    cp "$data/Library/Application Support/core/YmVuY2g=" "$tmp/$side-$n.json"
    fixture status "$tmp/$side-$n.json"
    return "$failed"
}

if [ "$#" -eq 2 ]; then
    trap clean EXIT
    trap 'exit 130' INT TERM
    prepare
    build before "$1"
    build after "$2"
    boot
    search before 1
    search after 1
    search after 2
    search before 2
    fixture report "$tmp"
else
    case "$1" in
        prepare) echo "CAVVY_SEARCH_DIR=$tmp" >>"${GITHUB_ENV:?}"; prepare ;;
        before) build before "$RUNNER_TEMP/base" ;;
        after) build after "$GITHUB_WORKSPACE" ;;
        boot) boot ;;
        before-1|after-1|after-2|before-2) search "${1%-*}" "${1#*-}" ;;
        report) fixture report "$tmp" ;;
        clean) clean ;;
        *) exit 2 ;;
    esac
fi
