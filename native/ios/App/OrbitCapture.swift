import AVFoundation
import CoreImage
import Foundation
import ImageIO
import Observation

/// Owns the capture graph. Attach session to a preview layer; only the engine changes its inputs and outputs.
@MainActor @Observable final class OrbitCapture {
    enum Mode: Sendable, CaseIterable {
        case photo, portrait, video
    }

    struct Lens: Equatable, Identifiable, Sendable {
        enum ID: Sendable {
            case ultraWide, wide, telephoto, front
        }

        let id: ID
        /// Magnification relative to the wide camera, as displayed to the user.
        let zoomFactor: CGFloat
    }

    struct Photo: Sendable {
        let jpegData: Data
        /// The original AVFoundation paired movie. The receiver owns this file.
        let livePhotoMovieURL: URL?
    }

    enum CaptureError: LocalizedError {
        case cameraPermission
        case microphonePermission
        case cameraUnavailable
        case microphoneUnavailable
        case configuration
        case notReady
        case busy
        case wrongMode
        case portraitUnavailable
        case portraitRendering
        case livePhotoUnavailable
        case photoMissing
        case livePhotoMovieMissing
        case recordingMissing
        case invalidControlValue

        var errorDescription: String? {
            switch self {
            case .cameraPermission: "Allow camera access in Settings to take photos and videos."
            case .microphonePermission: "Allow microphone access in Settings to record video with sound."
            case .cameraUnavailable: "This camera is unavailable."
            case .microphoneUnavailable: "The microphone is unavailable."
            case .configuration: "The camera couldn't be configured."
            case .notReady: "The camera isn't ready."
            case .busy: "A capture is already in progress."
            case .wrongMode: "Switch camera modes to use this capture option."
            case .portraitUnavailable: "Portrait depth is unavailable on this camera."
            case .portraitRendering: "The camera couldn't render the Portrait effect."
            case .livePhotoUnavailable: "Live Photo is unavailable in this camera configuration."
            case .photoMissing: "The camera didn't return a photo."
            case .livePhotoMovieMissing: "The camera didn't return a paired Live Photo movie."
            case .recordingMissing: "There is no recording to retrieve."
            case .invalidControlValue: "The camera control value is out of range."
            }
        }
    }

    let session: AVCaptureSession

    private(set) var mode: Mode = .photo
    private(set) var lenses: [Lens] = []
    private(set) var selectedLens: Lens?
    private(set) var zoomFactor: CGFloat = 1
    private(set) var exposureBias: Float = 0
    private(set) var isRunning = false
    private(set) var isCapturing = false
    private(set) var isRecording = false
    private(set) var isInterrupted = false
    private(set) var isFlashAvailable = false
    private(set) var isPortraitSupported = false
    private(set) var isLivePhotoSupported = false
    private(set) var cameraControlsAreFullscreen = false
    private(set) var hasRecordingResult = false
    private(set) var runtimeError: (any Error)?

    var flashMode: AVCaptureDevice.FlashMode = .off
    var livePhotoEnabled = false

    @ObservationIgnored private let worker: CaptureWorker
    @ObservationIgnored private var lifecycle = 0

    init() {
        let session = AVCaptureSession()
        self.session = session
        worker = CaptureWorker(session: session)
        worker.observe { [weak self] state in self?.apply(state) }
    }

    deinit {
        worker.dispose()
    }

    func start() async throws {
        let generation = lifecycle
        guard await Self.authorize(.video) else { throw CaptureError.cameraPermission }
        guard generation == lifecycle, !Task.isCancelled else { throw CancellationError() }
        try await worker.perform { try $0.start() }
    }

    /// Close the camera and discard any capture the caller hasn't received.
    func stop() async {
        lifecycle += 1
        await worker.close()
    }

    func setMode(_ mode: Mode) async throws {
        try await worker.perform { try $0.setMode(mode) }
    }

    func flip() async throws {
        try await worker.perform { try $0.flip() }
    }

    /// Pass the normalized device point returned by the preview layer's point conversion.
    func focus(at point: CGPoint) async throws {
        try await worker.perform { try $0.focus(at: point) }
    }

    func setExposure(_ bias: Float) async throws {
        try await worker.perform { try $0.setExposure(bias) }
    }

    func selectLens(_ lens: Lens) async throws {
        try await worker.perform { try $0.selectLens(lens.id) }
    }

    /// Use the same wide-relative units as Lens.zoomFactor.
    func setZoom(_ zoomFactor: CGFloat) async throws {
        try await worker.perform { try $0.setZoom(zoomFactor) }
    }

