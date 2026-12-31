#if os(iOS)
import Photos
import SwiftUI
import UIKit

struct ImageViewer: View {
    let count: Int
    let initialIndex: Int
    let load: @MainActor (Int) async throws -> UIImage
    let attach: ((UIImage) -> Void)?

    @Environment(\.dismiss) private var dismiss
    @State private var position: Int?
    @State private var images: [Int: UIImage] = [:]
    @State private var failedPage: Int?
    @State private var retry = 0
    @State private var zoomedPage: Int?
    @State private var share: ImageShare?
    @State private var saving = false
    @State private var photoMessage: String?

    init(count: Int, initialIndex: Int, load: @escaping @MainActor (Int) async throws -> UIImage,
         attach: ((UIImage) -> Void)?) {
        self.count = count
        self.initialIndex = initialIndex
        self.load = load
        self.attach = attach
        _position = State(initialValue: Self.page(initialIndex, count: count))
    }

    private static func page(_ index: Int, count: Int) -> Int? {
        guard count > 0 else { return nil }
        return min(max(index, 0), count - 1)
    }

    var body: some View {
        let current = Self.page(position ?? initialIndex, count: count)
        let request = LoadRequest(page: current, retry: retry)

        ZStack {
            Color.black.ignoresSafeArea()

            if let current {
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 0) {
                        ForEach(0..<count, id: \.self) { index in
                            page(index, current: current)
                                .containerRelativeFrame([.horizontal, .vertical])
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollIndicators(.hidden)
                .scrollTargetBehavior(.paging)
                .scrollPosition(id: $position)
                .scrollDisabled(zoomedPage == current)
                .ignoresSafeArea()
            } else {
                Text("No images available")
            }
        }
        .overlay(alignment: .top) { controls(current) }
        .preferredColorScheme(.dark)
        .accessibilityAction(.escape) { dismiss() }
        .task(id: request) { await loadPage(request.page) }
        .sheet(item: $share) { $0 }
        .alert("Save to Photos", isPresented: Binding(
            get: { photoMessage != nil },
            set: { if !$0 { photoMessage = nil } }
        )) {
            Button("OK", role: .cancel) { photoMessage = nil }
        } message: {
            Text(photoMessage ?? "")
        }
    }

    private func page(_ index: Int, current: Int) -> some View {
        ZStack {
            ZoomableImage(image: images[index], isCurrent: index == current, dismiss: { dismiss() }) { zoomed in
                if zoomed, index == Self.page(position ?? initialIndex, count: count) {
                    zoomedPage = index
                } else if zoomedPage == index {
                    zoomedPage = nil
                }
            }

            if index == current, images[index] == nil {
                if failedPage == index {
                    VStack(spacing: 12) {
                        Text("Couldn’t load this image.")
                        Button("Try Again") {
                            failedPage = nil
                            retry += 1
                        }
                        .buttonStyle(.bordered)
                    }
                } else {
                    ProgressView().accessibilityLabel("Loading image")
                }
            }
        }
        .accessibilityHidden(index != current)
    }

    private func controls(_ current: Int?) -> some View {
        HStack {
            Button { dismiss() } label: {
                controlIcon("xmark")
            }
            .accessibilityLabel("Close image viewer")

            Spacer()

            if let current, count > 1 {
                Text("\(current + 1) of \(count)")
                    .font(.subheadline.monospacedDigit())
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(.black.opacity(0.65), in: Capsule())
                    .accessibilityLabel("Image \(current + 1) of \(count)")
                    .accessibilityAdjustableAction { direction in
                        switch direction {
                        case .increment: movePage(from: current, by: 1)
                        case .decrement: movePage(from: current, by: -1)
                        @unknown default: break
                        }
                    }
            }

            Spacer()

            if let current, let image = images[current] {
                Menu {
                    Button { share = ImageShare(image: image) } label: {
                        Label("Share", systemImage: "square.and.arrow.up")
                    }
                    Button {
                        UIPasteboard.general.image = image
                        UIAccessibility.post(notification: .announcement, argument: "Image copied")
                    } label: {
                        Label("Copy Image", systemImage: "doc.on.doc")
                    }
                    Button {
                        saving = true
                        Task { photoMessage = await saveToPhotos(image); saving = false }
                    } label: {
                        Label("Save to Photos", systemImage: "square.and.arrow.down")
                    }
                    .disabled(saving)

                    if let attach {
                        Button {
                            attach(image)
                            dismiss()
                        } label: {
                            Label("Attach Image", systemImage: "paperclip")
                        }
                    }
                } label: {
                    controlIcon("ellipsis")
                }
                .accessibilityLabel("Image actions")
            } else {
                Color.clear.frame(width: 44, height: 44)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(.white)
        .buttonStyle(.plain)
        .padding(.horizontal, 12)
        .padding(.top, 6)
    }

    private func controlIcon(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 17, weight: .semibold))
            .frame(width: 44, height: 44)
            .background(.black.opacity(0.65), in: Circle())
            .contentShape(Circle())
    }

    private func movePage(from index: Int, by offset: Int) {
        guard let next = Self.page(index + offset, count: count), next != index else { return }
        zoomedPage = nil
        withAnimation { position = next }
    }

    private struct LoadRequest: Equatable {
        let page: Int?
        let retry: Int
    }

    private func loadPage(_ index: Int?) async {
        guard !Task.isCancelled, index == Self.page(position ?? initialIndex, count: count) else { return }
        guard let index else {
            images.removeAll()
            failedPage = nil
            return
        }

        // Keep the current page and recently opened neighbors available while paging.
        let nearby = images.filter { $0.key < count && abs($0.key - index) <= 1 }
        if nearby.count != images.count { images = nearby }
        failedPage = nil
        guard images[index] == nil else { return }

        do {
            let image = try await load(index)
            try Task.checkCancellation()
            guard index == Self.page(position ?? initialIndex, count: count) else { return }
            if image.size.width > 0, image.size.height > 0 {
                images[index] = image
            } else {
                failedPage = index
            }
        } catch {
            guard !Task.isCancelled, index == Self.page(position ?? initialIndex, count: count) else { return }
            failedPage = index
        }
    }
}

@MainActor func saveToPhotos(_ image: UIImage) async -> String {
    guard let usage = Bundle.main.object(forInfoDictionaryKey: "NSPhotoLibraryAddUsageDescription") as? String,
          !usage.isEmpty else {
        return "Saving to Photos is unavailable."
    }

    let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
    guard status == .authorized || status == .limited else {
        return "Allow Orbit to add photos in Settings to save this image."
    }

    do {
        try await PHPhotoLibrary.shared().performChanges {
            PHAssetChangeRequest.creationRequestForAsset(from: image)
        }
        return "Image saved to Photos."
    } catch {
        return "Couldn’t save this image to Photos."
    }
}

struct ImageShare: UIViewControllerRepresentable, Identifiable {
    let id = UUID()
    let image: UIImage

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [image], applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

private struct ZoomableImage: UIViewRepresentable {
    let image: UIImage?
    let isCurrent: Bool
    let dismiss: () -> Void
    let zoomChanged: (Bool) -> Void

