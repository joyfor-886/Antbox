import Foundation
import Vision
import AppKit

let args = CommandLine.arguments
guard args.count > 1,
      let img = NSImage(contentsOfFile: args[1]),
      let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    FileHandle.standardError.write("cannot read image\n".data(using: .utf8)!)
    exit(1)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.recognitionLanguages = ["zh-Hans", "en-US"]
req.usesLanguageCorrection = false
let handler = VNImageRequestHandler(cgImage: cg, options: [:])
do { try handler.perform([req]) } catch {
    FileHandle.standardError.write("vision failed\n".data(using: .utf8)!)
    exit(1)
}
var out: [[String: Any]] = []
for obs in (req.results ?? []) {
    guard let cand = obs.topCandidates(1).first else { continue }
    let bb = obs.boundingBox
    out.append([
        "text": cand.string,
        "x": bb.origin.x * CGFloat(cg.width),
        "y": (1 - bb.origin.y - bb.height) * CGFloat(cg.height),
        "w": bb.width * CGFloat(cg.width),
        "h": bb.height * CGFloat(cg.height),
        "confidence": cand.confidence,
    ])
}
let data = try JSONSerialization.data(withJSONObject: out)
FileHandle.standardOutput.write(data)