// Moves files and folders to the Trash the way macOS does, through
// FileManager.trashItem: the item goes to the Trash of its own disk, under a
// free name, as Finder would put it there.
//
// The assistant's delete tool runs this. It runs as a plain Node process, so
// Electron's shell.trashItem is out of its reach.
//
// Usage: trash <path>...

import Foundation

let arguments = CommandLine.arguments.dropFirst()
if arguments.contains("--version") {
	print("trash for Inhouse (FileManager.trashItem)")
	exit(0)
}
if arguments.isEmpty {
	FileHandle.standardError.write(Data("usage: trash <path>...\n".utf8))
	exit(2)
}

var failed = false
for path in arguments {
	do {
		var trashed: NSURL?
		try FileManager.default.trashItem(at: URL(fileURLWithPath: path), resultingItemURL: &trashed)
		if let location = trashed?.path { print(location) }
	} catch {
		FileHandle.standardError.write(Data("trash: \(path): \(error.localizedDescription)\n".utf8))
		failed = true
	}
}
exit(failed ? 1 : 0)
