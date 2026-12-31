import Foundation
import ImageIO
import UniformTypeIdentifiers

// Only bytes from an already authorized attachment enter this helper. No paths or network URLs.
func preview(_ input: Data, full: Bool) -> Data? {
    guard let source = CGImageSourceCreateWithData(input as CFData, nil),
          let type = CGImageSourceGetType(source) as String?,
          [UTType.png, .jpeg, .gif, .webP].contains(where: { $0.identifier == type }),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0, width <= 16384, height <= 16384, width * height <= 40_000_000 else { return nil }

    for size in full ? [3072, 2048, 1024] : [720, 360] {
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: size
        ] as CFDictionary) else { return nil }
        let output = NSMutableData()
        let format: UTType = properties[kCGImagePropertyHasAlpha] as? Bool == true ? .png : .jpeg
        guard let destination = CGImageDestinationCreateWithData(output, format.identifier as CFString, 1, nil)
        else { return nil }
        CGImageDestinationAddImage(destination, image, [
            kCGImageDestinationLossyCompressionQuality: full ? 0.94 : 0.82
        ] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        if output.length <= (full ? 5 * 1024 * 1024 : 640 * 1024) { return output as Data }
    }
    return nil
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let data = preview(input, full: CommandLine.arguments.last == "full") else { exit(1) }
FileHandle.standardOutput.write(data)
