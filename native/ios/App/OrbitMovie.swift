import AVFoundation
import Foundation
import os

enum OrbitMovie {
    static func prepare(_ url: URL, limit: Int) async throws -> MobileAttachment {
        do {
            try Task.checkCancellation()
            let budget = min(limit, MobileAttachment.totalLimit)
            guard budget > 0 else { throw AttachmentReadError.oversized }
            let asset = try localAsset(url)
            let duration = try await asset.load(.duration)
            let videoTracks = try await asset.loadTracks(withMediaType: .video)
            let audioTracks = try await asset.loadTracks(withMediaType: .audio)
            guard duration.seconds.isFinite, duration.seconds > 0,
                  videoTracks.count == 1, let video = videoTracks.first,
                  audioTracks.count <= 1 else { throw AttachmentReadError.unreadable }

            // A fresh composition carries the media and its timing, without source metadata tracks.
            let composition = AVMutableComposition()
            let picture = try await insert(video, into: composition)
            let (size, transform) = try await video.load(.naturalSize, .preferredTransform)
            let bounds = CGRect(origin: .zero, size: size).applying(transform)
            guard bounds.width.isFinite, bounds.height.isFinite, bounds.width > 0, bounds.height > 0 else {
                throw AttachmentReadError.unreadable
            }
            composition.naturalSize = bounds.size
            picture.preferredTransform = transform.concatenating(
                CGAffineTransform(translationX: -bounds.minX, y: -bounds.minY)
            )
            if let audio = audioTracks.first {
                _ = try await insert(audio, into: composition)
            }
            if composition.duration < duration {
                composition.insertEmptyTimeRange(CMTimeRange(start: composition.duration, end: duration))
            }

            var presets = [AVAssetExportPreset1920x1080, AVAssetExportPreset1280x720,
                           AVAssetExportPreset960x540, AVAssetExportPreset640x480,
                           AVAssetExportPresetLowQuality]
            let compatibleVideo = try await usesCodec(video, kCMVideoCodecType_H264)
            let compatibleAudio = try await usesCodec(audioTracks.first, kAudioFormatMPEG4AAC)
            let sourceSize = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? Int.max
            if compatibleVideo && compatibleAudio && sourceSize <= budget {
                presets.insert(AVAssetExportPresetPassthrough, at: 0)
            }

            try Task.checkCancellation()
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            defer { try? FileManager.default.removeItem(at: directory) }
            let output = directory.appendingPathComponent("Video.mp4")

            var rendering: AVVideoComposition?
            var exceededBudget = false
            for preset in presets {
                try Task.checkCancellation()
                guard let session = AVAssetExportSession(asset: composition, presetName: preset),
                      (await session.compatibleFileTypes).contains(.mp4) else { continue }
                defer { try? FileManager.default.removeItem(at: output) }
                session.directoryForTemporaryFiles = directory
                session.metadata = []
                session.shouldOptimizeForNetworkUse = true
                session.timeRange = CMTimeRange(start: .zero, duration: duration)
                // AVFoundation treats this as a soft ceiling. Verify on-disk bytes and timing.
                session.fileLengthLimit = Int64(budget)
                let size: Int
                do {
                    if preset != AVAssetExportPresetPassthrough {
                        // With compatible source codecs, a preset can otherwise copy samples unchanged.
                        if rendering == nil {
                            rendering = try await AVVideoComposition.videoComposition(withPropertiesOf: composition)
                        }
                        session.videoComposition = rendering
                    }
                    try await export(session, to: output)
                    try Task.checkCancellation()
                    size = try output.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                    guard size > 0 else { continue }
                    guard size <= budget else {
                        exceededBudget = true
                        continue
                    }
                    guard try await isComplete(output, duration: duration, video: video, audio: audioTracks.first)
                    else { continue }
                } catch {
                    try Task.checkCancellation()
                    exceededBudget = exceededBudget || reachedSizeLimit(error)
                    continue
                }
                try Task.checkCancellation()

                // Read no more than the accepted file size plus one byte.
                let handle = try FileHandle(forReadingFrom: output)
                defer { try? handle.close() }
                let data = try handle.read(upToCount: size + 1) ?? Data()
                guard data.count == size else { throw AttachmentReadError.unreadable }
                try Task.checkCancellation()
                return MobileAttachment(mediaType: "video/mp4", name: output.lastPathComponent, data: data)
            }
            try Task.checkCancellation()
            throw exceededBudget ? AttachmentReadError.oversized : AttachmentReadError.unreadable
        } catch {
            try Task.checkCancellation()
            throw (error as? AttachmentReadError) ?? .unreadable
        }
    }

