import Foundation
import Vision
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
let source = URL(fileURLWithPath:CommandLine.arguments[1])
try VNImageRequestHandler(url: source).perform([request])
for line in request.results ?? [] {
    if let text = line.topCandidates(1).first?.string { print(text) }
}