    /// Rotation is for the captured media. Configure the preview layer's rotation separately.
    func capturePhoto(rotationAngle: CGFloat = 90, mirrored: Bool = false) async throws -> Photo {
        try Task.checkCancellation()
        guard mode != .video else { throw CaptureError.wrongMode }
        guard isRunning, !isInterrupted else { throw CaptureError.notReady }
        guard !isCapturing else { throw CaptureError.busy }
        let live = livePhotoEnabled && mode == .photo
        guard !live || isLivePhotoSupported else { throw CaptureError.livePhotoUnavailable }
        let generation = lifecycle
        let flash = flashMode
        let liveAudio = live ? await Self.authorize(.audio) : false
        guard generation == lifecycle, !Task.isCancelled else { throw CancellationError() }
        return try await worker.photo(
            flash: flash, live: live, liveAudio: liveAudio,
            angle: rotationAngle, mirrored: mirrored
        )
    }

    func startRecording(rotationAngle: CGFloat = 90, mirrored: Bool = false) async throws {
        guard mode == .video else { throw CaptureError.wrongMode }
        guard isRunning, !isInterrupted else { throw CaptureError.notReady }
        guard !isRecording else { throw CaptureError.busy }
        let generation = lifecycle
        guard await Self.authorize(.audio) else { throw CaptureError.microphonePermission }
        guard generation == lifecycle, !Task.isCancelled else { throw CancellationError() }
        try await worker.startMovie(angle: rotationAngle, mirrored: mirrored)
    }

    /// Stops and waits for the finalized movie. The receiver owns the returned file.
    func stopRecording() async throws -> URL {
        try await worker.stopMovie()
    }

    /// Claims a finished recording or its error after an interruption or automatic finish.
    /// Call when hasRecordingResult is true. Each result can be claimed once.
    func recordingResult() async throws -> URL {
        try await worker.perform { try $0.takeMovieResult() }
    }

    private static func authorize(_ mediaType: AVMediaType) async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: mediaType) {
        case .authorized: true
        case .notDetermined: await AVCaptureDevice.requestAccess(for: mediaType)
        default: false
        }
    }

    private func apply(_ state: CaptureWorker.State) {
        mode = state.mode
        lenses = state.lenses
        zoomFactor = state.zoom
        selectedLens = state.selectedLens
        exposureBias = state.exposureBias
        isRunning = state.isRunning
        isCapturing = state.isCapturing
        isRecording = state.isRecording
        isInterrupted = state.isInterrupted
        isFlashAvailable = state.isFlashAvailable
        isPortraitSupported = state.isPortraitSupported
        isLivePhotoSupported = state.isLivePhotoSupported
        cameraControlsAreFullscreen = state.cameraControlsAreFullscreen
        hasRecordingResult = state.hasRecordingResult
        runtimeError = state.runtimeError
    }
}

/// All capture graph mutations and in-flight request state are confined to queue.
/// The preview layer can reference the stable session, and delegates bounce results back here.
private final class CaptureWorker: @unchecked Sendable {
    typealias Mode = OrbitCapture.Mode
    typealias Lens = OrbitCapture.Lens
    typealias Photo = OrbitCapture.Photo
    typealias Failure = OrbitCapture.CaptureError

    struct State: Sendable {
        var mode: Mode = .photo
        var lenses: [Lens] = []
        var selectedLens: Lens?
        var zoom: CGFloat = 1
        var exposureBias: Float = 0
        var isRunning = false
        var isCapturing = false
        var isRecording = false
        var isInterrupted = false
        var isFlashAvailable = false
        var isPortraitSupported = false
        var isLivePhotoSupported = false
        var cameraControlsAreFullscreen = false
        var hasRecordingResult = false
        var runtimeError: (any Error)?
    }

    private struct Cameras {
        let normal: AVCaptureDevice
        let portrait: AVCaptureDevice?
    }

    private struct PendingPhoto {
        let delegate: PhotoDelegate
        var continuation: CheckedContinuation<Photo, any Error>?
    }

    private struct PendingMovie {
        let delegate: MovieDelegate
        var start: CheckedContinuation<Void, any Error>?
        var stop: CheckedContinuation<URL, any Error>?
        var stopRequested = false
        var discard = false
    }

    private let queue = DispatchQueue(label: "Orbit.camera.capture", qos: .userInitiated)
    private let session: AVCaptureSession
    private lazy var photoOutput = AVCapturePhotoOutput()
    private lazy var movieOutput = AVCaptureMovieFileOutput()
    private lazy var portraitContext = CIContext()

    private var videoInput: AVCaptureDeviceInput?
    private var audioInput: AVCaptureDeviceInput?
    private var mode: Mode = .photo
    private var back: Cameras?
    private var front: Cameras?
    private var pendingPhoto: PendingPhoto?
    private var pendingMovie: PendingMovie?
    private var movieResult: Result<URL, any Error>?
    private var wantsRunning = false
    private var isInterrupted = false
    private var runtimeError: (any Error)?
    private var notificationTokens: [any NSObjectProtocol] = []
    private var onState: (@MainActor @Sendable (State) -> Void)?
    private var controlsDelegate: AnyObject?
    private var controlsAreFullscreen = false

