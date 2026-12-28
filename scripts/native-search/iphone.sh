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
        echo "Shutting down the test iPhone"
        xcrun simctl shutdown "$phone" >/dev/null 2>&1 || true
        echo "Deleting the test iPhone"
        xcrun simctl delete "$phone" || status=1
    fi
    rm -rf "$tmp"
    return "$status"
}
fixture() { bun --no-env-file "$here/iphone-fixture.ts" "$@"; }
# Capture only aggregate runner stats, outside the measured searches. A lost
# runner may never reach cleanup or print Xcode's final result.
resources() {
    if [ "${GITHUB_ACTIONS:-}" = true ]; then
        sysctl vm.loadavg vm.swapusage || true
        df -k "$tmp" | awk 'NR == 2 { print "Free disk (KiB)", $4 }' || true
    fi
}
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
    (cd "$tmp/$side" && quiet "Building the app ($side)" xcodebuild build-for-testing \
        -project Cavvy.xcodeproj -scheme SearchTest -destination "id=$phone" \
        -derivedDataPath build -clonedSourcePackagesDirPath "$tmp/packages" -skipPackagePluginValidation \
        -jobs 2 ONLY_ACTIVE_ARCH=YES COMPILER_INDEX_STORE_ENABLE=NO)
}
boot() {
    # Keep the Simulator off the runner while Xcode compiles the two apps.
    resources
    echo "Booting the test iPhone"
    xcrun simctl boot "$phone"
    quiet "Waiting for the home screen" xcrun simctl bootstatus "$phone" -b
    echo "Configuring the test iPhone"
    xcrun simctl spawn "$phone" defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
}
# Verify registration separately from XCTest launch. The first launch of
# each test must still be by XCTest, with no warm-up or saved timings.
check_core() {
    local installed
    installed=$(xcrun simctl get_app_container "$phone" dev.cavvy.prototype app)
    if ! cmp -s "$tmp/$1/Script/core.js" "$installed/Script/core.js"; then
        echo "The simulator doesn't have the $1 build" >&2
        return 1
    fi
}
search() {
    local side=$1 n=$2 data failed=0
    resources
    kill -0 "$(cat "$tmp/server")" || { echo "The test server stopped" >&2; exit 1; }
    # Resolve the project and Swift packages only at build time. Each fresh
    # build must produce exactly one test run for its own Release bundles.
    local runs=("$tmp/$side"/build/Build/Products/*.xctestrun)
    if [ "${#runs[@]}" -ne 1 ] || [ ! -f "${runs[0]}" ]; then
        echo "Expected one test run for $side" >&2
        return 1
    fi
    # The first launch has a new device. Remove the previous install and
    # its saved timings before every subsequent launch.
    if [ "$side-$n" != before-1 ]; then
        quiet "Removing the previous install" xcrun simctl uninstall "$phone" dev.cavvy.prototype
    fi
    local app="$tmp/$side/build/Build/Products/Release-iphonesimulator/Cavvy.app"
    quiet "Installing the Release app ($side $n)" xcrun simctl install "$phone" "$app"
    check_core "$side"
    data=$(xcrun simctl get_app_container "$phone" dev.cavvy.prototype data)
    if [ -e "$data/Library/Application Support/core" ]; then
        echo "The test iPhone still has saved data" >&2
        return 1
    fi
    quiet "Search ($side $n)" xcodebuild test-without-building -xctestrun "${runs[0]}" \
        -destination "platform=iOS Simulator,id=$phone" -parallel-testing-enabled NO \
        -test-timeouts-enabled YES -default-test-execution-time-allowance 300 || failed=1
    if [ "$failed" -ne 0 ]; then
        # Keep the private log local. A launch failure can leave later
        # tests passing and just one timings file missing.
        awk '
            /Test Case .* passed / { passed++ }
            /Test Case .* failed / { failed++ }
            /does not have a process ID/ { noPid=1 }
            /crashed|crash report/ { crash=1 }
            END { print "XCTest passed", passed+0, "failed", failed+0, "missing PID", noPid+0, "crash mentioned", crash+0 }
        ' "$tmp/log" >&2
    fi
    check_core "$side"
    echo "Reading search timings ($side $n)"
    data=$(xcrun simctl get_app_container "$phone" dev.cavvy.prototype data)
    local jump="$data/Library/Application Support/core/anVtcA=="
    if [ -f "$jump" ]; then
        echo "Find after tapping the message (ms)"
        grep -Eo '(tapped|sent|closed|reply|error|looking|complete|incomplete|another|main|left)=[0-9]+' "$jump" || true
    fi
    # Engine.swift names each stored key's file in base64: "picker" and "bench".
    cp "$data/Library/Application Support/core/cGx1Z2lucw==" "$tmp/$side-$n-plugins.json"
    cp "$data/Library/Application Support/core/cHJvdmlkZXI=" "$tmp/$side-$n-provider.json"
    cp "$data/Library/Application Support/core/dXNhZ2U=" "$tmp/$side-$n-usage.json"
    cp "$data/Library/Application Support/core/cmV2aWV3" "$tmp/$side-$n-review.json"
    cp "$data/Library/Application Support/core/cHJvamVjdA==" "$tmp/$side-$n-project.json"
    cp "$data/Library/Application Support/core/YnJhbmNoZXM=" "$tmp/$side-$n-branches.json"
    cp "$data/Library/Application Support/core/bWVudGlvbg==" "$tmp/$side-$n-mention.json"
    cp "$data/Library/Application Support/core/cGlja2Vy" "$tmp/$side-$n-picker.json"
    cp "$data/Library/Application Support/core/YmVuY2g=" "$tmp/$side-$n.json"
    fixture status "$tmp/$side-$n.json"
    cp "$data/Library/Application Support/core/Y29udmVyc2F0aW9u" "$tmp/$side-$n-conversation.json"
    cp "$data/Library/Application Support/core/c3RhcnR1cA==" "$tmp/$side-$n-startup.json"
    cp "$data/Library/Application Support/core/Y29tbWl0" "$tmp/$side-$n-commit.json"
    echo "Commit edits acknowledged in order (of 4)"
    grep -Eo '"edits":[0-9]+' "$tmp/$side-$n-commit.json" || true
    cp "$data/Library/Application Support/core/cm93cw==" "$tmp/$side-$n-rows.json"
    cp "$data/Library/Application Support/core/YXBwcm92YWw=" "$tmp/$side-$n-approval.json"
    cp "$data/Library/Application Support/core/c3RyZWFt" "$tmp/$side-$n-stream.json"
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
