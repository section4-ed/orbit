import CryptoKit
import SwiftUI

// Owned by one Device. No thumbnails, send drafts or downloads are written to disk.
@MainActor final class ConversationImages {
    private let cache = NSCache<NSString, NSData>()

    init() {
        cache.countLimit = 96
        cache.totalCostLimit = 32 * 1024 * 1024
    }

    private var generation = UUID()

    func clear() {
        generation = UUID()
        cache.removeAllObjects()
    }

    func remember(_ files: [MobileAttachment]?) {
        for file in files ?? [] where file.isInlineImage {
            let digest = Data(SHA256.hash(data: file.data)).base64EncodedString()
            cache.setObject(file.data as NSData, forKey: digest as NSString, cost: file.data.count)
        }
    }

    func bytes(_ ref: MessagePhoto, full: Bool, validate: () async throws -> Void = {}, fetch: () async throws -> Data) async throws -> Data {
        let key = ((full ? "full:" : "thumb:") + ref.id) as NSString
        let upload = ref.digest.flatMap { cache.object(forKey: $0 as NSString) }
        let current = generation
        if let saved = upload ?? cache.object(forKey: key) {
            if ref.history == true { try await validate() }
            guard generation == current else { throw PilotError.inactive }
            return saved as Data
        }
        let data = try await fetch()
        try Task.checkCancellation()
        guard current == generation, !data.isEmpty, data.count <= MobileAttachment.imageLimit
        else { throw PilotError.missingResponse }
        cache.setObject(data as NSData, forKey: key, cost: data.count)
        return data
    }
}

#if os(iOS)
extension ConversationImages {
    nonisolated static func decode(_ bytes: Data, full: Bool = true) async throws -> UIImage {
        try await Task.detached(priority: .userInitiated) {
            guard bytes.count <= MobileAttachment.imageLimit,
                  let source = CGImageSourceCreateWithData(bytes as CFData, nil),
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int,
                  let height = properties[kCGImagePropertyPixelHeight] as? Int,
                  (1...16384).contains(width), (1...16384).contains(height), width * height <= 40_000_000,
                  let pixels = thumbnail(from: source, maxPixels: full ? 3072 : 720)
            else { throw PilotError.missingResponse }
            return UIImage(cgImage: pixels)
        }.value
    }
}

struct ConversationGallery: View {
    let photos: [MessagePhoto]
    let sessionID: String
    @Environment(Device.self) private var device
    @State private var selected: MessagePhoto?
    @State private var share: ImageShare?
    @State private var notice: String?
    @State private var action: Task<Void, Never>?

    private var canAttach: Bool {
        let draft = device.session.composer
        return device.session.page?.session == sessionID && device.session.page?.attachments == true &&
            !device.session.busy && device.session.pending == nil && !draft.loading && !draft.isDictating &&
            draft.items.count < MobileAttachment.countLimit
    }

    private func attach(_ image: UIImage) {
        guard canAttach else { return }
        let draft = device.session.composer
        Task { await draft.add([.captured(image, aspect: nil, turns: 0)]) }
    }

    private func perform(_ ref: MessagePhoto, _ use: @escaping (UIImage) async -> Void) {
        action?.cancel()
        action = Task {
            do {
                let image = try await device.photo(ref, sessionID: sessionID, full: true)
                try Task.checkCancellation()
                await use(image)
            } catch {
                if !Task.isCancelled { notice = "Couldn’t load the image from your Mac." }
            }
        }
    }

    @ViewBuilder private func actions(for ref: MessagePhoto) -> some View {
        Button("Save to Photos", systemImage: "square.and.arrow.down") {
            perform(ref) { notice = await saveToPhotos($0) }
        }
        Button("Share", systemImage: "square.and.arrow.up") {
            perform(ref) { share = ImageShare(image: $0) }
        }
        Button("Copy Image", systemImage: "doc.on.doc") {
            perform(ref) { UIPasteboard.general.image = $0 }
        }
        if canAttach {
            Button("Attach to Reply", systemImage: "paperclip") { perform(ref) { attach($0) } }
        }
    }

    @ViewBuilder private func viewer(for ref: MessagePhoto) -> some View {
        if let index = photos.firstIndex(of: ref) {
            let add: ((UIImage) -> Void)? = canAttach ? { image in attach(image) } : nil
            ImageViewer(count: photos.count, initialIndex: index, load: { [photos] page in
                try await device.photo(photos[page], sessionID: sessionID, full: true)
            }, attach: add)
        }
    }

    private var grid: some View {
        let single = photos.count == 1
        let columns = Array(repeating: GridItem(.flexible(), spacing: 4), count: single ? 1 : 2)
        return LazyVGrid(columns: columns, spacing: 4) {
            ForEach(photos) { ref in
                ConversationThumbnail(ref: ref, sessionID: sessionID, single: single, open: { selected = ref })
                    .accessibilityLabel("Image \((photos.firstIndex(of: ref) ?? 0) + 1) of \(photos.count)")
                    .contextMenu { actions(for: ref) }
            }
        }
    }

    var body: some View {
        grid
        .frame(maxWidth: 460)
        .onDisappear { action?.cancel() }
        .fullScreenCover(item: $selected) { ref in viewer(for: ref) }
        .sheet(item: $share) { $0 }
        .alert("Conversation image", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
            Button("OK") { notice = nil }
        } message: { Text(notice ?? "") }
    }
}

private struct ConversationThumbnail: View {
    let ref: MessagePhoto
    let sessionID: String
    let single: Bool
    let open: () -> Void
    @Environment(Device.self) private var device
    @Environment(\.scenePhase) private var phase
    @State private var image: UIImage?
    @State private var visible = false
    @State private var failed = false
    @State private var retry = 0

    private struct Load: Equatable {
        let ref: MessagePhoto
        let online: Bool
        let retry: Int
    }

    var body: some View {
        let active = visible && phase == .active && !device.showingSettings
        let request = active ? Load(ref: ref, online: device.online && !device.recovering, retry: retry) : nil
        Button {
            if failed { retry += 1 } else { open() }
        } label: {
            Color.secondary.opacity(0.09)
                .aspectRatio(single ? 1.35 : 1, contentMode: .fit)
                .overlay {
                    if let image {
                        Image(uiImage: image).resizable().aspectRatio(contentMode: single ? .fit : .fill)
                    } else if failed {
                        Label(device.online ? "Retry image" : "Mac offline", systemImage: "arrow.clockwise")
                            .font(.footnote).padding(6)
                    } else { ProgressView() }
                }
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(failed ? "Retry loading" : "Open full screen")
        .onGeometryChange(for: Bool.self) { proxy in
            guard let viewport = proxy.bounds(of: .scrollView) else { return true }
            return viewport.intersects(CGRect(origin: .zero, size: proxy.size))
        } action: { visible = $0 }
        .task(id: request) {
            guard let request else { image = nil; return }
            guard image == nil else { return }
            failed = false
            do {
                let value = try await device.photo(request.ref, sessionID: sessionID, full: false)
                try Task.checkCancellation()
                image = value
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
    }
}
#endif