    init(session: AVCaptureSession) {
        self.session = session
    }

    func observe(_ onState: @escaping @MainActor @Sendable (State) -> Void) {
        queue.async {
            self.onState = onState
            self.observeSession()
        }
    }

    func perform<T: Sendable>(_ operation: @escaping @Sendable (CaptureWorker) throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                let result = Result { try operation(self) }
                self.publish()
                self.deliver(continuation, result)
            }
        }
    }

    func close() async {
        await withCheckedContinuation { continuation in
            queue.async {
                self.stop()
                DispatchQueue.main.async { continuation.resume() }
            }
        }
    }

    func dispose() {
        queue.async {
            self.onState = nil
            self.stop()
            for token in self.notificationTokens { NotificationCenter.default.removeObserver(token) }
            self.notificationTokens.removeAll()
        }
    }

    func start() throws {
        runtimeError = nil
        if videoInput == nil {
            back = Self.cameras(at: .back)
            front = Self.cameras(at: .front)
            let position: AVCaptureDevice.Position = back == nil ? .front : .back
            try configure(mode: mode, at: position)
        }
        wantsRunning = true
        if !session.isRunning, !session.isInterrupted { session.startRunning() }
        guard session.isRunning || session.isInterrupted else {
            wantsRunning = false
            throw Failure.notReady
        }
    }

    func setMode(_ target: Mode) throws {
        guard target != mode else { return }
        guard pendingPhoto == nil, pendingMovie == nil else { throw Failure.busy }
        guard let position = videoInput?.device.position else {
            mode = target
            return
        }
        try configure(mode: target, at: position)
    }

    func flip() throws {
        guard pendingPhoto == nil, pendingMovie == nil else { throw Failure.busy }
        guard let position = videoInput?.device.position else { throw Failure.notReady }
        try configure(mode: mode, at: position == .back ? .front : .back)
    }

    func focus(at point: CGPoint) throws {
        guard point.x.isFinite, point.y.isFinite else { throw Failure.invalidControlValue }
        guard wantsRunning, let device = videoInput?.device else { throw Failure.notReady }
        let point = CGPoint(x: min(max(point.x, 0), 1), y: min(max(point.y, 0), 1))
        try device.lockForConfiguration()
        defer { device.unlockForConfiguration() }
        if device.isFocusPointOfInterestSupported, device.isFocusModeSupported(.autoFocus) {
            device.focusPointOfInterest = point
            device.focusMode = .autoFocus
        }
        if device.isExposurePointOfInterestSupported, device.isExposureModeSupported(.continuousAutoExposure) {
            device.exposurePointOfInterest = point
            device.exposureMode = .continuousAutoExposure
        }
    }

    func setExposure(_ bias: Float) throws {
        guard bias.isFinite, wantsRunning, let device = videoInput?.device else { throw Failure.notReady }
        try device.lockForConfiguration()
        defer { device.unlockForConfiguration() }
        let target = min(max(bias, device.minExposureTargetBias), device.maxExposureTargetBias)
        device.setExposureTargetBias(target, completionHandler: nil)
    }

    func selectLens(_ id: Lens.ID) throws {
        guard let device = videoInput?.device else { throw Failure.notReady }
        guard let lens = availableLenses(on: device).first(where: { $0.id == id }) else {
            throw Failure.cameraUnavailable
        }
        try setZoom(lens.zoomFactor)
    }

    func setZoom(_ zoom: CGFloat) throws {
        guard zoom.isFinite else { throw Failure.invalidControlValue }
        guard wantsRunning, let device = videoInput?.device else { throw Failure.notReady }
        try setDeviceZoom(zoom / baseZoomMultiplier(on: device), on: device)
    }

    private func setDeviceZoom(_ zoom: CGFloat, on device: AVCaptureDevice) throws {
        try device.lockForConfiguration()
        defer { device.unlockForConfiguration() }
        let candidates = deviceZoomRanges(on: device).map {
            min(max(zoom, $0.lowerBound), $0.upperBound)
        }
        if let nearest = candidates.min(by: { abs($0 - zoom) < abs($1 - zoom) }),
           device.videoZoomFactor != nearest {
            device.videoZoomFactor = nearest
        }
    }

    private func deviceZoomRanges(on device: AVCaptureDevice) -> [ClosedRange<CGFloat>] {
        let lower = device.minAvailableVideoZoomFactor
        let upper = device.maxAvailableVideoZoomFactor
        guard mode == .portrait else { return [lower...upper] }
        if #available(iOS 17.2, *) {
            let ranges = device.activeFormat.supportedVideoZoomRangesForDepthDataDelivery.compactMap { range in
                let start = max(lower, range.lowerBound)
                let end = min(upper, range.upperBound)
                return start <= end ? start...end : nil
            }
            if !ranges.isEmpty { return ranges }
        }
        let current = device.videoZoomFactor
        return [current...current]
    }

    private func lensAnchors(on device: AVCaptureDevice) -> [(Lens.ID, CGFloat)] {
        let factors = [CGFloat(1)] + device.virtualDeviceSwitchOverVideoZoomFactors.map { CGFloat($0.doubleValue) }
        let devices = device.position == .back && device.isVirtualDevice ? device.constituentDevices : [device]
        return zip(devices, factors).compactMap { camera, factor in
            if camera.position == .front { return (.front, factor) }
            switch camera.deviceType {
            case .builtInUltraWideCamera: return (.ultraWide, factor)
            case .builtInTelephotoCamera: return (.telephoto, factor)
            case .builtInWideAngleCamera: return (.wide, factor)
            default: return nil
            }
        }
    }

    private func baseZoomMultiplier(on device: AVCaptureDevice) -> CGFloat {
        let wide = lensAnchors(on: device).first { $0.0 == .wide }?.1 ?? 1
        return 1 / wide
    }

    private func availableLenses(on device: AVCaptureDevice) -> [Lens] {
        let scale = baseZoomMultiplier(on: device)
        let ranges = deviceZoomRanges(on: device)
        return lensAnchors(on: device).compactMap { id, factor in
            guard ranges.contains(where: { $0.contains(factor) }) else { return nil }
            return Lens(id: id, zoomFactor: factor * scale)
        }
    }

    private static func cameras(at position: AVCaptureDevice.Position) -> Cameras? {
        let normalTypes: [AVCaptureDevice.DeviceType] = position == .back
            ? [.builtInTripleCamera, .builtInDualWideCamera, .builtInDualCamera, .builtInWideAngleCamera]
            : [.builtInTrueDepthCamera, .builtInWideAngleCamera]
        let portraitTypes: [AVCaptureDevice.DeviceType] = position == .back
            ? [.builtInDualWideCamera, .builtInDualCamera, .builtInTripleCamera]
            : [.builtInTrueDepthCamera]
        func first(_ types: [AVCaptureDevice.DeviceType], needsDepth: Bool = false) -> AVCaptureDevice? {
            for type in types {
                guard let device = AVCaptureDevice.default(type, for: .video, position: position) else { continue }
                if !needsDepth || device.formats.contains(where: { !$0.supportedDepthDataFormats.isEmpty }) {
                    return device
                }
            }
            return nil
        }
        guard let normal = first(normalTypes) else { return nil }
        return Cameras(normal: normal, portrait: first(portraitTypes, needsDepth: true))
    }

    private func configure(mode target: Mode, at position: AVCaptureDevice.Position) throws {
        guard let cameras = position == .back ? back : front else { throw Failure.cameraUnavailable }
        let device: AVCaptureDevice
        if target == .portrait {
            guard let portrait = cameras.portrait else { throw Failure.portraitUnavailable }
            device = portrait
        } else {
            device = cameras.normal
        }

        let previousInput = videoInput
        let previousMode = mode
        let previousPreset = session.sessionPreset
        let inputChanged = previousInput?.device.uniqueID != device.uniqueID
        let input: AVCaptureDeviceInput
        if let previousInput, !inputChanged {
            input = previousInput
        } else {
            input = try AVCaptureDeviceInput(device: device)
        }
        let previousOutput: AVCaptureOutput? = previousInput == nil ? nil
            : (previousMode == .video ? movieOutput : photoOutput)
        let output: AVCaptureOutput = target == .video ? movieOutput : photoOutput
        let outputChanged = previousOutput !== output

        session.beginConfiguration()
        if outputChanged, let previousOutput { session.removeOutput(previousOutput) }
        if inputChanged, let previousInput { session.removeInput(previousInput) }
        do {
            if inputChanged {
                guard session.canAddInput(input) else { throw Failure.configuration }
                session.addInput(input)
            }
            let preset: AVCaptureSession.Preset = target == .video ? .high : .photo
            guard session.canSetSessionPreset(preset) else { throw Failure.configuration }
            session.sessionPreset = preset
            if outputChanged {
                guard session.canAddOutput(output) else { throw Failure.configuration }
                session.addOutput(output)
            }
            try configurePhotoPipeline(for: target)
        } catch {
            if outputChanged, session.outputs.contains(where: { $0 === output }) { session.removeOutput(output) }
            if inputChanged, session.inputs.contains(where: { $0 === input }) { session.removeInput(input) }
            session.sessionPreset = previousPreset
            if inputChanged, let previousInput { session.addInput(previousInput) }
            if outputChanged, let previousOutput { session.addOutput(previousOutput) }
            if previousInput != nil { try? configurePhotoPipeline(for: previousMode) }
            session.commitConfiguration()
            throw error
        }
        session.commitConfiguration()
        videoInput = input
        mode = target

        if inputChanged || target == .portrait {
            try? setDeviceZoom(1 / baseZoomMultiplier(on: device), on: device)
        }
        if inputChanged || (previousMode == .portrait) != (target == .portrait) {
            configureControls(for: device)
        }
    }

    private func configurePhotoPipeline(for mode: Mode) throws {
        guard mode != .video else { return }
        if mode == .portrait, !photoOutput.isDepthDataDeliverySupported {
            throw Failure.portraitUnavailable
        }
        let depth = mode == .portrait
        if !depth, photoOutput.isPortraitEffectsMatteDeliveryEnabled {
            photoOutput.isPortraitEffectsMatteDeliveryEnabled = false
        }
        if depth, photoOutput.isLivePhotoCaptureEnabled { photoOutput.isLivePhotoCaptureEnabled = false }
        if photoOutput.isDepthDataDeliveryEnabled != depth { photoOutput.isDepthDataDeliveryEnabled = depth }
        if depth, photoOutput.isPortraitEffectsMatteDeliverySupported, !photoOutput.isPortraitEffectsMatteDeliveryEnabled {
            photoOutput.isPortraitEffectsMatteDeliveryEnabled = true
        }
        if mode == .photo, photoOutput.isLivePhotoCaptureSupported, !photoOutput.isLivePhotoCaptureEnabled {
            photoOutput.isLivePhotoCaptureEnabled = true
        }
    }

    private func applyConnection(_ connection: AVCaptureConnection?, angle: CGFloat, mirrored: Bool) throws {
        guard let connection, connection.isActive else { throw Failure.notReady }
        guard angle.isFinite, connection.isVideoRotationAngleSupported(angle) else {
            throw Failure.invalidControlValue
        }
        connection.videoRotationAngle = angle
        if connection.isVideoMirroringSupported {
            connection.automaticallyAdjustsVideoMirroring = false
            connection.isVideoMirrored = mirrored
        }
    }

    private func requireReady() throws {
        guard wantsRunning, session.isRunning, !session.isInterrupted, !isInterrupted else {
            throw Failure.notReady
        }
    }

    func photo(
        flash: AVCaptureDevice.FlashMode, live: Bool, liveAudio: Bool, angle: CGFloat, mirrored: Bool
    ) async throws -> Photo {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do {
                    try self.capturePhoto(
                        flash: flash, live: live, liveAudio: liveAudio, angle: angle, mirrored: mirrored, continuation
                    )
                } catch {
                    self.deliver(continuation, .failure(error))
                }
            }
        }
    }

    private func capturePhoto(
        flash: AVCaptureDevice.FlashMode, live: Bool, liveAudio: Bool, angle: CGFloat, mirrored: Bool,
        _ continuation: CheckedContinuation<Photo, any Error>
    ) throws {
        try requireReady()
        guard mode != .video else { throw Failure.wrongMode }
        guard pendingPhoto == nil else { throw Failure.busy }
        if liveAudio { try addMicrophone() }
        defer {
            if liveAudio, pendingPhoto == nil { removeMicrophone() }
        }
        guard !live || (mode == .photo && photoOutput.isLivePhotoCaptureEnabled &&
                        !photoOutput.isLivePhotoCaptureSuspended) else {
            throw Failure.livePhotoUnavailable
        }
        try applyConnection(photoOutput.connection(with: .video), angle: angle, mirrored: mirrored)
        let settings = AVCapturePhotoSettings(format: [AVVideoCodecKey: AVVideoCodecType.jpeg])
        if flash == .off || (videoInput?.device.isFlashAvailable == true && photoOutput.supportedFlashModes.contains(flash)) {
            settings.flashMode = flash
        }
        let portrait = mode == .portrait
        if portrait {
            guard photoOutput.isDepthDataDeliveryEnabled else { throw Failure.portraitUnavailable }
            settings.isDepthDataDeliveryEnabled = true
            settings.isPortraitEffectsMatteDeliveryEnabled = photoOutput.isPortraitEffectsMatteDeliveryEnabled
        }
        let url = live ? Self.movieURL() : nil
        if let url { settings.livePhotoMovieFileURL = url }
        let delegate = PhotoDelegate(movieURL: url, portraitContext: portrait ? portraitContext : nil) { [weak self] result in
            guard let self else { Self.discardPhoto(result); return }
            self.queue.async { self.finishPhoto(result) }
        }
        pendingPhoto = PendingPhoto(delegate: delegate, continuation: continuation)
        publish()
        photoOutput.capturePhoto(with: settings, delegate: delegate)
    }

    private func finishPhoto(_ result: Result<Photo, any Error>) {
        let continuation = pendingPhoto?.continuation
        pendingPhoto = nil
        removeMicrophone()
        publish()
        if let continuation { deliver(continuation, result) } else { Self.discardPhoto(result) }
    }

    func startMovie(angle: CGFloat, mirrored: Bool) async throws {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do {
                    try self.beginMovie(angle: angle, mirrored: mirrored, continuation)
                } catch {
                    self.deliver(continuation, .failure(error))
                }
            }
        }
    }

    private func beginMovie(
        angle: CGFloat, mirrored: Bool, _ continuation: CheckedContinuation<Void, any Error>
    ) throws {
        try requireReady()
        guard mode == .video else { throw Failure.wrongMode }
        guard pendingMovie == nil, movieResult == nil else { throw Failure.busy }
        guard angle.isFinite else { throw Failure.invalidControlValue }
        try addMicrophone()
        do {
            guard let audio = movieOutput.connection(with: .audio), audio.isActive else {
                throw Failure.microphoneUnavailable
            }
            try applyConnection(movieOutput.connection(with: .video), angle: angle, mirrored: mirrored)
        } catch {
            removeMicrophone()
            throw error
        }
        let delegate = MovieDelegate(
            started: { [weak self] in
                guard let self else { return }
                self.queue.async { self.movieStarted() }
            },
            finished: { [weak self] result in
                guard let self else { Self.discardMovie(result); return }
                self.queue.async { self.movieFinished(result) }
            }
        )
        pendingMovie = PendingMovie(delegate: delegate, start: continuation)
        publish()
        movieOutput.startRecording(to: Self.movieURL(), recordingDelegate: delegate)
    }

    func stopMovie() async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                if var pending = self.pendingMovie {
                    guard pending.stop == nil, !pending.discard else {
                        self.deliver(continuation, .failure(Failure.busy))
                        return
                    }
                    pending.stop = continuation
                    self.pendingMovie = pending
                    self.requestMovieStop()
                } else {
                    let result = Result { try self.takeMovieResult() }
                    self.publish()
                    self.deliver(continuation, result)
                }
            }
        }
    }

    func takeMovieResult() throws -> URL {
        guard let result = movieResult else { throw Failure.recordingMissing }
        movieResult = nil
        return try result.get()
    }

    private func addMicrophone() throws {
        guard let microphone = AVCaptureDevice.default(for: .audio) else { throw Failure.microphoneUnavailable }
        let input = try AVCaptureDeviceInput(device: microphone)
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        guard session.canAddInput(input) else { throw Failure.microphoneUnavailable }
        session.addInput(input)
        audioInput = input
    }

    private func removeMicrophone() {
        guard let audioInput else { return }
        session.beginConfiguration()
        session.removeInput(audioInput)
        session.commitConfiguration()
        self.audioInput = nil
    }

    private func movieStarted() {
        let continuation = pendingMovie?.start
        pendingMovie?.start = nil
        if pendingMovie?.stopRequested == true, movieOutput.isRecording { movieOutput.stopRecording() }
        if let continuation { deliver(continuation, .success(())) }
    }

    private func requestMovieStop() {
        guard pendingMovie?.stopRequested == false else { return }
        pendingMovie?.stopRequested = true
        if movieOutput.isRecording { movieOutput.stopRecording() }
    }

    private func movieFinished(_ result: Result<URL, any Error>) {
        guard let pending = pendingMovie else { Self.discardMovie(result); return }
        pendingMovie = nil
        removeMicrophone()
        if pending.discard {
            Self.discardMovie(result)
        } else if pending.stop == nil, pending.start == nil {
            movieResult = result
        }
        publish()
        if let start = pending.start {
            switch result {
            case .success(let url):
                // AVFoundation can finish without a didStart callback if no samples were written.
                if pending.stop == nil { try? FileManager.default.removeItem(at: url) }
                deliver(start, .failure(Failure.recordingMissing))
            case .failure(let error):
                deliver(start, .failure(error))
            }
        }
        if let stop = pending.stop { deliver(stop, result) }
    }

    private func stop() {
        wantsRunning = false
        isInterrupted = false
        runtimeError = nil
        controlsAreFullscreen = false
        let photo = pendingPhoto?.continuation
        pendingPhoto?.continuation = nil
        if let result = movieResult {
            movieResult = nil
            Self.discardMovie(result)
        }
        let movie = pendingMovie
        if movie != nil {
            pendingMovie?.discard = true
            pendingMovie?.start = nil
            pendingMovie?.stop = nil
            requestMovieStop()
        }
        // stopRunning also terminates recordings that were still waiting for their first frame.
        if session.isRunning || session.isInterrupted { session.stopRunning() }
        if pendingMovie == nil { removeMicrophone() }
        publish()
        if let photo { deliver(photo, .failure(CancellationError())) }
        if let start = movie?.start { deliver(start, .failure(CancellationError())) }
        if let stop = movie?.stop { deliver(stop, .failure(CancellationError())) }
    }

    private func observeSession() {
        let center = NotificationCenter.default
        let names: [Notification.Name] = [
            AVCaptureSession.didStartRunningNotification, AVCaptureSession.didStopRunningNotification,
            AVCaptureSession.wasInterruptedNotification, AVCaptureSession.interruptionEndedNotification,
            AVCaptureSession.runtimeErrorNotification
        ]
        notificationTokens = names.map { name in
            center.addObserver(forName: name, object: session, queue: nil) { [weak self] notification in
                let error = notification.userInfo?[AVCaptureSessionErrorKey] as? NSError
                guard let self else { return }
                self.queue.async { self.sessionChanged(name, error: error) }
            }
        }
    }

    private func sessionChanged(_ name: Notification.Name, error: NSError?) {
        guard wantsRunning else { return }
        switch name {
        case AVCaptureSession.wasInterruptedNotification:
            isInterrupted = true
            requestMovieStop()
        case AVCaptureSession.interruptionEndedNotification:
            isInterrupted = false
        case AVCaptureSession.runtimeErrorNotification:
            requestMovieStop()
            if let error, error.domain == AVFoundationErrorDomain,
               error.code == AVError.Code.mediaServicesWereReset.rawValue, !session.isInterrupted {
                session.startRunning()
                runtimeError = session.isRunning ? nil : error
            } else {
                runtimeError = error ?? Failure.notReady
            }
        default: break
        }
        publish()
    }

    private func configureControls(for device: AVCaptureDevice) {
        guard #available(iOS 18.0, *), session.supportsControls else { return }
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        for control in session.controls { session.removeControl(control) }
        controlsAreFullscreen = false
        let deviceID = device.uniqueID
        let update: @Sendable () -> Void = { [weak self] in
            guard let self else { return }
            self.queue.async {
                guard self.videoInput?.device.uniqueID == deviceID else { return }
                self.publish()
            }
        }
        if controlsDelegate == nil {
            let delegate = CameraControlsDelegate { [weak self] fullscreen in
                guard let self else { return }
                self.controlsAreFullscreen = fullscreen
                self.publish()
            }
            controlsDelegate = delegate
            session.setControlsDelegate(delegate, queue: queue)
        }
        let fullRange = device.minAvailableVideoZoomFactor...device.maxAvailableVideoZoomFactor
        if fullRange.lowerBound < fullRange.upperBound, deviceZoomRanges(on: device) == [fullRange] {
            let zoom = AVCaptureSystemZoomSlider(device: device) { _ in update() }
            if session.canAddControl(zoom) { session.addControl(zoom) }
        }
        if device.maxExposureTargetBias > device.minExposureTargetBias {
            let exposure = AVCaptureSystemExposureBiasSlider(device: device) { _ in update() }
            if session.canAddControl(exposure) { session.addControl(exposure) }
        }
    }

    private func publish() {
        guard let onState else { return }
        var state = State()
        state.mode = mode
        state.isRunning = wantsRunning && session.isRunning
        state.isInterrupted = wantsRunning && (isInterrupted || session.isInterrupted)
        state.isCapturing = pendingPhoto?.continuation != nil
        state.isRecording = pendingMovie != nil && pendingMovie?.discard == false
        state.hasRecordingResult = movieResult != nil
        state.runtimeError = runtimeError
        state.cameraControlsAreFullscreen = controlsAreFullscreen
        if let device = videoInput?.device {
            let scale = baseZoomMultiplier(on: device)
            state.zoom = device.videoZoomFactor * scale
            state.lenses = availableLenses(on: device)
            state.selectedLens = state.lenses.last { $0.zoomFactor <= state.zoom + 0.001 } ?? state.lenses.first
            state.exposureBias = device.exposureTargetBias
            state.isPortraitSupported = (device.position == .back ? back : front)?.portrait != nil
            state.isFlashAvailable = mode != .video && device.isFlashAvailable
                && photoOutput.supportedFlashModes.contains(.on)
            state.isLivePhotoSupported = mode == .photo && photoOutput.isLivePhotoCaptureEnabled
                && !photoOutput.isLivePhotoCaptureSuspended
        }
        let snapshot = state
        DispatchQueue.main.async { onState(snapshot) }
    }

    private func deliver<T: Sendable>(
        _ continuation: CheckedContinuation<T, any Error>, _ result: Result<T, any Error>
    ) {
        // Publish state before resuming UI callers.
        DispatchQueue.main.async { continuation.resume(with: result) }
    }

    private static func movieURL() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("orbit-camera-\(UUID().uuidString).mov")
    }

    private static func discardPhoto(_ result: Result<Photo, any Error>) {
        if let photo = try? result.get(), let url = photo.livePhotoMovieURL {
            try? FileManager.default.removeItem(at: url)
        }
    }

    private static func discardMovie(_ result: Result<URL, any Error>) {
        if let url = try? result.get() { try? FileManager.default.removeItem(at: url) }
    }
}

