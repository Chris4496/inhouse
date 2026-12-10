// Text recognition for images and scanned PDFs, using the Vision and PDFKit frameworks on macOS.
//
// pi's read tool runs `tesseract <image> stdout --psm 6` when the model
// cannot see images, and enhanced-read falls back to this for scanned PDFs
// that have no embedded text layer. Recognition runs on the device; nothing is sent anywhere.
//
// Usage: tesseract <image-or-pdf> stdout [options ignored]

import AppKit
import Foundation
import PDFKit
import Vision

func fail(_ message: String) -> Never {
	FileHandle.standardError.write(Data("ocr: \(message)\n".utf8))
	exit(1)
}

let arguments = CommandLine.arguments.dropFirst()
if arguments.contains("--version") {
	print("tesseract-compatible OCR for Inhouse (macOS Vision)")
	exit(0)
}
guard let path = arguments.first(where: { !$0.hasPrefix("-") }) else {
	fail("usage: tesseract <image> stdout")
}

struct Line {
	let text: String
	let box: CGRect
	/** Direction the text runs in, as an angle: 0 for upright, ±90 for sideways, 180 for upside down. */
	let angle: Double
}

func recognize(_ cgImage: CGImage, _ orientation: CGImagePropertyOrientation) -> [Line] {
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

func recognizeImage(_ cgImage: CGImage) -> String {
	// Photos of pages are often sideways. Vision still finds the text, but reads it
	// less accurately and in the wrong order, so turn the page upright and read again.
	var lines = recognize(cgImage, .up)
	if tilt(lines) > 45 {
		let candidates: [CGImagePropertyOrientation] = [.left, .right, .down]
		let attempts = candidates.map { recognize(cgImage, $0) }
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
	return output.joined(separator: "\n")
}

func renderPdfPage(_ page: PDFPage) -> CGImage? {
	let bounds = page.bounds(for: .mediaBox)
	guard bounds.width > 0 && bounds.height > 0 else { return nil }
	let maxDim: CGFloat = 2400
	let scale = min(2.0, maxDim / max(bounds.width, bounds.height))
	let width = max(1, Int(bounds.width * scale))
	let height = max(1, Int(bounds.height * scale))
	let colorSpace = CGColorSpaceCreateDeviceRGB()
	guard let context = CGContext(
		data: nil,
		width: width,
		height: height,
		bitsPerComponent: 8,
		bytesPerRow: 0,
		space: colorSpace,
		bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
	) else {
		return nil
	}
	context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
	context.fill(CGRect(x: 0, y: 0, width: width, height: height))
	context.scaleBy(x: scale, y: scale)
	page.draw(with: .mediaBox, to: context)
	return context.makeImage()
}

if path.lowercased().hasSuffix(".pdf") {
	guard let doc = PDFDocument(url: URL(fileURLWithPath: path)) else {
		fail("cannot open PDF: \(path)")
	}
	let maxPages = 50
	let count = min(doc.pageCount, maxPages)
	var sections: [String] = []
	for index in 0..<count {
		autoreleasepool {
			guard let page = doc.page(at: index), let cgImage = renderPdfPage(page) else { return }
			let text = recognizeImage(cgImage).trimmingCharacters(in: .whitespacesAndNewlines)
			if !text.isEmpty {
				sections.append("## Page \(index + 1)\n\(text)")
			}
		}
	}
	if doc.pageCount > maxPages {
		sections.append("[OCR stopped at page \(maxPages) of \(doc.pageCount).]")
	}
	print(sections.joined(separator: "\n\n"))
} else {
	guard let image = NSImage(contentsOfFile: path),
		let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
	else {
		fail("cannot open image: \(path)")
	}
	print(recognizeImage(cgImage))
}