    static func poster(_ url: URL) async throws -> (CGImage, Double) {
        do {
            try Task.checkCancellation()
            let asset = try localAsset(url)
            let duration = try await asset.load(.duration).seconds
            let tracks = try await asset.loadTracks(withMediaType: .video)
            guard duration.isFinite, duration > 0, let video = tracks.first else {
                throw AttachmentReadError.unreadable
            }
            let start = try await video.load(.timeRange).start
            let generator = AVAssetImageGenerator(asset: asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: 320, height: 320)
            let callbacks = CallbackObject(value: generator)
            let image: CGImage = try await request(cancel: { callbacks.value.cancelAllCGImageGeneration() }) { finish in
                callbacks.value.generateCGImageAsynchronously(for: start) { image, _, error in
                    if let image {
                        finish(.success(image))
                    } else {
                        finish(.failure(error ?? AttachmentReadError.unreadable))
                    }
                }
            }
            return (image, duration)
        } catch {
            try Task.checkCancellation()
            throw AttachmentReadError.unreadable
        }
    }

    private static func localAsset(_ url: URL) throws -> AVURLAsset {
        guard url.isFileURL, try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
            throw AttachmentReadError.unreadable
        }
        return AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    }

    private static func insert(
        _ source: AVAssetTrack, into composition: AVMutableComposition
    ) async throws -> AVMutableCompositionTrack {
        let range = try await source.load(.timeRange)
        guard range.isValid, range.start >= .zero, range.duration.seconds.isFinite, range.duration > .zero,
              let track = composition.addMutableTrack(withMediaType: source.mediaType,
                                                      preferredTrackID: kCMPersistentTrackID_Invalid) else {
            throw AttachmentReadError.unreadable
        }
        try track.insertTimeRange(range, of: source, at: range.start)
        return track
    }

    private static func usesCodec(_ track: AVAssetTrack?, _ codec: FourCharCode) async throws -> Bool {
        guard let track else { return true }
        let formats = try await track.load(.formatDescriptions)
        return !formats.isEmpty && formats.allSatisfy { CMFormatDescriptionGetMediaSubType($0) == codec }
    }

    private static func isComplete(
        _ url: URL, duration: CMTime, video: AVAssetTrack, audio: AVAssetTrack?
    ) async throws -> Bool {
        // Export can round timestamps to a different timescale. Check both timeline edges,
        // including the audio, before accepting the result of a size-constrained export.
        let rounding = 0.005
        let result = try localAsset(url)
        let actual = try await result.load(.duration)
        guard abs((actual - duration).seconds) <= rounding else { return false }
        for source in [video, audio].compactMap({ $0 }) {
            let tracks = try await result.loadTracks(withMediaType: source.mediaType)
            guard tracks.count == 1, let track = tracks.first else { return false }
            let expected = try await source.load(.timeRange)
            let range = try await track.load(.timeRange)
            guard (range.start - expected.start).seconds <= rounding,
                  (expected.end - range.end).seconds <= rounding else { return false }
        }
        return true
    }

    private static func reachedSizeLimit(_ error: any Error) -> Bool {
        var current = error as NSError
        for _ in 0..<4 {
            if current.domain == AVFoundationErrorDomain && current.code == AVError.maximumFileSizeReached.rawValue {
                return true
            }
            guard let underlying = current.userInfo[NSUnderlyingErrorKey] as? NSError else { break }
            current = underlying
        }
        return false
    }

    private static func export(_ session: AVAssetExportSession, to url: URL) async throws {
        try Task.checkCancellation()
        if #available(iOS 18, macOS 15, *) {
            try await session.export(to: url, as: .mp4)
        } else {
            try await legacyExport(session, to: url)
        }
    }

    @available(iOS, deprecated: 18)
    @available(macOS, deprecated: 15)
    private static func legacyExport(_ session: AVAssetExportSession, to url: URL) async throws {
        session.outputURL = url
        session.outputFileType = .mp4
        let callbacks = CallbackObject(value: session)
        try await request(cancel: { callbacks.value.cancelExport() }) { finish in
            callbacks.value.exportAsynchronously {
                if callbacks.value.status == .completed {
                    finish(.success(()))
                } else {
                    finish(.failure(callbacks.value.error ?? AttachmentReadError.unreadable))
                }
            }
        }
    }

    // These AVFoundation objects are configured before registration. Only their callback
    // API and cancellation are used across threads, with start and cancel serialized below.
    private struct CallbackObject<Value>: @unchecked Sendable {
        let value: Value
    }

    private static func request<Value: Sendable>(
        cancel: @escaping @Sendable () -> Void,
        start: @Sendable (@escaping @Sendable (Result<Value, any Error>) -> Void) -> Void
    ) async throws -> Value {
        // Serialize cancellation with registration so it can't miss a request that is just starting.
        let cancelled = OSAllocatedUnfairLock(initialState: false)
        let value: Value = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                cancelled.withLock { isCancelled in
                    if isCancelled {
                        continuation.resume(throwing: CancellationError())
                    } else {
                        start { continuation.resume(with: $0) }
                    }
                }
            }
        } onCancel: {
            cancelled.withLock { isCancelled in
                isCancelled = true
                cancel()
            }
        }
        try Task.checkCancellation()
        return value
    }
}