private final class PhotoDelegate: NSObject, AVCapturePhotoCaptureDelegate {
    private let movieURL: URL?
    private let portraitContext: CIContext?
    private let finished: @Sendable (Result<OrbitCapture.Photo, any Error>) -> Void
    private var processedPhoto: Result<Data, any Error>?
    private var processedMovie: Result<URL, any Error>?

    init(movieURL: URL?, portraitContext: CIContext?, finished: @escaping @Sendable (Result<OrbitCapture.Photo, any Error>) -> Void) {
        self.movieURL = movieURL
        self.portraitContext = portraitContext
        self.finished = finished
    }

    func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: (any Error)?) {
        processedPhoto = Result {
            if let error { throw error }
            guard let jpeg = photo.fileDataRepresentation() else { throw OrbitCapture.CaptureError.photoMissing }
            guard let portraitContext else { return jpeg }
            return try renderPortrait(photo, jpeg: jpeg, context: portraitContext)
        }
    }

    func photoOutput(
        _ output: AVCapturePhotoOutput, didFinishProcessingLivePhotoToMovieFileAt outputFileURL: URL,
        duration: CMTime, photoDisplayTime: CMTime, resolvedSettings: AVCaptureResolvedPhotoSettings,
        error: (any Error)?
    ) {
        processedMovie = Result {
            if let error { throw error }
            return outputFileURL
        }
    }

    func photoOutput(
        _ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings,
        error: (any Error)?
    ) {
        let result = Result {
            if let error { throw error }
            guard let processedPhoto else { throw OrbitCapture.CaptureError.photoMissing }
            let jpeg = try processedPhoto.get()
            guard movieURL != nil else { return OrbitCapture.Photo(jpegData: jpeg, livePhotoMovieURL: nil) }
            guard let processedMovie else { throw OrbitCapture.CaptureError.livePhotoMovieMissing }
            return OrbitCapture.Photo(jpegData: jpeg, livePhotoMovieURL: try processedMovie.get())
        }
        if case .failure = result, let movieURL { try? FileManager.default.removeItem(at: movieURL) }
        finished(result)
    }

    private func renderPortrait(_ photo: AVCapturePhoto, jpeg: Data, context: CIContext) throws -> Data {
        guard let depth = photo.depthData else { throw OrbitCapture.CaptureError.portraitUnavailable }
        let disparity = depth.converting(toDepthDataType: kCVPixelFormatType_DisparityFloat32)
        let orientationValue = (photo.metadata[kCGImagePropertyOrientation as String] as? NSNumber)?.uint32Value
        let orientation = orientationValue.flatMap(CGImagePropertyOrientation.init(rawValue:)) ?? .up
        let matte = photo.portraitEffectsMatte.map { CIImage(cvPixelBuffer: $0.mattingImage) }
        guard let image = CIImage(data: jpeg, options: [.applyOrientationProperty: false]),
              let filtered = context.depthBlurEffectFilter(
                for: image, disparityImage: CIImage(cvPixelBuffer: disparity.depthDataMap),
                portraitEffectsMatte: matte, orientation: orientation, options: nil
              )?.outputImage,
              let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let result = context.jpegRepresentation(
                of: filtered.cropped(to: image.extent).oriented(orientation), colorSpace: colorSpace
              )
        else { throw OrbitCapture.CaptureError.portraitRendering }
        return result
    }
}

