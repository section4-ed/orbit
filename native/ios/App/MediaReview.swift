import AVKit
import CoreTransferable
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

// A picker URL expires as soon as its transfer finishes. Only own copies or capture outputs.
final class DraftMovie: Transferable, Sendable {
    let url: URL

    init(owning url: URL) { self.url = url }
    deinit { try? FileManager.default.removeItem(at: url) }

    private static func destination(_ ext: String) -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            .appendingPathExtension(ext)
    }

    static func copy(of file: MobileAttachment) async throws -> DraftMovie {
        let copy = DraftMovie(owning: destination(UTType(mimeType: file.mediaType)?.preferredFilenameExtension ?? "mov"))
        try file.data.write(to: copy.url, options: .completeFileProtection)
        return copy
    }

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            let copy = DraftMovie(owning: destination(received.file.pathExtension))
            try FileManager.default.copyItem(at: received.file, to: copy.url)
            return copy
        }
    }
}

extension PhotosPickerItem {
    var isMovie: Bool {
        supportedContentTypes.contains { $0.conforms(to: .movie) } &&
        !supportedContentTypes.contains { $0.conforms(to: .image) }
    }
}

// Keep the player alive while scrubbing. Release its file and audio when leaving the review.
private struct ClipPlayer: View {
    let clip: DraftMovie
    @State private var player = AVPlayer()

    var body: some View {
        VideoPlayer(player: player)
            .onAppear { player.replaceCurrentItem(with: AVPlayerItem(url: clip.url)) }
            .onDisappear {
                player.pause()
                player.replaceCurrentItem(with: nil)
            }
    }
}

private struct TrimEditor: UIViewControllerRepresentable {
    let clip: DraftMovie
    let finish: (Result<DraftMovie?, Error>) -> Void

    final class Coordinator: NSObject, UIVideoEditorControllerDelegate, UINavigationControllerDelegate {
        let editor: TrimEditor
        init(_ editor: TrimEditor) { self.editor = editor }

        func videoEditorController(_ controller: UIVideoEditorController, didSaveEditedVideoToPath path: String) {
            let url = URL(fileURLWithPath: path)
            editor.finish(.success(url == editor.clip.url ? editor.clip : DraftMovie(owning: url)))
        }

        func videoEditorControllerDidCancel(_ controller: UIVideoEditorController) { editor.finish(.success(nil)) }
        func videoEditorController(_ controller: UIVideoEditorController, didFailWithError error: Error) {
            editor.finish(.failure(error))
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context: Context) -> UIVideoEditorController {
        let editor = UIVideoEditorController()
        editor.delegate = context.coordinator
        editor.videoPath = clip.url.path
        editor.videoMaximumDuration = 0
        editor.videoQuality = .typeHigh
        return editor
    }
    func updateUIViewController(_ controller: UIVideoEditorController, context: Context) {}
}

struct MediaReview: View {
    let draft: MobileDraft
    var replacing: MobileDraft.Item?
    var photo: UIImage?
    var movie: DraftMovie?
    var aspect: CGFloat?
    var back = "Cancel"
    let dismiss: () -> Void
    let finish: () -> Void

    @State private var edit: DraftMovie?
    @State private var trimming = false
    @State private var turns = 0
    @State private var motion = false
    @State private var saving = false
    @State private var problem: String?
    @State private var zoom: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    private var clip: DraftMovie? { edit ?? movie }
    private var playing: Bool { photo == nil || motion }
    private var changed: Bool { edit != nil || turns != 0 }
    private var button: String {
        if replacing != nil { return changed ? "Save" : "Done" }
        return playing ? "Use Video" : "Use Photo"
    }

