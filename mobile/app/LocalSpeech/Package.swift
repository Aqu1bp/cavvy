// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "LocalSpeech",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "LocalSpeech", targets: ["LocalSpeech"])],
    targets: [
        // The Apple build linked by whisper.cpp v1.9.6. It contains the runtime only.
        .binaryTarget(
            name: "whisper",
            path: "Runtime/b5907/whisper.xcframework"
        ),
        .target(name: "LocalSpeech", dependencies: ["whisper"]),
        .testTarget(name: "LocalSpeechTests", dependencies: ["LocalSpeech"]),
    ]
)
