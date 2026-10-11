// Text recognition for images, using the Vision framework that ships with macOS.
//
// pi-slm's read tool runs `tesseract <image> stdout --psm 6` when the model
// cannot see images. This program is installed under that name and accepts the
// same arguments, so the tool works without bundling Tesseract and its language
// data. Recognition runs on the device; nothing is sent anywhere.
//
// Usage: tesseract <image> stdout [options ignored]

import AppKit
import Foundation
import Vision

func fail(_ message: String) -> Never {
	FileHandle.standardError.write(Data("ocr: \(message)\n".utf8))
	exit(1)
}

let arguments = CommandLine.arguments.dropFirst()
if arguments.contains("--version") {
	print("tesseract-compatible OCR for Pi Desk (macOS Vision)")
	exit(0)
}
guard let path = arguments.first(where: { !$0.hasPrefix("-") }) else {
	fail("usage: tesseract <image> stdout")
}

guard let image = NSImage(contentsOfFile: path),
	let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
else {
	fail("cannot open image: \(path)")
}

struct Line {
	let text: String
	let box: CGRect
	/** Direction the text runs in, as an angle: 0 for upright, ±90 for sideways, 180 for upside down. */
	let angle: Double
}

func recognize(_ orientation: CGImagePropertyOrientation) -> [Line] {
	let request = VNRecognizeTextRequest()
	request.recognitionLevel = .accurate
	request.usesLanguageCorrection = true
	// Works out the language itself, so mixed documents (for example Chinese and English) are read.
	request.automaticallyDetectsLanguage = true
	do {
		try VNImageRequestHandler(cgImage: cgImage, orientation: orientation, options: [:]).perform([request])
	} catch {
		fail("recognition failed: \(error.localizedDescription)")
	}
	return (request.results ?? []).compactMap { observation in
		guard let candidate = observation.topCandidates(1).first else { return nil }
		let angle = atan2(observation.topRight.y - observation.topLeft.y, observation.topRight.x - observation.topLeft.x) * 180 / .pi
		return Line(text: candidate.string, box: observation.boundingBox, angle: angle)
	}
}

/** How far the page is from upright, judged by its text and weighted towards longer lines: 0 is upright. */
func tilt(_ lines: [Line]) -> Double {
	var x = 0.0
	var y = 0.0
	for line in lines {
		let weight = Double(line.text.count)
		x += cos(line.angle * .pi / 180) * weight
		y += sin(line.angle * .pi / 180) * weight
	}
	return abs(atan2(y, x) * 180 / .pi)
}

// Photos of pages are often sideways. Vision still finds the text, but reads it
// less accurately and in the wrong order, so turn the page upright and read again.
var lines = recognize(.up)
if tilt(lines) > 45 {
	let candidates: [CGImagePropertyOrientation] = [.left, .right, .down]
	let attempts = candidates.map { recognize($0) }
	if let best = attempts.min(by: { tilt($0) < tilt($1) }), tilt(best) < tilt(lines) {
		lines = best
	}
}

// Vision reports boxes with the origin at the bottom left. Put the lines in
// reading order: top to bottom, and left to right within a row.
let sorted = lines.sorted { first, second in
	let sameRow = abs(first.box.midY - second.box.midY) < min(first.box.height, second.box.height) / 2
	return sameRow ? first.box.minX < second.box.minX : first.box.midY > second.box.midY
}

// Join pieces that share a row, so a table row or a line broken into columns reads as one line.
var output: [String] = []
var previous: CGRect?
for line in sorted {
	if let last = previous, abs(last.midY - line.box.midY) < min(last.height, line.box.height) / 2, !output.isEmpty {
		output[output.count - 1] += "  " + line.text
	} else {
		output.append(line.text)
	}
	previous = line.box
}
print(output.joined(separator: "\n"))