private final class MovieDelegate: NSObject, AVCaptureFileOutputRecordingDelegate {
    private let started: @Sendable () -> Void
    private let finished: @Sendable (Result<URL, any Error>) -> Void

    init(started: @escaping @Sendable () -> Void, finished: @escaping @Sendable (Result<URL, any Error>) -> Void) {
        self.started = started
        self.finished = finished
    }

    func fileOutput(
        _ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, from connections: [AVCaptureConnection]
    ) {
        started()
    }

    func fileOutput(
        _ output: AVCaptureFileOutput, didFinishRecordingTo outputFileURL: URL,
        from connections: [AVCaptureConnection], error: (any Error)?
    ) {
        if let error, (error as NSError).userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool != true {
            try? FileManager.default.removeItem(at: outputFileURL)
            finished(.failure(error))
        } else {
            finished(.success(outputFileURL))
        }
    }
}

@available(iOS 18.0, *)
private final class CameraControlsDelegate: NSObject, AVCaptureSessionControlsDelegate {
    private let fullscreen: @Sendable (Bool) -> Void

    init(fullscreen: @escaping @Sendable (Bool) -> Void) {
        self.fullscreen = fullscreen
    }

    func sessionControlsDidBecomeActive(_ session: AVCaptureSession) {}
    func sessionControlsWillEnterFullscreenAppearance(_ session: AVCaptureSession) { fullscreen(true) }
    func sessionControlsWillExitFullscreenAppearance(_ session: AVCaptureSession) { fullscreen(false) }
    func sessionControlsDidBecomeInactive(_ session: AVCaptureSession) { fullscreen(false) }
}
