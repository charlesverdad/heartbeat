// Focus finder for Ken Burns framing, using Apple Vision.
// Usage: focus <image> [<image> ...]  -> one JSON line per image:
// {"path":..,"faces":[[x,y,w,h],..],"people":[..],"salient":[..]} with boxes normalised, origin top-left.
import Foundation
import Vision
import ImageIO

func boxes(_ obs: [VNDetectedObjectObservation]?) -> [[Double]] {
    (obs ?? []).map { o in
        let b = o.boundingBox
        return [Double(b.minX), Double(1 - b.maxY), Double(b.width), Double(b.height)].map { ($0 * 1000).rounded() / 1000 }
    }
}

for path in CommandLine.arguments.dropFirst() {
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        print("{\"path\":\"\(path)\",\"error\":\"load\"}"); continue
    }
    let faces = VNDetectFaceRectanglesRequest()
    let people = VNDetectHumanRectanglesRequest()
    let sal = VNGenerateAttentionBasedSaliencyImageRequest()
    let h = VNImageRequestHandler(cgImage: img, options: [:])
    try? h.perform([faces, people, sal])
    let salient = (sal.results?.first as? VNSaliencyImageObservation)?.salientObjects
    let out: [String: Any] = ["path": path, "faces": boxes(faces.results), "people": boxes(people.results),
                              "salient": boxes(salient)]
    let d = try! JSONSerialization.data(withJSONObject: out)
    print(String(data: d, encoding: .utf8)!)
}