    func makeUIView(context: Context) -> ImageZoomScrollView { ImageZoomScrollView() }

    func updateUIView(_ view: ImageZoomScrollView, context: Context) {
        view.dismissImage = isCurrent ? dismiss : nil
        view.zoomChanged = zoomChanged
        view.show(image, isCurrent: isCurrent)
    }
}

private final class ImageZoomScrollView: UIScrollView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
    private let photo = UIImageView()
    private var layoutSize: CGSize = .zero
    private var reportedZoom = false

    var dismissImage: (() -> Void)?
    var zoomChanged: ((Bool) -> Void)?
    private var isZoomed: Bool { zoomScale > minimumZoomScale + 0.01 }

    init() {
        super.init(frame: .zero)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 4
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        photo.contentMode = .scaleAspectFit
        photo.isAccessibilityElement = true
        photo.accessibilityLabel = "Image"
        photo.accessibilityTraits = .image
        addSubview(photo)

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(toggleZoom(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)

        let swipe = UISwipeGestureRecognizer(target: self, action: #selector(swipeDown))
        swipe.direction = .down
        swipe.delegate = self
        addGestureRecognizer(swipe)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func show(_ image: UIImage?, isCurrent: Bool) {
        if photo.image !== image {
            photo.image = image
            photo.isHidden = image == nil
            layoutSize = .zero
            setNeedsLayout()
        }
        if !isCurrent, isZoomed { setZoomScale(minimumZoomScale, animated: false) }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let size = bounds.size
        guard size != layoutSize, size.width > 0, size.height > 0 else { return }
        layoutSize = size

        setZoomScale(minimumZoomScale, animated: false)
        if let imageSize = photo.image?.size, imageSize.width > 0, imageSize.height > 0 {
            let scale = min(size.width / imageSize.width, size.height / imageSize.height)
            photo.frame = CGRect(origin: .zero, size: CGSize(width: imageSize.width * scale,
                                                            height: imageSize.height * scale))
        } else {
            photo.frame = .zero
        }
        contentSize = photo.frame.size
        centerPhoto()
        contentOffset = CGPoint(x: -contentInset.left, y: -contentInset.top)
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        // At fit scale the enclosing horizontal pager owns the pan.
        if gestureRecognizer === panGestureRecognizer, !isZoomed { return false }
        if gestureRecognizer is UISwipeGestureRecognizer, isZoomed || dismissImage == nil { return false }
        return super.gestureRecognizerShouldBegin(gestureRecognizer)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer is UISwipeGestureRecognizer, let pager = otherGestureRecognizer.view as? UIScrollView else {
            return false
        }
        return pager !== self && otherGestureRecognizer === pager.panGestureRecognizer
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { photo.image == nil ? nil : photo }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerPhoto()
        guard reportedZoom != isZoomed else { return }
        reportedZoom = isZoomed
        // Layout and page changes can also reset the zoom during a SwiftUI update.
        Task { @MainActor [weak self] in
            guard let self else { return }
            zoomChanged?(isZoomed)
        }
    }

    private func centerPhoto() {
        let x = max(0, (bounds.width - contentSize.width) / 2)
        let y = max(0, (bounds.height - contentSize.height) / 2)
        let inset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
        if contentInset != inset { contentInset = inset }
    }

    @objc private func toggleZoom(_ gesture: UITapGestureRecognizer) {
        guard photo.image != nil else { return }
        if isZoomed {
            setZoomScale(minimumZoomScale, animated: true)
        } else {
            let point = gesture.location(in: photo)
            let scale = maximumZoomScale / 2
            let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
            zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2,
                            width: size.width, height: size.height), animated: true)
        }
    }

    @objc private func swipeDown() {
        if !isZoomed { dismissImage?() }
    }
}
#endif
