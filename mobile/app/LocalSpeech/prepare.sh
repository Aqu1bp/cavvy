#!/bin/bash
# The binary is a build dependency. No models or user recordings are fetched.
set -euo pipefail
cd "$(dirname "$0")"
revision=b5907
sha=2482ad38f3c8f25a0521d284c9ad3e5838aaa812f57c936f32624b9b7b1bc36c
target="Runtime/$revision"
if [[ -f "$target/whisper.xcframework/Info.plist" && -f "$target/checksum" && "$(cat "$target/checksum")" == "$sha" ]]; then
    exit 0
fi
mkdir -p Runtime
work=$(mktemp -d Runtime/prepare.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
url="https://github.com/ggml-org/whisper.cpp/releases/download/$revision/whisper-$revision-xcframework.zip"
curl --fail --location --silent --show-error --retry 2 --connect-timeout 15 --max-time 240 "$url" -o "$work/apple.zip"
echo "$sha  $work/apple.zip" | shasum -a 256 --check
unzip -q "$work/apple.zip" 'build-apple/whisper.xcframework/*' -d "$work"
test -f "$work/build-apple/whisper.xcframework/Info.plist"
echo "$sha" > "$work/build-apple/checksum"
if [[ -e "$target" ]]; then
    echo "Incomplete speech runtime. Move LocalSpeech/$target aside and run xcodegen again." >&2
    exit 1
fi
mv "$work/build-apple" "$target"