    var body: some View {
        VStack {
            if let photo, !playing {
                GeometryReader { box in
                    let ratio = aspect ?? photo.size.width / photo.size.height
                    let bounds = turns.isMultiple(of: 2) ? box.size : CGSize(width: box.size.height, height: box.size.width)
                    let width = min(bounds.width, bounds.height * ratio)
                    Image(uiImage: photo).resizable().scaledToFill()
                        .frame(width: width, height: width / ratio).clipped()
                        .rotationEffect(.degrees(Double(turns * 90)))
                        .scaleEffect(max(1, min(5, zoom * pinch)))
                        .position(x: box.size.width / 2, y: box.size.height / 2)
                }
                .clipped()
                .gesture(MagnifyGesture().updating($pinch) { value, scale, _ in scale = value.magnification }
                    .onEnded { zoom = max(1, min(5, zoom * $0.magnification)) })
                .onTapGesture(count: 2) { zoom = zoom > 1 ? 1 : 2 }
                .accessibilityLabel("Photo preview")
            } else if let clip {
                ClipPlayer(clip: clip).id(clip.url)
                    .fullScreenCover(isPresented: $trimming) {
                        TrimEditor(clip: clip) { result in
                            trimming = false
                            switch result {
                            case .success(let output): if let output { edit = output; problem = nil }
                            case .failure: problem = "Couldn’t trim this video. Your original is unchanged."
                            }
                        }.ignoresSafeArea()
                    }
            }
            if let problem { Text(problem).font(.footnote).multilineTextAlignment(.center) }
            if saving {
                ProgressView("Preparing attachment…")
                Button("Cancel") { saving = false }
            } else {
                if photo != nil && movie != nil {
                    Picker("Live Photo attachment", selection: $motion) {
                        Text("Still photo").tag(false)
                        Text("Motion clip").tag(true)
                    }.pickerStyle(.segmented)
                }
                HStack {
                    Button(back, action: dismiss)
                    Spacer()
                    if playing, let clip {
                        Button("Trim", systemImage: "scissors") {
                            guard UIVideoEditorController.canEditVideo(atPath: clip.url.path) else {
                                problem = "This video can’t be trimmed here."
                                return
                            }
                            trimming = true
                        }
                    } else {
                        Button("Rotate", systemImage: "rotate.left") {
                            turns = (turns + 3) % 4
                            zoom = 1
                        }.labelStyle(.iconOnly)
                    }
                    Spacer()
                    Button(button) {
                        if replacing != nil && !changed { finish() }
                        else { saving = true }
                    }.fontWeight(.semibold)
                }.buttonStyle(.borderless).controlSize(.large)
            }
        }
        .padding().background(.black).preferredColorScheme(.dark).tint(.white)
        .task(id: saving) {
            guard saving else { return }
            defer { if !Task.isCancelled { saving = false } }
            do {
                let limit = draft.remainingBytes + (replacing?.file.data.count ?? 0)
                let file: MobileAttachment
                if playing, let clip {
                    file = try await OrbitMovie.prepare(clip.url, limit: limit)
                } else if let photo {
                    file = try await AttachmentSource.captured(photo, aspect: aspect, turns: turns).read(limit)
                } else { throw AttachmentReadError.unreadable }
                try Task.checkCancellation()
                guard saving else { return }
                try draft.attach(file, replacing: replacing)
                draft.problem = nil
                finish()
            } catch AttachmentReadError.oversized {
                problem = playing ? "Trim the video to fit the 10 MB message limit." : "Remove another attachment to make room for the photo."
            } catch is CancellationError {
            } catch {
                problem = "Couldn’t prepare this attachment. Try another."
            }
        }
    }
}

// Keep the original selection order, including still images between clips.
struct LibraryReview: View {
    let draft: MobileDraft
    let selection: [PhotosPickerItem]
    let dismiss: () -> Void
    @State private var index = 0
    @State private var clip: DraftMovie?
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            if let clip {
                MediaReview(draft: draft, movie: clip, back: "Skip", dismiss: advance, finish: advance)
                    .id(index)
            } else {
                VStack {
                    if let error {
                        Text(error)
                        Button("Skip", action: advance)
                    } else { ProgressView("Loading selection…") }
                    Button("Cancel", action: dismiss)
                }
            }
        }
        .task(id: index) {
            guard clip == nil else { return }
            guard index < selection.count else { dismiss(); return }
            let item = selection[index]
            do {
                if item.isMovie {
                    guard let movie = try await item.loadTransferable(type: DraftMovie.self) else {
                        throw AttachmentReadError.unreadable
                    }
                    try Task.checkCancellation()
                    clip = movie
                } else {
                    let file = try await AttachmentSource.photo(item).read(draft.remainingBytes)
                    try Task.checkCancellation()
                    try draft.attach(file)
                    advance()
                }
            } catch is CancellationError {
            } catch { self.error = "Couldn’t add this item. Check the file and the 10 MB message limit." }
        }
    }

    private func advance() {
        clip = nil
        error = nil
        index += 1
    }
}

struct AttachmentReview: View {
    let draft: MobileDraft
    let item: MobileDraft.Item
    let dismiss: () -> Void
    @State private var clip: DraftMovie?
    @State private var photo: UIImage?
    @State private var failed = false

    var body: some View {
        VStack(spacing: 0) {
            if failed {
                Text("Couldn’t open this attachment.")
                Button("Done", action: dismiss)
            } else if clip != nil || photo != nil {
                MediaReview(draft: draft, replacing: item, photo: photo, movie: clip, dismiss: dismiss, finish: dismiss)
            } else { ProgressView() }
        }
        .task {
            if item.file.isInlineImage {
                photo = UIImage(data: item.file.data)
            } else {
                clip = try? await DraftMovie.copy(of: item.file)
            }
            failed = photo == nil && clip == nil
        }
    }
}

struct MediaThumbnail: View {
    let item: MobileDraft.Item
    @State private var poster: (CGImage, Double)?

    var body: some View {
        HStack(spacing: 4) {
            if let image = item.preview ?? poster?.0 {
                Image(uiImage: UIImage(cgImage: image)).resizable().scaledToFill()
                    .frame(width: 38, height: 38).clipped().cornerRadius(6)
            }
            if !item.file.isInlineImage {
                Image(systemName: "play.fill")
                if let poster {
                    Text(Duration.seconds(poster.1).formatted(.time(pattern: .minuteSecond)))
                        .monospacedDigit().font(.caption)
                }
            }
        }
        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        .accessibilityLabel("Preview \(item.file.name)")
        .task {
            guard !item.file.isInlineImage, poster == nil,
                  let clip = try? await DraftMovie.copy(of: item.file) else { return }
            defer { withExtendedLifetime(clip) {} }
            poster = try? await OrbitMovie.poster(clip.url)
        }
    }
}
