import AVKit
import SwiftUI

private struct Viewfinder: UIViewRepresentable {
    let session: AVCaptureSession
    let ready: Bool
    let take: () -> Void
    let focus: (CGPoint, CGPoint) -> Void
    let rotate: (CGFloat) -> Void

    final class Preview: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
        var focus: ((CGPoint, CGPoint) -> Void)?
        var rotate: ((CGFloat) -> Void)?
        var lastAngle: CGFloat?
        var shutter: (() -> Void)?

        override func layoutSubviews() {
            super.layoutSubviews()
            guard let scene = window?.windowScene else { return }
            let orientation: UIInterfaceOrientation
            if #available(iOS 26, *) { orientation = scene.effectiveGeometry.interfaceOrientation }
            else { orientation = scene.interfaceOrientation }
            let angle: CGFloat = switch orientation {
            case .landscapeLeft: 180
            case .landscapeRight: 0
            case .portraitUpsideDown: 270
            default: 90
            }
            if let connection = preview.connection, connection.isVideoRotationAngleSupported(angle) {
                connection.videoRotationAngle = angle
            }
            if lastAngle != angle {
                lastAngle = angle
                DispatchQueue.main.async { [weak self] in self?.rotate?(angle) }
            }
        }

        @objc func tapped(_ gesture: UITapGestureRecognizer) {
            let point = gesture.location(in: self)
            focus?(preview.captureDevicePointConverted(fromLayerPoint: point), point)
        }
    }

    func makeUIView(context: Context) -> Preview {
        let view = Preview()
        view.preview.videoGravity = .resizeAspectFill
        view.preview.session = session
        if #available(iOS 17.2, *) {
            view.addInteraction(AVCaptureEventInteraction { [weak view] event in
                if event.phase == .ended { view?.shutter?() }
            })
        }
        view.addGestureRecognizer(UITapGestureRecognizer(target: view, action: #selector(Preview.tapped)))
        return view
    }

    func updateUIView(_ view: Preview, context: Context) {
        if #available(iOS 17.2, *) {
            view.shutter = ready ? take : nil
            for case let event as AVCaptureEventInteraction in view.interactions { event.isEnabled = ready }
        }
        view.focus = focus
        view.rotate = rotate
        view.setNeedsLayout()
    }
}

struct CameraPicker: View {
    let draft: MobileDraft
    @Binding var active: MobileDraft?
    @Environment(\.scenePhase) private var phase
    @State private var camera = OrbitCapture()
    @State private var angle: CGFloat = 90
    @State private var photo: UIImage?
    @State private var movie: DraftMovie?
    @State private var aspect: Aspect = .standard
    @State private var delay = 0
    @State private var countdown = 0
    @State private var action: Task<Void, Never>?
    @State private var error: String?
    @State private var recordingStart: Date?
    @State private var focusPoint: CGPoint?
    @State private var initialZoom: CGFloat?
    @State private var zoom: CGFloat?
    @State private var exposure: Float?
    @State private var feedback = 0

    private enum Aspect: String, CaseIterable {
        case standard = "4:3", square = "1:1", wide = "16:9"
        var ratio: CGFloat {
            switch self { case .standard: 3 / 4; case .square: 1; case .wide: 9 / 16 }
        }
    }

    private var reviewing: Bool { photo != nil || movie != nil }
    private var ratio: CGFloat {
        let value = camera.mode == .video ? Aspect.wide.ratio : aspect.ratio
        return angle == 0 || angle == 180 ? 1 / value : value
    }
    private var ready: Bool {
        camera.isRunning && !camera.isInterrupted && !camera.isCapturing && action == nil && phase == .active
    }
    private var modes: [OrbitCapture.Mode] { camera.isPortraitSupported ? [.video, .photo, .portrait] : [.video, .photo] }

    var body: some View {
        VStack(spacing: 0) {
            if reviewing {
                MediaReview(draft: draft, photo: photo, movie: movie, aspect: ratio, back: "Retake") {
                    photo = nil
                    movie = nil
                } finish: { close() }
            } else {
                controls
                    .task {
                        do { try await camera.start() }
                        catch is CancellationError {}
                        catch { self.error = error.localizedDescription }
                    }
                    .onChange(of: camera.hasRecordingResult) { _, available in
                        if available { take() }
                    }
                    .onChange(of: camera.runtimeError?.localizedDescription) { _, message in error = message }
            }
        }
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .foregroundStyle(.white).tint(.yellow)
        .onDisappear {
            action?.cancel()
            Task { await camera.stop() }
        }
    }

    private var controls: some View {
        GeometryReader { box in
            let landscape = box.size.width > box.size.height
            let layout = landscape ? AnyLayout(HStackLayout()) : AnyLayout(VStackLayout())
            layout {
                if !landscape { topBar.opacity(camera.cameraControlsAreFullscreen ? 0 : 1) }
                ZStack {
                    finder
                    if countdown > 0 { Text("\(countdown)").font(.largeTitle.bold()).shadow(radius: 3) }
                    if camera.isInterrupted { Text("Camera interrupted").padding().background(.black.opacity(0.7)) }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                VStack(spacing: 6) {
                    if landscape { topBar.opacity(camera.cameraControlsAreFullscreen ? 0 : 1) }
                    if let error { Text(error).font(.footnote).multilineTextAlignment(.center) }
                    lenses
                    modeStrip
                    shutterRow
                }
                .frame(width: landscape ? min(300, box.size.width * 0.45) : nil)
            }
        }
        .sensoryFeedback(.selection, trigger: feedback)
        .onChange(of: camera.exposureBias) { _, _ in exposure = nil }
        .onChange(of: phase) { _, new in
            if new != .active && countdown > 0 { action?.cancel() }
        }
    }

    private var finder: some View {
        Viewfinder(session: camera.session, ready: ready, take: take) { devicePoint, point in
            focusPoint = point
            Task { try? await camera.focus(at: devicePoint) }
        } rotate: { angle = $0 }
        .aspectRatio(ratio, contentMode: .fit)
        .clipped()
        .overlay {
            if let point = focusPoint {
                Rectangle().stroke(.yellow, lineWidth: 1).frame(width: 66, height: 66)
                    .position(point).allowsHitTesting(false)
            }
        }
        .overlay(alignment: .bottom) {
            if focusPoint != nil {
                HStack {
                    Image(systemName: "sun.min")
                    Slider(value: Binding(get: { exposure ?? camera.exposureBias }, set: { exposure = $0 }), in: -2...2)
                        .accessibilityLabel("Exposure")
                    Image(systemName: "sun.max")
                }.padding(.horizontal).background(.black.opacity(0.5), in: Capsule()).padding()
            }
        }
        .simultaneousGesture(MagnifyGesture().onChanged { value in
            if initialZoom == nil { initialZoom = camera.zoomFactor }
            zoom = (initialZoom ?? 1) * value.magnification
        }.onEnded { _ in initialZoom = nil })
        .simultaneousGesture(DragGesture(minimumDistance: 40).onEnded { value in
            guard abs(value.translation.width) > abs(value.translation.height),
                  let current = modes.firstIndex(of: camera.mode) else { return }
            let next = current + (value.translation.width < 0 ? 1 : -1)
            if modes.indices.contains(next) { switchTo(modes[next]) }
        })
        .task(id: zoom) { if let zoom { try? await camera.setZoom(zoom) } }
        .task(id: exposure) { if let exposure { try? await camera.setExposure(exposure) } }
    }

    private var topBar: some View {
        HStack {
            if camera.isFlashAvailable {
                Menu {
                    Button("Auto") { camera.flashMode = .auto }
                    Button("On") { camera.flashMode = .on }
                    Button("Off") { camera.flashMode = .off }
                } label: {
                    icon(camera.flashMode == .off ? "bolt.slash" : camera.flashMode == .auto ? "bolt.badge.automatic" : "bolt.fill", "Flash")
                }
            }
            Spacer()
            if let recordingStart {
                Text(recordingStart, style: .timer).monospacedDigit().padding(6).background(.red, in: Capsule())
            } else if camera.mode != .video {
                Menu {
                    ForEach(Aspect.allCases, id: \.self) { value in
                        Button(value.rawValue) { aspect = value }
                    }
                } label: { Text(aspect.rawValue).frame(minWidth: 44, minHeight: 44) }.accessibilityLabel("Aspect ratio, \(aspect.rawValue)")
                Spacer()
                Menu {
                    ForEach([0, 3, 5, 10], id: \.self) { seconds in
                        Button(seconds == 0 ? "Off" : "\(seconds) seconds") { delay = seconds }
                    }
                } label: {
                    if delay == 0 { icon("timer", "Timer") }
                    else { Text("\(delay)s").frame(width: 44, height: 44) }
                }
                if camera.isLivePhotoSupported {
                    Spacer()
                    Button { camera.livePhotoEnabled.toggle() } label: {
                        icon(camera.livePhotoEnabled ? "livephoto" : "livephoto.slash", "Live Photo")
                    }.accessibilityValue(camera.livePhotoEnabled ? "On" : "Off")
                }
            }
        }.padding(.horizontal).frame(height: 44).disabled(!ready)
    }

    private var lenses: some View {
        HStack(spacing: 4) {
            ForEach(camera.lenses) { lens in
                let selected = camera.selectedLens == lens
                let factor = selected ? camera.zoomFactor : lens.zoomFactor
                Button {
                    zoom = nil
                    perform { try await camera.selectLens(lens) }
                } label: {
                    Text("\(Double(factor).formatted(.number.precision(.fractionLength(0...1))))×")
                        .font(.subheadline.weight(.medium)).foregroundStyle(selected ? .yellow : .white)
                        .frame(minWidth: 44, minHeight: 44)
                        .background(.white.opacity(selected ? 0.22 : 0.09), in: Circle())
                }
            }
        }.disabled(!ready)
    }

    private var modeStrip: some View {
        HStack(spacing: 12) {
            ForEach(modes, id: \.self) { mode in
                Button { switchTo(mode) } label: {
                    Text(mode == .photo ? "Photo" : mode == .video ? "Video" : "Portrait")
                        .textCase(.uppercase).font(.subheadline.weight(.semibold))
                        .foregroundStyle(camera.mode == mode ? .yellow : .white).frame(minHeight: 44)
                }.accessibilityAddTraits(camera.mode == mode ? .isSelected : [])
            }
        }.disabled(!ready || camera.isRecording)
    }

    private var shutterRow: some View {
        HStack {
            Button("Cancel", action: close).frame(minHeight: 44)
            Spacer()
            Button(action: take) {
                ZStack {
                    Circle().strokeBorder(.white, lineWidth: 4).frame(width: 74, height: 74)
                    RoundedRectangle(cornerRadius: camera.isRecording ? 6 : 32)
                        .fill(camera.mode == .video ? .red : .white)
                        .frame(width: camera.isRecording ? 30 : 60, height: camera.isRecording ? 30 : 60)
                }
            }
            .accessibilityLabel(camera.isRecording ? "Stop recording" : camera.mode == .video ? "Record video" : "Take photo")
            .disabled(!ready)
            Spacer()
            Button {
                resetControls()
                perform { try await camera.flip() }
            } label: {
                icon("arrow.triangle.2.circlepath.camera", "Switch camera")
                    .background(.white.opacity(0.15), in: Circle())
            }.disabled(!ready || camera.isRecording)
        }.padding(.horizontal).padding(.bottom, 6)
    }

    private func icon(_ symbol: String, _ label: String) -> some View {
        Image(systemName: symbol).font(.title3).frame(width: 44, height: 44).accessibilityLabel(Text(label))
    }

    private func resetControls() {
        camera.livePhotoEnabled = false
        focusPoint = nil
        zoom = nil
        exposure = nil
    }

    private func switchTo(_ mode: OrbitCapture.Mode) {
        guard ready, !camera.isRecording, mode != camera.mode else { return }
        resetControls()
        perform {
            try await camera.setMode(mode)
            feedback += 1
        }
    }

    private func close() {
        if active === draft { active = nil }
    }

    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard action == nil else { return }
        error = nil
        action = Task {
            defer {
                action = nil
                countdown = 0
                if camera.hasRecordingResult && !Task.isCancelled { take() }
            }
            do { try await operation() }
            catch is CancellationError {}
            catch {
                if !camera.isRecording { recordingStart = nil }
                self.error = error.localizedDescription
            }
        }
    }

    private func take() {
        guard ready || camera.hasRecordingResult else { return }
        perform {
            if camera.hasRecordingResult {
                movie = DraftMovie(owning: try await camera.recordingResult())
            } else if camera.isRecording {
                movie = DraftMovie(owning: try await camera.stopRecording())
            } else if camera.mode == .video {
                try await camera.startRecording(rotationAngle: angle)
                recordingStart = Date()
                return
            } else {
                try await shutterCountdown(seconds: delay, tick: { countdown = $0 })
                countdown = 0
                let shot = try await camera.capturePhoto(rotationAngle: angle)
                let clip = shot.livePhotoMovieURL.map(DraftMovie.init)
                guard let image = UIImage(data: shot.jpegData) else { throw AttachmentReadError.unreadable }
                photo = image
                movie = clip
            }
            recordingStart = nil
            await camera.stop()
        }
    }
}
