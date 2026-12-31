import SwiftUI
#if os(iOS)
import VisionKit
import PhotosUI
import AVFoundation
import LocalAuthentication
import Security
import UIKit
#elseif os(macOS)
import AppKit
#endif

enum HomeTab: String, CaseIterable {
    case home = "Home", plan = "Plan", agents = "Agents"
}

enum WorkSection: String {
    case tasks, reminders, shifts, agents, templates, roi

    var tab: HomeTab {
        switch self {
        case .tasks, .reminders: .plan
        case .agents, .templates, .roi, .shifts: .agents
        }
    }

    var readsDay: Bool { self == .reminders }
}

enum SessionMode: Int, Codable {
    case pilot = 1
    case live = 2
    case home = 3

    var isLive: Bool { self != .pilot }
}

struct Invitation: Decodable {
    let orbit: Int
    let token: String
    let address: String
}

struct Credential: Codable {
    let identity: Identity
    let address: String
    let mode: SessionMode

    init(identity: Identity, address: String, mode: SessionMode) {
        self.identity = identity
        self.address = address
        self.mode = mode
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        identity = try values.decode(Identity.self, forKey: .identity)
        address = try values.decode(String.self, forKey: .address)
        mode = try values.decodeIfPresent(SessionMode.self, forKey: .mode) ?? .pilot
    }

    #if os(iOS)
    static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "OrbitMobilePilot",
         kSecAttrAccount as String: "pairedMac"]
    }
    static var pendingQuery: [String: Any] {
        var item = query
        item[kSecAttrAccount as String] = "pendingMac"
        return item
    }

    func stage() throws {
        guard mode.isLive else { throw PilotError.invalidAddress }
        let data = try JSONEncoder().encode(self)
        let status = SecItemUpdate(Self.pendingQuery as CFDictionary, [kSecValueData: data] as CFDictionary)
        if status == errSecItemNotFound { try Self.insert(data, into: Self.pendingQuery) }
        else if status != errSecSuccess { throw PilotError.invalidAddress }
    }

    func save(replacingTest previous: Credential?) throws {
        let data = try JSONEncoder().encode(self)
        if let previous {
            // Leave the old pairing usable through scanning and Mac confirmation.
            // An unreadable or changed credential must never be overwritten.
            guard previous.mode == .pilot, mode.isLive, let stored = try Self.load(),
                  stored.mode == .pilot, stored.identity == previous.identity, stored.address == previous.address,
                  SecItemUpdate(Self.query as CFDictionary, [kSecValueData: data] as CFDictionary) == errSecSuccess
            else { throw PilotError.invalidAddress }
            return
        }
        try Self.insert(data, into: Self.query)
    }

    private static func insert(_ data: Data, into query: [String: Any]) throws {
        var item = query
        item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        item[kSecValueData as String] = data
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw PilotError.invalidAddress }
    }
    static func load(pending: Bool = false) throws -> Self? {
        var item = pending ? pendingQuery : query
        item[kSecReturnData as String] = true
        var data: CFTypeRef?
        let result = SecItemCopyMatching(item as CFDictionary, &data)
        if result == errSecItemNotFound { return nil }
        guard result == errSecSuccess, let value = data as? Data else { throw PilotError.invalidAddress }
        return try JSONDecoder().decode(Self.self, from: value)
    }
    #endif
}

struct StartSubmission {
    let tab: HomeTab
    let request: Request
    let draftVersion: MobileDraft.Version
    let project: String
    let model: String
    var provider: String? = nil
    let effort: String
    let permissions: String
}

@MainActor @Observable final class StartDraft {
    let tab: HomeTab
    var notice = ""
    var meeting: MeetingDraft?
    private(set) var choices: HomePage.StartOptions
    let message: MobileDraft
    private var customized = false
    private(set) var project: String?
    private(set) var model: String?
    private(set) var effort: String?

    init(_ choices: HomePage.StartOptions, tab: HomeTab = .home, message: MobileDraft = MobileDraft()) {
        self.tab = tab
        self.choices = Self.options(choices, for: tab)
        self.message = message
        message.supportsLongText = choices.longText
        useDefaults()
    }

    private static func options(_ choices: HomePage.StartOptions, for tab: HomeTab) -> HomePage.StartOptions {
        guard tab == .agents else { return choices }
        return .init(projects: choices.projects, models: choices.models.filter { $0.provider != "copilot" },
                     permissions: choices.permissions, revision: choices.revision,
                     attachments: choices.attachments, interviews: choices.interviews, longText: choices.longText)
    }

    private var action: String { tab == .agents ? "startInterview" : "start" }

    private func useDefaults() {
        project = tab == .agents ? choices.projects.first { $0.label == "Scratch" }?.id : choices.projects.first?.id
        model = choices.models.first?.id
        effort = choices.models.first?.effort
    }

    var selectedProject: HomeProject? { choices.projects.first { $0.id == project } }
    var selectedModel: HomeModel? { choices.models.first { $0.id == model } }
    var hasApprovedSelection: Bool { selection != nil }

    var permissions: String {
        selectedModel?.provider == "copilot" ? "Manual · Review GitHub Copilot requests before approving." : choices.permissions
    }

    private var selection: (project: HomeProject, model: HomeModel, effort: String)? {
        guard tab != .agents || choices.interviews,
              let project = selectedProject, let model = selectedModel, let effort,
              effort == model.effort || model.efforts.contains(effort) else { return nil }
        return (project, model, effort)
    }

    func selectProject(_ id: String) {
        customized = true
        project = id
    }

    func selectEffort(_ value: String?) {
        customized = true
        effort = value
    }

    func selectModel(_ id: String?) {
        customized = true
        model = id
        effort = selectedModel?.effort
    }

    func updateChoices(_ offered: HomePage.StartOptions) {
        let choices = Self.options(offered, for: tab)
        guard self.choices != choices else { return }
        self.choices = choices
        message.supportsLongText = choices.longText
        // The board can stay open across changes to the Mac defaults.
        if !customized && !message.hasContent && !message.loading {
            useDefaults()
            return
        }
        if selectedProject == nil { project = nil }
        if let selectedModel {
            if let effort, effort != selectedModel.effort && !selectedModel.efforts.contains(effort) {
                self.effort = nil
            }
        } else {
            model = nil
            effort = nil
        }
    }

    func submission(revision: String) -> StartSubmission? {
        guard let selection, choices.revision == revision,
              message.canSend, choices.attachments || message.items.isEmpty else { return nil }
        var request = Request(action: action, id: UUID().uuidString, text: message.text,
                              project: selection.project.id, model: selection.model.id,
                              effort: selection.effort, revision: revision, images: message.images,
                              includeCopilot: true, pendingReceipt: true)
        request.workTarget = meeting?.address
        request.generation = meeting?.generation
        return StartSubmission(tab: tab, request: request, draftVersion: message.version,
                               project: selection.project.label, model: selection.model.label,
                               provider: selection.model.provider,
                               effort: selection.effort, permissions: permissions)
    }

    func matches(_ request: Request) -> Bool {
        request.action == action && request.workTarget == meeting?.address && request.generation == meeting?.generation &&
            hasApprovedSelection && request.revision == choices.revision &&
            request.project == project && request.model == model && request.effort == effort &&
            (choices.attachments || request.images == nil)
    }
}

@MainActor @Observable final class Device {
    enum StartDelivery { case unconfirmed, sending, missing, unknown }

    private struct SubmissionContext {
        let destination: UUID
        let foreground: UUID
        let credential: Credential?
        let threadID: String?
    }

    private struct SubmissionWaiting: Error {}

    struct CompletionFeedback: Equatable {
        var count = 0
        var fromThread = false
    }

    let session = Session()
    #if os(iOS)
    let conversationImages = ConversationImages()

    func photo(_ ref: MessagePhoto, sessionID: String, full: Bool) async throws -> UIImage {
        let destination = submissionDestination
        let grant = credential
        func current() -> Bool {
            mode.isLive && sameGrant(as: grant) && submissionDestination == destination &&
                session.page?.session == sessionID && phase == .active && unlocked
        }
        guard current() else { throw PilotError.inactive }
        func requestImage(_ size: String) async throws -> ResultPage {
            guard online, !recovering, let phone = session.phone, permits(phone) else { throw PilotError.inactive }
            let request = Request(action: "image", session: sessionID, text: size,
                                  generation: ref.id, includeDone: mode == .home ? true : nil)
            let result = try await send(request, via: phone) { [weak self] in
                self?.submissionDestination == destination && self?.session.page?.session == sessionID
            }
            guard current(), result.status == "ok" else {
                if ref.history == true { conversationImages.clear() }
                throw PilotError.missingResponse
            }
            return result
        }
        let bytes = try await conversationImages.bytes(ref, full: full, validate: {
            _ = try await requestImage("check")
        }) {
            guard let data = try await requestImage(full ? "full" : "thumbnail").imageData
            else { throw PilotError.missingResponse }
            return data
        }
        let image = try await ConversationImages.decode(bytes, full: full)
        guard current() else { throw PilotError.inactive }
        return image
    }
    #endif
    var credential: Credential?
    var scanID: UUID?
    #if os(iOS)
    enum MediaSource {
        case camera
        case library([PhotosPickerItem])
        case attachment(MobileDraft.Item)
    }
    private(set) var mediaSource = MediaSource.camera

    func review(_ source: MediaSource, for draft: MobileDraft) {
        guard cameraDraft == nil, phase == .active, online else { return }
        mediaSource = source
        cameraDraft = draft
    }
    #endif
    var cameraDraft: MobileDraft? {
        didSet {
            if cameraDraft != nil {
                poll?.cancel()
            } else if oldValue != nil {
                #if os(iOS)
                mediaSource = .camera
                #endif
                wakeRefresh()
            }
        }
    }
    var showingSettings = false {
        didSet {
            guard showingSettings != oldValue else { return }
            if showingSettings {
                if refreshingContent || pollingHome { poll?.cancel() }
            } else {
                wakeRefresh()
            }
        }
    }
    var loadingFailed = false
    private(set) var pendingPairing: Credential?
    var connecting = false
    var code = ""
    var error = ""
    var online = false {
        didSet { if !online { searchID = nil } }
    }
    private var poll: Task<Void, Never>?
    var checking: Bool { poll != nil }
    private var recovery: Task<Void, Never>?
    @ObservationIgnored private var recoveryWaiters: [UUID: AsyncStream<Void>.Continuation] = [:]
    var recovering: Bool { recovery != nil }
    private let connectPhone: (Credential) throws -> any MobileConnection
    private let recoverySleep: @Sendable (Duration) async throws -> Void
    private let replyDraftNow: () -> ContinuousClock.Instant
    private let replyDraftSleep: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private var replyDraftTimer: Task<Void, Never>?
    @ObservationIgnored private var replyDraftTimerID = UUID()
    @ObservationIgnored private var replyDraftConnection = UUID()
    @ObservationIgnored private var replyDraftInactiveFlush = false

    init(connectPhone: @escaping (Credential) throws -> any MobileConnection = {
        try Phone(address: $0.address, identity: $0.identity)
    }, recoverySleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
         replyDraftNow: @escaping () -> ContinuousClock.Instant = { .now },
         replyDraftSleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.connectPhone = connectPhone
        self.recoverySleep = recoverySleep
        self.replyDraftNow = replyDraftNow
        self.replyDraftSleep = replyDraftSleep
    }

    private(set) var destination: HomeTab = .home
    private(set) var planDetail: WorkSection?
    @ObservationIgnored private var recoveredPlanPage: HomePage?
    private var submissionDestination = UUID()
    private var homeScope = UUID()
    private var wakeRequested = false
    private var refreshDelay: Task<Void, Error>?
    private var refreshLoop = UUID()
    private var pollingHome = false
    private var refreshingContent = false
    private var contentCovered: Bool { cameraDraft != nil || showingSettings }
    private(set) var searchID: UUID?
    private enum SearchSupport { case current, legacy, boardOnly }
    @ObservationIgnored private var searchSupport = SearchSupport.current
    private var showsHome: Bool { threadID == nil && destination == .home && searchID == nil }

    private(set) var home: HomePage?
    private var interruptedHomeCount: Int?
    private(set) var loadingMoreHome = false
    private(set) var homeLoadFailed = false
    var canLoadMoreHome: Bool {
        showsHome && !contentCovered && !session.busy && pendingStart == nil &&
            session.pending == nil && !session.refreshNeeded
    }
    private(set) var threadID: String?
    @ObservationIgnored var resultDisplayUncovered = false
    @ObservationIgnored private var resultSeenInFlight: String?
    @ObservationIgnored private var acknowledgedResult: String?
    private(set) var completionFeedback = CompletionFeedback()
    private(set) var homeNotice = ""
    // Named projects are offered per connection. A reconnect can restore Work without reading Home.
    @ObservationIgnored private var needsStartOffer = false
    private var drafts: [HomeTab: StartDraft] = [:]
    var startDraft: StartDraft? { drafts[.home] }
    var tabDraft: StartDraft? { drafts[destination] }
    private var showsComposer: Bool { threadID == nil && searchID == nil }
    private(set) var startNotice: String {
        get { drafts[pendingStart?.tab ?? destination]?.notice ?? "" }
        set { drafts[pendingStart?.tab ?? destination]?.notice = newValue }
    }
    private(set) var starting = false
    private(set) var pendingStart: StartSubmission?
    private(set) var startDelivery: StartDelivery = .unconfirmed
    private var threadStates: [Data: Session.ThreadState] = [:]
    #if COMPANION
    var retainedThreadCount: Int { threadStates.count }
    #endif
    private var parkedQueues: [Data] = []
    struct FollowUpRecovery {
        let id: String
        let request: Request
        let dropped: Bool
    }
    private var followUpRecoveries: [FollowUpRecovery] = []
    var followUpRecovery: FollowUpRecovery? { followUpRecoveries.first }

    var mode: SessionMode { credential?.mode ?? .pilot }
    var navigating: Bool { connecting || recovering || checking || session.busy }
    var canRetryStart: Bool {
        guard startDelivery == .missing, let pendingStart else { return false }
        guard pendingStart.tab == destination, let draft = tabDraft else { return false }
        return draft.matches(pendingStart.request) && pendingStart.draftVersion.matches(draft.message)
    }
    var unavailable: String {
        mode.isLive ? "Mac unavailable. Reconnect to open the session." :
            "The test session is unavailable. Scan a new code to connect to Orbit."
    }

    #if os(iOS)
    private var phase: ScenePhase = .inactive
    #else
    private var phase: ScenePhase = .active
    #endif
    private var foreground = UUID()
    private var submissionForeground = UUID()

    #if os(iOS)
    let work = MobileWorkState()
    var canRefreshAlerts: Bool { online && !connecting && !recovering && !session.busy }
    var showingAIConsent = false
    var allowsAISharing = UserDefaults.standard.bool(forKey: "allowsAISharing") {
        didSet { UserDefaults.standard.set(allowsAISharing, forKey: "allowsAISharing") }
    }

    // Never replay the original tap after consent. Its session or prompt may have changed.
    private func canSendToAgent() -> Bool {
        if !mode.isLive || allowsAISharing { return true }
        showingAIConsent = true
        return false
    }

    private var threadOpenedFromWork = false
    private var started = false
    private var unlocked = false
    private var reconnectOnActive = false
    private var authentication: LAContext?
    #endif

    func sceneChanged(_ phase: ScenePhase) {
        let leavingActive = self.phase == .active && phase == .inactive
        if phase != .inactive { replyDraftInactiveFlush = false }
        #if os(iOS)
        if phase != .active, authentication == nil { submissionForeground = UUID() }
        #else
        if phase != .active { submissionForeground = UUID() }
        #endif
        self.phase = phase
        if leavingActive {
            replyDraftInactiveFlush = true
            flushReplyDraftOnDeparture()
        } else if phase == .active {
            scheduleReplyDraftSave()
        }
        if phase != .active, recovering {
            disconnect()
            error = "Connection interrupted. Reconnect to check the Mac."
        }
        #if os(iOS)
        if phase == .active { StatusRefresh.cancelRunning() }
        if phase != .active { scanID = nil; showingAIConsent = false }
        #endif
        guard phase == .background else { return }
        foreground = UUID()
        cameraDraft = nil
        #if os(iOS)
        authentication?.invalidate()
        if mode.isLive {
            unlocked = false
            reconnectOnActive = true
        }
        #endif
        if mode.isLive { disconnect() }
    }

    #if os(iOS)
    private func authenticate(_ reason: String) async -> Bool {
        guard phase == .active else { return false }
        let context = LAContext()
        let attempt = foreground
        authentication = context
        defer {
            context.invalidate()
            authentication = nil
        }
        do {
            guard try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) else {
                return false
            }
            // The system prompt may briefly leave the scene inactive after it returns.
            while phase == .inactive && foreground == attempt {
                try await Task.sleep(for: .milliseconds(50))
            }
            return phase == .active && foreground == attempt && !Task.isCancelled
        } catch {
            return false
        }
    }
    #endif

    func start() async {
        #if os(macOS)
        NSApp.activate()
        guard let line = readLine() else { exit(1) }
        await pair(line)
        #else
        guard !started else { return }
        started = true
        loadConnection()
        #endif
    }

    #if os(iOS)
    func loadConnection() {
        guard !navigating, credential == nil else { return }
        do {
            let saved = try Credential.load()
            pendingPairing = saved?.mode.isLive == true ? nil : try Credential.load(pending: true)
            credential = saved
            // Preferences can survive a signing change that leaves the old Keychain inaccessible.
            if saved == nil && pendingPairing == nil { OrbitAlerts.shared.resetIfUnpaired() }
            loadingFailed = false
            error = ""
            reconnectOnActive = credential?.mode.isLive == true
        } catch {
            loadingFailed = true
            self.error = "Unlock your iPhone and try again."
        }
    }

    func openCamera(for draft: MobileDraft) async {
        guard online, phase == .active, cameraDraft == nil else { return }
        guard draft.remainingBytes > 0 else {
            draft.problem = "Remove an attachment to make room for a photo or video."
            return
        }
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            draft.problem = "Camera unavailable. Choose a photo or file instead."
            return
        }
        // Permission alerts can temporarily unmount the composer. Backgrounding ends the attempt.
        let attempt = foreground
        let destination = submissionDestination
        let allowed = await AVCaptureDevice.requestAccess(for: .video)
        guard foreground == attempt, submissionDestination == destination, online, !session.busy, !recovering else { return }
        if showsComposer && mode == .home {
            guard let tabDraft, draft === tabDraft.message, tabDraft.choices.attachments else { return }
        } else {
            guard draft === session.composer, let page = session.page, page.attachments == true,
                  page.controls == nil || page.queueAttachments == true else { return }
        }
        guard allowed else {
            draft.problem = AVCaptureDevice.authorizationStatus(for: .video) == .denied
                ? "Allow camera access in Settings to take photos or videos."
                : "Camera unavailable. Choose a photo or file instead."
            return
        }
        cameraDraft = draft
    }

    func scan() async {
        guard canPair else { return }
        let attempt = foreground
        let allowed = await AVCaptureDevice.requestAccess(for: .video)
        guard foreground == attempt, canPair else { return }
        guard allowed, DataScannerViewController.isSupported, DataScannerViewController.isAvailable else {
            error = "Camera unavailable. Check camera access in Settings."
            return
        }
        error = ""
        scanID = UUID()
    }
    #endif

    private var canPair: Bool {
        !navigating && !online && !loadingFailed && mode == .pilot && scanID == nil
    }

    func pair(_ payload: String) async {
        guard canPair else { return }
        let previous = credential
        connecting = true
        error = ""
        do {
            defer {
                connecting = false
                code = ""
            }
            guard payload.utf8.count < 3000 else { throw PilotError.oversized }
            let invite = try JSONDecoder().decode(Invitation.self, from: Data(payload.utf8))
            guard let mode = SessionMode(rawValue: invite.orbit),
                  (previous == nil && pendingPairing == nil) || mode.isLive,
                  UUID(uuidString: invite.token) != nil else { throw PilotError.invalidAddress }
            #if os(macOS)
            guard mode == .pilot else { throw PilotError.invalidAddress }
            #endif
            let value = try await claim(invite, mode: mode)
            #if os(iOS)
            if mode.isLive {
                code = ""
                await finishPairing(value, replacingTest: previous)
                return
            }
            try value.save(replacingTest: nil)
            #endif
            credential = value
        } catch {
            self.error = "Couldn’t pair. Get a new code from the Mac."
            #if os(macOS)
            if verifying { exit(1) }
            #endif
            return
        }
        #if os(iOS)
        if phase != .active {
            reconnectOnActive = true
            return
        }
        #endif
        await reconnect()
    }

    #if os(iOS)
    func resumePairing() async {
        guard canPair, let candidate = pendingPairing, candidate.mode.isLive else { return }
        connecting = true
        error = ""
        defer { connecting = false }
        await finishPairing(candidate, replacingTest: credential)
    }

    // The Mac commits the grant on the first successful read, not on PIN entry.
    // Keep the candidate isolated from any test draft or pending request until then.
    private func finishPairing(_ value: Credential, replacingTest previous: Credential?) async {
        let attempt = foreground
        guard await authenticate("Unlock your Mac session.") else {
            error = pendingPairing == nil ? "Pairing canceled. Close the pairing window on your Mac and try again." :
                "Unlock your iPhone to finish pairing."
            return
        }
        do {
            let phone = try Phone(address: value.address, identity: value.identity)
            defer {
                if session.phone !== phone { Task { await phone.close() } }
            }
            // The Mac may save the grant even if we lose the reply or lock mid-read.
            try value.stage()
            pendingPairing = value
            let result = try await phone.send(Request(action: "read", trackBoard: value.mode == .home ? true : nil,
                                                      trackTranscript: value.mode == .live ? true : nil,
                                                      includeDone: value.mode == .home ? true : nil)) { [weak self] in
                self?.phase == .active && self?.foreground == attempt
            }
            guard result.status == "ok" else { throw PilotError.missingResponse }
            try value.save(replacingTest: previous)
            SecItemDelete(Credential.pendingQuery as CFDictionary)
            clearConnection()
            credential = value
            let direct = try await phone.isDirect()
            guard foreground == attempt, phase == .active else {
                reconnectOnActive = true
                return
            }
            if value.mode == .home {
                applyHome(try HomePage(result))
            } else {
                try session.apply(result, mode: value.mode)
            }
            session.phone = phone
            session.route = direct ? "Direct" : "Relay"
            unlocked = true
            online = true
        } catch {
            self.error = mode.isLive ? unavailable :
                "Couldn’t finish pairing. Check the pairing window on your Mac before scanning a new code."
        }
    }
    #endif

    private func claim(_ invite: Invitation, mode: SessionMode) async throws -> Credential {
        let identity = try Identity.generate()
        let bootstrap = try Phone(address: invite.address, identity: identity)
        #if os(iOS)
        let attempt = foreground
        let permitted: @MainActor @Sendable () -> Bool = { [weak self] in
            guard let self else { return false }
            return self.phase == .active && self.foreground == attempt
        }
        #else
        let permitted: (@MainActor @Sendable () -> Bool)? = nil
        #endif
        do {
            let response = try await bootstrap.send(Request(action: "pair", orbit: mode.rawValue, text: invite.token), permitted: permitted)
            guard response.status == "confirm", let digits = response.code, digits.utf8.count == 6,
                  digits.utf8.allSatisfy({ (48...57).contains($0) }) else { throw PilotError.invalidAddress }
            code = digits
            #if os(macOS)
            if verifying { FileHandle.standardOutput.write(Data((digits + "\n").utf8)) }
            #endif
            let end = ContinuousClock.now.advanced(by: .seconds(120))
            while true {
                try await Task.sleep(for: .milliseconds(750))
                let grant = try await bootstrap.send(Request(action: "claim"), permitted: permitted)
                if grant.status == "paired", let address = grant.address, address != invite.address {
                    await bootstrap.close()
                    return Credential(identity: identity, address: address, mode: mode)
                }
                guard grant.status == "waiting", ContinuousClock.now < end else { throw PilotError.invalidAddress }
            }
        } catch {
            await bootstrap.close()
            throw error
        }
    }

    private func disconnect() {
        recovery?.cancel()
        online = false
        detachPhone()
    }

    private func detachPhone() {
        recoveredPlanPage = nil
        searchSupport = .current
        cancelReplyDraftTimer()
        replyDraftConnection = UUID()
        session.composer.supportsSharedReply = false
        cameraDraft = nil
        session.resetTranscript()
        if session.page?.fastQueue == true { session.page?.fastQueue = nil }
        if let phone = session.phone {
            session.phone = nil
            Task { await phone.close() }
        }
    }

    private func permits(_ phone: any MobileConnection, sending request: Request? = nil) -> Bool {
        guard session.phone === phone, phase == .active else { return false }
        #if os(iOS)
        if mode.isLive && request?.needsAIConsent == true && !allowsAISharing { return false }
        return mode == .pilot || unlocked
        #else
        return true
        #endif
    }

    private var submissionContext: SubmissionContext {
        SubmissionContext(destination: submissionDestination, foreground: submissionForeground,
                          credential: credential, threadID: threadID)
    }

    private func sameGrant(as saved: Credential?) -> Bool {
        if let saved, let current = credential {
            return current.identity == saved.identity && current.mode == saved.mode &&
                current.address.utf8.elementsEqual(saved.address.utf8)
        }
        return saved == nil && credential == nil
    }

    private func permitsSubmission(_ context: SubmissionContext, via phone: any MobileConnection, request: Request) -> Bool {
        online && !Task.isCancelled && submissionDestination == context.destination &&
            submissionForeground == context.foreground && sameGrant(as: context.credential) && permits(phone, sending: request)
    }

    func showDestination(_ tab: HomeTab, planDetail detail: WorkSection? = nil, homeRefreshed: Bool = false) {
        let detail = tab == .plan && detail?.tab == .plan ? detail : nil
        guard destination != tab || planDetail != detail || searchID != nil else { return }
        planDetail = detail
        let wasVisible = showsHome
        destination = tab
        searchID = nil
        if threadID == nil { submissionDestination = UUID() }
        homeVisibilityChanged(wasVisible: wasVisible, refreshed: homeRefreshed)
    }

    func openSearch() {
        guard mode == .home, online, threadID == nil, !session.busy, searchID == nil else { return }
        let wasVisible = showsHome
        searchID = UUID()
        submissionDestination = UUID()
        homeVisibilityChanged(wasVisible: wasVisible)
    }

    // Only legacy search needs cards. Keep its unfiltered pages separate from
    // Home so searching from Pinned never changes the board or its scroll anchor.
    func searchPage(_ id: UUID, after page: HomePage?, refresh: Bool = false) async throws -> HomePage {
        guard searchID == id, threadID == nil, online, !recovering, let phone = session.phone else { throw PilotError.inactive }
        let scope = homeScope
        let previous = page ?? (home?.pinnedOnly == false ? home : nil)
        func batch(_ offset: Int) async throws -> HomePage {
            try await readHomeBatch(at: offset, via: phone, pinnedOnly: false, previous: previous, scope: scope)
        }
        do {
            // Macs without digests cannot validate a prefix. Reuse that snapshot until
            // the user refreshes or reopens Search instead of refetching every page per edit.
            if let page, !refresh || !page.canVerifyChanges { return try await page.loadingMore(read: batch) }
            let first = try await batch(0)
            return try await first.restoring(previous, read: batch)
        } catch {
            if scope == homeScope && Phone.isRecoverableReadFailure(error) { readFailed(error, via: phone) }
            throw error
        }
    }

    // The day view needs only a snapshot of the first unfiltered families.
    // Refresh the offered options while leaving the Home list, pin filter and draft contents intact.
    func planSessions() async throws -> HomePage {
        guard mode == .home, destination == .plan, planDetail == nil, searchID == nil, threadID == nil, online, !recovering,
              let phone = session.phone, permits(phone), !Task.isCancelled else { throw PilotError.inactive }
        if let page = recoveredPlanPage {
            recoveredPlanPage = nil
            updateStartOptions(page.startOptions)
            return page
        }
        let scope = homeScope
        do {
            let page = try await readHomeBatch(at: 0, via: phone, pinnedOnly: false, scope: scope, trackBoard: false)
            try Task.checkCancellation()
            guard permits(phone) else { throw PilotError.inactive }
            updateStartOptions(page.startOptions)
            return page
        } catch {
            if scope == homeScope && (Phone.isRecoverableReadFailure(error) || error as? PilotError == .denied) {
                readFailed(error, via: phone)
            }
            throw error
        }
    }

    private func homeVisibilityChanged(wasVisible: Bool, refreshed: Bool = false) {
        // Retire in-flight reads when the selected screen is covered or replaced.
        if wasVisible && showsHome { return }
        homeScope = UUID()
        recoveredPlanPage = nil
        if showsHome {
            guard !refreshed || homeLoadFailed else { return }
            wakeRefresh()
        } else if pollingHome {
            poll?.cancel()
        }
    }

    private func wakeRefresh() {
        wakeRequested = true
        refreshDelay?.cancel()
    }

    func runRefreshLoop(sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) async {
        let loop = UUID()
        refreshLoop = loop
        while !Task.isCancelled, refreshLoop == loop {
            wakeRequested = false
            await update()
            guard !Task.isCancelled, refreshLoop == loop else { return }
            if wakeRequested { continue }
            let delay = Task { try await sleep(.seconds(2)) }
            refreshDelay = delay
            _ = await withTaskCancellationHandler { await delay.result } onCancel: { delay.cancel() }
            if refreshLoop == loop { refreshDelay = nil }
        }
    }

    private func refresh(_ phone: any MobileConnection, homeAlreadyRead: Bool = false, probeHidden: Bool = false) async throws {
        let threadScope = submissionDestination
        guard mode == .home else {
            let request = session.readRequest(mode: mode)
            let result = try await send(request, via: phone)
            guard threadScope == submissionDestination else { throw CancellationError() }
            try session.apply(result, mode: mode, sentDigest: request.transcriptDigest,
                              preserveDraft: session.busy && checking)
            return
        }
        if let threadID {
            var settingStatus: String?
            if let id = session.thread.updating {
                let receipt = try await send(Request(action: "receipt", id: id, session: threadID), via: phone)
                try Task.checkCancellation()
                guard threadScope == submissionDestination else { throw CancellationError() }
                settingStatus = receipt.status
            }
            var request = session.readRequest(mode: mode, session: threadID, includeDone: true)
            let shared = session.thread.sharedReply
            let draftReadVersion = shared.readVersion
            request.draftRevision = shared.connection == replyDraftConnection ? shared.readRevision : ""
            request.includeCopilot = true
            request.trackResultSeen = resultDisplayUncovered && !showingSettings ? true : nil
            if session.page?.fastQueue == true, let queued = session.thread.queued, queued.request.session == threadID,
               let id = queued.request.id, UUID(uuidString: id) != nil {
                request.receiptID = id
            }
            var result = try await send(request, via: phone)
            // Home can cancel a background read while its response is in flight.
            try Task.checkCancellation()
            guard threadScope == submissionDestination else { throw CancellationError() }
            if result.status != "unavailable" {
                let receipt = request.receiptID == result.receiptID ? result.receiptStatus : nil
                if request.receiptID != nil && receipt == nil {
                    // A missing or mismatched echo must fall back to a standalone lookup.
                    result.fastQueue = nil
                }
                #if os(iOS)
                if let previous = session.page, previous.imageGrant != result.imageGrant { conversationImages.clear() }
                #endif
                let replyDraft = result.replyDraft
                result.replyDraft = nil
                try session.apply(result, mode: mode, requestedSession: threadID, sentDigest: request.transcriptDigest)
                if result.replyDraftsDisabled == true {
                    // Permission changed while this thread was open. Retain the local
                    // composer and detach the old writer even if its save is in flight.
                    if shared.connection != nil {
                        cancelReplyDraftTimer()
                        shared.saving?.cancel()
                        session.thread.sharedReply = SharedReplyDraft()
                        session.composer.supportsSharedReply = false
                        bindReplyDraftEditor()
                    }
                } else if let replyDraft, replyDraft.isValid, shared.readVersion == draftReadVersion,
                   shared.saving == nil, session.pending == nil {
                    shared.receive(replyDraft, in: session.composer)
                    shared.connection = replyDraftConnection
                    session.composer.supportsSharedReply = true
                    bindReplyDraftEditor()
                }
                if let id = request.receiptID, let receipt {
                    applyActiveQueueReceipt(receipt, id: id)
                }
                if let settingStatus, settingStatus != "updating" {
                    session.thread.updating = nil
                    if settingStatus != "updated" { session.notice = "Check the model and effort before sending." }
                }
                if replyDraft != nil || shared.firstEdit != nil { scheduleReplyDraftSave() }
                return
            }
            #if os(iOS)
            conversationImages.clear()
            #endif
            let notice = "This session is unavailable."
            #if os(iOS)
            if threadOpenedFromWork {
                work.notice = notice
                work.revision += 1
            } else {
                homeNotice = notice
            }
            #else
            homeNotice = notice
            #endif
            selectThread(nil)
        }
        if showsHome && !homeAlreadyRead {
            try await readHome(via: phone)
        } else if probeHidden && searchID != nil {
            // Search cursors belong to the previous connection. Verify access before
            // the visible search restarts with its current query on the new grant.
            _ = try await readHomeBatch(at: 0, via: phone, pinnedOnly: false, scope: homeScope, trackBoard: false)
        } else if !showsHome && probeHidden {
            let scope = homeScope
            // Reuse the recovery read when the day becomes visible. Detail
            // screens must verify their own endpoint within the retry budget.
            if destination == .plan, planDetail == nil {
                recoveredPlanPage = try await readHomeBatch(at: 0, via: phone, pinnedOnly: false, scope: scope, trackBoard: false)
                return
            }
            let section = planDetail ?? .agents
            let probe = try await send(Request(action: "work", workSection: section.rawValue), via: phone, boardScope: scope)
            guard scope == homeScope else { throw CancellationError() }
            if ["unsupported", "denied", "failed"].contains(probe.status) {
                // A Mac predating Work can deny the action, or a destination
                // can fail independently. Verify access with Home before restoring.
                showDestination(.home)
                try await readHome(via: phone)
            } else if probe.status != "ok" && probe.status != "locked" {
                throw PilotError.missingResponse
            }
        }
    }

    private func send(_ request: Request, via phone: any MobileConnection, boardScope: UUID? = nil,
                      current: @escaping @MainActor @Sendable () -> Bool = { true }) async throws -> ResultPage {
        let grant = credential
        let result = try await phone.send(request) { [weak self] in
            current() && (boardScope == nil || self?.homeScope == boardScope) &&
                self?.sameGrant(as: grant) == true && self?.permits(phone, sending: request) == true
        }
        try Task.checkCancellation()
        guard current(), sameGrant(as: grant), permits(phone) else { throw PilotError.inactive }
        // Older Macs can deny an unknown Work receipt. Keep the operation pending
        // and let the following authenticated destination read verify the pairing.
        if result.status == "denied" && ["read", "receipt"].contains(request.action) {
            #if os(iOS)
            conversationImages.clear()
            #endif
            throw PilotError.denied
        }
        return result
    }

    // Called by the visible transcript row after Session.apply accepts the read.
    // The transport rechecks the same view and token immediately before writing.
    func acknowledgeDisplayedResult(session id: String, token: String) async {
        guard resultSeenInFlight != token, acknowledgedResult != token,
              let phone = session.phone else { return }
        let request = Request(action: "resultSeen", session: id, generation: token)
        let context = submissionContext
        @MainActor func current(_ device: Device) -> Bool {
            device.mode == .home && device.resultDisplayUncovered && !device.showingSettings && device.threadID == id &&
                device.session.page?.session == id && device.session.page?.resultSeenToken == token &&
                device.permitsSubmission(context, via: phone, request: request)
        }
        guard current(self) else { return }
        resultSeenInFlight = token
        defer { if resultSeenInFlight == token { resultSeenInFlight = nil } }
        do {
            let result = try await phone.send(request) { [weak self] in
                guard let self else { return false }
                return current(self)
            }
            if current(self), result.status == "ok" || result.status == "stale" {
                acknowledgedResult = token
            }
        } catch {
            // A seen acknowledgement never interrupts the conversation or repeats a read.
        }
    }

    private var hasCompletionEvidence: Bool {
        home?.cards.first?.completion != nil || session.page?.completion != nil
    }

    func mobileRead(_ request: Request, current: @escaping @MainActor @Sendable () -> Bool = { true }) async throws -> ResultPage {
        guard ["explore", "search", "summary", "unsubscribe", "work", "workTaskDraft"].contains(request.action),
              request.images == nil, request.answers == nil, request.confirmed == nil,
              mode == .home, online else { throw PilotError.inactive }
        if request.action == "explore" { return try await readSessionDetails(request, current: current) }
        guard !recovering, let phone = session.phone, permits(phone) else { throw PilotError.inactive }
        var request = request
        // The task list and its draft action must agree on which tasks fit this phone.
        if startDraft?.choices.longText == true && (request.action == "workTaskDraft" ||
            (request.action == "work" && request.workSection == WorkSection.tasks.rawValue)) {
            request.longText = true
        }
        // Older Macs validate search fields strictly.
        if request.action == "search", hasCompletionEvidence { request.includeDone = true }
        // A global search may precede Home on this connection. Advertise
        // supported providers directly. Older Macs reject unknown fields.
        if request.action == "search" {
            // Invalid input is not evidence of a board-only Mac. Match mobileSearch before probing.
            guard searchSupport != .boardOnly, let text = request.text, text.utf16.count <= 256,
                  !text.utf8.contains(0), request.project != nil || !text.trimmingCharacters(in: .javaScriptWhitespace).isEmpty
            else { return ResultPage(status: "denied") }
        }
        let search = request.action == "search" && searchSupport == .current
        var offered = request
        if search {
            offered.includeCopilot = true
            offered.includeDone = true
        }
        do {
            func read(_ value: Request) async throws -> ResultPage {
                let result = try await phone.send(value) { [weak self] in
                    guard let self else { return false }
                    return current() && self.mode == .home && self.online && self.permits(phone)
                }
                try Task.checkCancellation()
                guard current(), mode == .home, online, permits(phone) else { throw PilotError.inactive }
                return result
            }
            let result = try await read(offered)
            if search && result.status == "denied" {
                let compatible = try await read(request)
                if compatible.status == "ok" || compatible.status == "locked" {
                    searchSupport = .legacy
                } else if compatible.status == "denied", request.project == nil, request.generation == nil {
                    // Only a valid first page can establish that this Mac predates history search.
                    searchSupport = .boardOnly
                }
                return compatible
            }
            return result
        } catch {
            if (request.action == "work" || request.action == "search") && current() && Phone.isRecoverableReadFailure(error) {
                readFailed(error, via: phone)
            }
            throw error
        }
    }

    private func waitForReadRecovery() async throws {
        try Task.checkCancellation()
        guard recovering else { return }
        let id = UUID()
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        recoveryWaiters[id] = continuation
        defer { recoveryWaiters[id] = nil }
        // Cancelling this read ends its iterator while the shared recovery continues.
        var iterator = stream.makeAsyncIterator()
        _ = await iterator.next()
        try Task.checkCancellation()
    }

    private func readSessionDetails(_ request: Request, current: @escaping @MainActor @Sendable () -> Bool) async throws -> ResultPage {
        let context = submissionContext
        guard let id = context.threadID, request.session.map({ Data($0.utf8) }) == Data(id.utf8) else { throw PilotError.inactive }
        let isCurrent: @MainActor @Sendable () -> Bool = { [weak self] in
            guard let self else { return false }
            return current() && !Task.isCancelled && self.online && self.phase == .active && !self.connecting &&
                self.submissionDestination == context.destination && self.submissionForeground == context.foreground &&
                self.sameGrant(as: context.credential)
        }
        func read(via phone: any MobileConnection) async throws -> ResultPage {
            guard isCurrent(), !recovering, permits(phone) else { throw PilotError.inactive }
            var request = request
            if hasCompletionEvidence { request.includeDone = true }
            return try await send(request, via: phone, current: isCurrent)
        }

        try await waitForReadRecovery()
        guard let phone = session.phone else { throw PilotError.inactive }
        do {
            return try await read(via: phone)
        } catch where isCurrent() {
            // A read invalidated by another recovery can use that replacement too.
            if Phone.isRecoverableReadFailure(error) {
                readFailed(error, via: phone)
            } else if error as? PilotError != .inactive || session.phone === phone {
                throw error
            }
            try await waitForReadRecovery()
            // Retry only this scoped read, once, after the existing recovery verifies the pairing.
            guard let replacement = session.phone, replacement !== phone else { throw error }
            return try await read(via: replacement)
        }
    }

    #if os(iOS)
    var canPrefillHomeDraft: Bool {
        guard let draft = startDraft else { return false }
        return pendingStart == nil && draft.meeting == nil && !draft.message.hasContent && !draft.message.loading &&
            !draft.message.isDictating && !draft.choices.projects.isEmpty && !draft.choices.models.isEmpty
    }

    func prefillWorkTask(_ task: WorkTask) async -> Bool {
        guard canPrefillHomeDraft, !session.busy, threadID == nil, let draft = startDraft else {
            work.notice = "Finish any Home draft and check the available session options."
            return false
        }
        session.busy = true
        defer { session.busy = false }
        do {
            let result = try await mobileRead(Request(action: "workTaskDraft", generation: task.generation, workTarget: task.id))
            guard result.status == "ok", let text = result.workDraft, canPrefillHomeDraft, startDraft === draft else {
                // Controls turned off on the Mac after Work loaded.
                work.notice = result.status == "locked" ? MobileWorkState.controlsInstructions
                    : "This task is unavailable. Refresh Work and try again."
                work.revision += 1
                return false
            }
            draft.message.text = text
            draft.notice = "Review the task and session options before starting."
            return true
        } catch {
            work.notice = "Couldn’t load the task from your Mac."
            return false
        }
    }

    func submitWork(_ request: Request, checking: Bool = false) async {
        guard mode == .home, online, !connecting, !recovering, !session.busy, threadID == nil,
              let phone = session.phone, permits(phone), let id = request.id,
              (checking ? work.pending?.id == id : work.pending == nil) else { return }
        if !checking && request.needsAIConsent && !canSendToAgent() { return }
        session.busy = true
        defer { session.busy = false }
        poll?.cancel()
        await poll?.value
        guard online, permits(phone) else { return }
        if !checking {
            work.pending = request
            work.outcomeUnknown = false
            work.notice = ""
        }
        let outbound = checking ? Request(action: "workReceipt", id: id) : request
        do {
            let result = try await send(outbound, via: phone)
            work.sent(result, request: request, checking: checking)
        } catch PilotError.oversized {
            guard work.pending?.id == id else { return }
            work.pending = nil
            work.notice = "This request is too large to send."
        } catch {
            guard work.pending?.id == id else { return }
            work.notice = "No receipt. Check delivery before trying again."
        }
    }
    #endif

    private func readHomeBatch(at offset: Int, via phone: any MobileConnection, pinnedOnly: Bool,
                               previous: HomePage? = nil, scope: UUID? = nil, pagination: Bool = false, trackBoard: Bool = true) async throws -> HomePage {
        if let scope, scope != homeScope { throw CancellationError() }
        if pagination && pollingHome && session.busy { throw SubmissionWaiting() }
        let prefix = offset == 0 && pinnedOnly == previous?.pinnedOnly ? previous?.prefix : nil
        do {
            let result = try await send(Request(action: "read", offset: offset == 0 ? nil : offset,
                                                trackBoard: trackBoard ? true : nil, prefixLength: prefix?.length, prefixDigest: prefix?.digest,
                                                pinnedOnly: pinnedOnly ? true : nil, includeDone: true, includeCopilot: true),
                                        via: phone, boardScope: scope)
            guard scope == nil || scope == homeScope else { throw CancellationError() }
            return try HomePage(result, deduplicate: offset == 0)
        } catch {
            guard scope == nil || scope == homeScope else { throw CancellationError() }
            throw error
        }
    }

    // Polls check visibility in refresh. Explicit writes also need to reconcile
    // the board while the conversation that initiated the change is still open.
    private func readHome(via phone: any MobileConnection) async throws {
        wakeRequested = false
        let scope = homeScope
        let previous = home
        let target = interruptedHomeCount ?? previous?.readCount
        let first = try await readHomeBatch(at: 0, via: phone, pinnedOnly: previous?.pinnedOnly == true,
                                            previous: previous, scope: scope)
        var verified = first
        do {
            let refreshed = try await first.restoring(previous, through: target, progress: { verified = $0 }) {
                try await readHomeBatch(at: $0, via: phone, pinnedOnly: first.pinnedOnly, scope: scope, pagination: true)
            }
            try Task.checkCancellation()
            guard permits(phone) else { throw PilotError.inactive }
            guard scope == homeScope else { throw CancellationError() }
            if interruptedHomeCount != nil { homeLoadFailed = false }
            applyHome(refreshed)
        } catch {
            try Task.checkCancellation()
            guard permits(phone) else { throw PilotError.inactive }
            guard scope == homeScope else { throw CancellationError() }
            // Keep only the portion verified against this revision.
            applyHome(verified)
            if let target, verified.nextOffset != nil { interruptedHomeCount = target }
            homeLoadFailed = verified.nextOffset != nil && !(error is SubmissionWaiting)
            if !(error is HomePage.ReadError) && !(error is SubmissionWaiting) { throw error }
        }
    }

    func applyHome(_ page: HomePage) {
        interruptedHomeCount = nil
        if home != page { home = page }
        if page.nextOffset == nil { homeLoadFailed = false }
        session.macTheme = page.theme
        updateStartOptions(page.startOptions)
    }

    private func updateStartOptions(_ choices: HomePage.StartOptions) {
        needsStartOffer = false
        guard startDraft?.choices != choices else { return }
        #if os(iOS)
        work.draft.supportsLongText = choices.longText
        #endif
        for tab in HomeTab.allCases {
            if let draft = drafts[tab] { draft.updateChoices(choices) }
            else { drafts[tab] = StartDraft(choices, tab: tab) }
        }
    }

    func selectThread(_ id: String?, fromWork: Bool = false, homeRefreshed: Bool = false) {
        flushReplyDraftOnDeparture()
        cameraDraft = nil
        submissionDestination = UUID()
        #if os(iOS)
        threadOpenedFromWork = id != nil && fromWork
        #endif
        if let threadID {
            let key = Data(threadID.utf8)
            storeThread(session.thread, for: key)
            if session.thread.queued != nil { parkedQueues.append(key) }
            // The first queue reply can be lost before the card disappears.
            // An uncertain write stays reserved, but its text must remain reachable.
            if let pending = session.pending, pending.request.action == "queue" {
                recoverFollowUp(pending, dropped: false)
            }
        }
        let wasVisible = showsHome
        threadID = id
        homeVisibilityChanged(wasVisible: wasVisible, refreshed: homeRefreshed)
        let key = id.map { Data($0.utf8) }
        if let key { parkedQueues.removeAll { $0 == key } }
        session.thread = key.flatMap { threadStates.removeValue(forKey: $0) } ?? .init()
        session.composer.supportsSharedReply = session.thread.sharedReply.connection == replyDraftConnection
        bindReplyDraftEditor()
        session.page = nil
        session.resetTranscript(clearRows: true)
    }

    private func storeThread(_ state: Session.ThreadState, for key: Data) {
        threadStates[key] = state.needsParking ? state : nil
    }

    private func bindReplyDraftEditor() {
        let shared = session.thread.sharedReply
        session.composer.onTextEdited = { [weak self, weak shared] in
            guard let self, let shared, self.session.thread.sharedReply === shared,
                  self.session.composer.supportsSharedReply else { return }
            shared.retry()
            guard shared.needsSave(self.session.composer) else {
                shared.resetTimer()
                self.cancelReplyDraftTimer()
                return
            }
            let now = self.replyDraftNow()
            if shared.firstEdit == nil { shared.firstEdit = now }
            shared.lastEdit = now
            self.scheduleReplyDraftSave()
        }
    }

    private func cancelReplyDraftTimer() {
        replyDraftTimer?.cancel()
        replyDraftTimer = nil
        replyDraftTimerID = UUID()
    }

    private func scheduleReplyDraftSave() {
        let state = session.thread
        let shared = state.sharedReply
        guard replyDraftTimer == nil, let id = threadID, let phone = session.phone,
              online, phase == .active, !session.busy, state.pending == nil, shared.saving == nil,
              state.composer.supportsSharedReply, !shared.failed, shared.needsSave(state.composer),
              state.composer.textWarning == nil else { return }
        if shared.firstEdit == nil { shared.firstEdit = replyDraftNow() }
        if shared.lastEdit == nil { shared.lastEdit = shared.firstEdit }
        let timerID = UUID()
        replyDraftTimerID = timerID
        replyDraftTimer = Task { [weak self] in
            guard let self else { return }
            defer { if self.replyDraftTimerID == timerID { self.replyDraftTimer = nil } }
            while !Task.isCancelled, self.session.thread.sharedReply === shared,
                  let first = shared.firstEdit, let last = shared.lastEdit {
                let deadline = min(first.advanced(by: .seconds(5)), last.advanced(by: .seconds(1)))
                let remaining = self.replyDraftNow().duration(to: deadline)
                if remaining <= .zero {
                    guard !self.session.busy else { return }
                    self.saveReplyDraft(state, id: id, via: phone)
                    return
                }
                do { try await self.replyDraftSleep(remaining) }
                catch { return }
            }
        }
    }

    private func flushReplyDraftOnDeparture() {
        cancelReplyDraftTimer()
        guard let id = threadID, let phone = session.phone, session.pending == nil else { return }
        let shared = session.thread.sharedReply
        if shared.saving != nil { shared.flushAfterSave = true }
        else { saveReplyDraft(session.thread, id: id, via: phone) }
    }

    @discardableResult
    private func saveReplyDraft(_ state: Session.ThreadState, id: String, via phone: any MobileConnection) -> Task<Void, Never>? {
        let shared = state.sharedReply
        let composer = state.composer
        guard shared.saving == nil, shared.connection == replyDraftConnection, !shared.failed,
              shared.needsSave(composer), composer.textWarning == nil,
              let revision = shared.revision else { return nil }
        let key = Data(id.utf8)
        let grant = credential
        let connection = replyDraftConnection
        @MainActor func ownsDraft(_ device: Device) -> Bool {
            device.sameGrant(as: grant) &&
                (device.session.thread.sharedReply === shared || device.threadStates[key]?.sharedReply === shared)
        }
        @MainActor func permitted(_ device: Device) -> Bool {
            guard ownsDraft(device), device.mode == .home, device.online, !Task.isCancelled,
                  device.replyDraftConnection == connection, device.session.phone === phone else { return false }
            if device.session.thread.sharedReply === shared {
                guard device.session.pending == nil else { return false }
            } else {
                guard device.threadStates[key]?.pending == nil else { return false }
            }
            if device.phase == .active { return device.permits(phone) }
            guard device.phase == .inactive, device.replyDraftInactiveFlush,
                  device.session.thread.sharedReply === shared else { return false }
            #if os(iOS)
            return device.unlocked
            #else
            return true
            #endif
        }
        guard permitted(self) else { return nil }
        let text = composer.text
        let request = Request(action: "saveDraft", session: id, text: text, draftRevision: revision,
                              longText: composer.supportsLongText ? true : nil)
        shared.resetTimer()
        let task = Task { [weak self] in
            guard let self else { return }
            let result: Result<ResultPage, any Error>
            do {
                let page = try await phone.send(request) { [weak self] in self.map { permitted($0) } == true }
                result = .success(page)
            } catch {
                result = .failure(error)
            }
            shared.saving = nil
            let flush = shared.flushAfterSave
            shared.flushAfterSave = false
            guard ownsDraft(self) else { return }
            switch result {
            case let .success(page):
                if let remote = page.replyDraft, remote.isValid, page.status == "ok" {
                    shared.recordSaved(remote, resetTiming: false)
                } else if let remote = page.replyDraft, remote.isValid, page.status == "conflict" {
                    shared.receiveSaveConflict(remote, attempted: text, in: composer)
                } else {
                    shared.reportFailure()
                }
            case let .failure(error) where error is MobileWriteNotAttempted || (error as? PilotError) == .inactive:
                if permitted(self) { shared.reportFailure() }
            case .failure:
                shared.reportFailure(attemptedText: text)
            }
            if flush && permitted(self) { self.saveReplyDraft(state, id: id, via: phone) }
            if self.session.thread.sharedReply === shared {
                self.scheduleReplyDraftSave()
            } else if let parked = self.threadStates[key] {
                self.storeThread(parked, for: key)
            }
        }
        shared.saving = task
        return task
    }

    func resolveReplyDraft(_ choice: ReplyDraftChoice, session id: String?) {
        let state = session.thread
        let shared = state.sharedReply
        guard mode == .home, online, !connecting, !recovering, !session.busy,
              let id, threadID == id, session.page?.session == id, let phone = session.phone, permits(phone),
              state.pending == nil, state.composer.supportsSharedReply else { return }
        switch choice {
        case .retry:
            shared.retry()
        case let .keepLocal(revision), let .useSaved(revision):
            guard let conflict = shared.conflict, conflict.revision.utf8.elementsEqual(revision.utf8),
                  !state.composer.loading, !state.composer.isDictating else { return }
            if case .useSaved = choice { state.composer.applySharedText(conflict.text) }
            shared.recordSaved(conflict)
        }
        cancelReplyDraftTimer()
        saveReplyDraft(state, id: id, via: phone)
    }

    private func recoverFollowUp(_ write: PendingWrite, dropped: Bool) {
        guard let id = write.request.id, write.request.text != nil,
              !followUpRecoveries.contains(where: { $0.id == id }) else { return }
        followUpRecoveries.append(.init(id: id, request: write.request, dropped: dropped))
    }

    func dismissFollowUpRecovery(copy: Bool) {
        guard let recovery = followUpRecovery else { return }
        if copy {
            #if os(iOS)
            guard phase == .active, unlocked else { return }
            if recovery.request.images != nil {
                guard canPrefillHomeDraft, let draft = startDraft, !session.busy else { return }
                draft.message.restoreIfEmpty(recovery.request)
                draft.notice = "Review the recovered draft and session options before starting."
            } else if let text = recovery.request.text {
                UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true])
            }
            #else
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(recovery.request.text ?? "", forType: .string)
            #endif
        }
        followUpRecoveries.removeFirst()
    }

    private func updateRecovery(_ write: PendingWrite, status: String, finished: Bool = false) {
        guard write.request.action == "queue" else { return }
        if status == "accepted" || status == "dropped" {
            followUpRecoveries.removeAll { $0.id == write.request.id }
            if status == "dropped" { recoverFollowUp(write, dropped: true) }
        } else if finished {
            // Preserve an uncertain follow-up even when a different pending write needs the receipt UI.
            recoverFollowUp(write, dropped: false)
        }
    }

    private func checkThreadReceipt(via phone: any MobileConnection) async throws {
        // Check the receipt first. An accepted reply can already have made the thread busy.
        guard mode.isLive, let pending = session.pending else { return }
        let request = Request(action: "receipt", id: pending.request.id, session: pending.request.session)
        let receipt = try await send(request, via: phone)
        guard session.pending?.request.id == pending.request.id else { return }
        updateRecovery(pending, status: receipt.status)
        session.applyReceipt(receipt.status, mode: mode)
    }

    private func checkQueueReceipt(via phone: any MobileConnection) async throws {
        guard mode == .home, let queued = session.thread.queued, let id = queued.request.id else { return }
        if !contentCovered, session.page?.fastQueue == true, UUID(uuidString: id) != nil { return }
        let request = Request(action: "receipt", id: id, session: queued.request.session)
        let receipt = try await send(request, via: phone)
        applyActiveQueueReceipt(receipt.status, id: id)
    }

    private func applyActiveQueueReceipt(_ status: String, id: String) {
        guard let queued = session.thread.queued, queued.request.id == id,
              !Session.ThreadState.waitingForDelivery(status) else { return }
        session.thread.applyQueueReceipt(status)
        updateRecovery(queued, status: status, finished: true)
    }

    private func checkParkedQueueReceipt(via phone: any MobileConnection) async throws {
        guard mode == .home, let key = parkedQueues.first, let queued = threadStates[key]?.queued else { return }
        let receipt = try await send(Request(action: "receipt", id: queued.request.id, session: queued.request.session), via: phone)
        try Task.checkCancellation()
        guard parkedQueues.first == key, var state = threadStates[key], state.queued?.request.id == queued.request.id else { return }
        parkedQueues.removeFirst()
        if Session.ThreadState.waitingForDelivery(receipt.status) {
            parkedQueues.append(key)
            return
        }
        state.applyQueueReceipt(receipt.status)
        storeThread(state, for: key)
        updateRecovery(queued, status: receipt.status, finished: true)
    }

    func reconnect() async {
        guard phase == .active, let credential, !connecting, (!checking || recovering), !session.busy else { return }
        #if os(iOS)
        reconnectOnActive = false
        #endif
        connecting = true
        error = ""
        disconnect()
        defer { connecting = false }
        await recovery?.value

        #if os(iOS)
        if mode.isLive {
            unlocked = false
            guard await authenticate("Unlock your Mac session.") else {
                error = "Unlock your Mac session to connect."
                return
            }
            unlocked = true
        }
        #endif
        do {
            let phone = try connectPhone(credential)
            session.phone = phone
            try await reconnectReads(via: phone)
        } catch {
            disconnect()
            self.error = unavailable
        }
    }

    private func reconnectReads(via phone: any MobileConnection) async throws {
        needsStartOffer = true
        recoveredPlanPage = nil
        if pendingStart != nil { try await checkStartReceipt(via: phone) }
        try await checkThreadReceipt(via: phone)
        try await checkQueueReceipt(via: phone)
        try await checkParkedQueueReceipt(via: phone)
        #if os(iOS)
        if let pending = work.pending, let id = pending.id {
            let receipt = try await send(Request(action: "workReceipt", id: id), via: phone)
            if work.pending?.id == id { work.sent(receipt, request: pending, checking: true) }
        }
        #endif
        // Navigation can supersede an in-flight Home page. Retry just the
        // destination read on this connection, without repeating receipt checks.
        while true {
            let scope = homeScope
            do {
                try await refresh(phone, probeHidden: true)
                break
            } catch is CancellationError where scope != homeScope && permits(phone) && !Task.isCancelled {
                continue
            }
        }
        let direct = try await phone.isDirect()
        try Task.checkCancellation()
        guard permits(phone) else { throw PilotError.inactive }
        session.route = direct ? "Direct" : "Relay"
        online = true
        scheduleReplyDraftSave()
    }

    private func readFailed(_ failure: any Error, via phone: any MobileConnection) {
        guard !(failure is CancellationError), !Task.isCancelled, permits(phone), !recovering else { return }
        guard online, mode.isLive, Phone.isRecoverableReadFailure(failure), let credential else {
            connectionLost(phone)
            if failure as? PilotError == .denied { error = "Your Mac denied access. Check the pairing on your Mac and reconnect." }
            return
        }
        detachPhone()
        let attempt = foreground
        recovery = Task {
            defer {
                recovery = nil
                for waiter in recoveryWaiters.values { waiter.finish() }
                recoveryWaiters.removeAll()
            }
            @MainActor func current() -> Bool {
                guard !Task.isCancelled, !connecting, phase == .active, foreground == attempt, let saved = self.credential,
                      saved.identity == credential.identity, saved.mode == credential.mode,
                      saved.address.utf8.elementsEqual(credential.address.utf8) else { return false }
                #if os(iOS)
                return unlocked
                #else
                return true
                #endif
            }
            // The Mac helper first restarts after five seconds. Keep three attempts,
            // with the final one after that restart even for immediate failures.
            for delay in [Duration.milliseconds(250), .seconds(1), .seconds(5)] {
                do {
                    try await recoverySleep(delay)
                    guard current() else { return }
                    let replacement = try connectPhone(credential)
                    session.phone = replacement
                    try await reconnectReads(via: replacement)
                    return
                } catch {
                    guard current() else { return }
                    detachPhone()
                    if error as? PilotError == .denied {
                        online = false
                        self.error = "Your Mac denied access. Check the pairing on your Mac and reconnect."
                        return
                    }
                    if !Phone.isRecoverableReadFailure(error) { break }
                }
            }
            guard current() else { return }
            online = false
            error = "Connection lost. Reconnect to check the Mac."
        }
    }

    func update() async {
        #if os(iOS)
        if reconnectOnActive && phase == .active && !connecting && !checking && !session.busy {
            // Authentication can change the scene phase and cancel the polling task.
            Task { await reconnect() }
            return
        }
        #endif
        guard online, !navigating, pendingStart == nil || startDelivery == .sending,
              session.pending == nil || session.thread.replySending, !session.refreshNeeded,
              let phone = session.phone, permits(phone) else { return }
        if mode == .home && !showsHome && threadID == nil && parkedQueues.isEmpty && startDelivery != .sending { return }
        let covered = contentCovered
        if covered && startDelivery != .sending && !session.thread.replySending &&
            session.thread.queued == nil && parkedQueues.isEmpty { return }
        // Track the read separately from writes so polling keeps the board controls usable.
        await performRead {
            do {
                if self.startDelivery == .sending {
                    try await self.checkStartReceipt(via: phone)
                    if self.pendingStart != nil { return }
                }
                if self.session.thread.replySending {
                    try await self.checkThreadReceipt(via: phone)
                    if self.session.thread.replySending { return }
                }
                try await self.checkQueueReceipt(via: phone)
                // A covered tick leaves the dismissal refresh to the wake, even if its receipt finishes late.
                try Task.checkCancellation()
                if !covered && !self.contentCovered {
                    self.wakeRequested = false
                    self.refreshingContent = true
                    self.pollingHome = self.mode == .home && self.showsHome
                    defer {
                        self.refreshingContent = false
                        self.pollingHome = false
                    }
                    try await self.refresh(phone)
                }
                if !self.session.busy { try await self.checkParkedQueueReceipt(via: phone) }
            } catch {
                self.readFailed(error, via: phone)
            }
        }
    }

    private func performRead(_ action: @escaping @MainActor () async -> Void) async {
        guard poll == nil, !Task.isCancelled else { return }
        let read = Task {
            defer { poll = nil }
            await action()
        }
        poll = read
        await withTaskCancellationHandler { await read.value } onCancel: { read.cancel() }
    }

    func openLinkedSession(_ id: String, from origin: String?) async {
        guard origin != id else { return }
        await openThread(id, fromSearch: true, fromWork: searchID == nil && destination != .home, replacing: origin)
    }

    func openThread(_ id: String, fromSearch: Bool = false, fromWork: Bool = false, replacing: String? = nil, current: () -> Bool = { true }) async {
        guard mode == .home, online, !connecting, !recovering, !session.busy, threadID == replacing, pendingStart == nil,
              !id.isEmpty, id.utf8.count <= 256,
              let phone = session.phone, permits(phone) else { return }
        session.busy = true
        defer {
            session.busy = false
            scheduleReplyDraftSave()
        }
        poll?.cancel()
        await poll?.value
        guard !Task.isCancelled, current(), threadID == replacing, online, permits(phone),
              fromSearch || fromWork || home?.cards.contains(where: { $0.session.utf8.elementsEqual(id.utf8) }) == true else { return }
        homeNotice = ""
        selectThread(id, fromWork: fromWork)
        do {
            try await checkThreadReceipt(via: phone)
            try await checkQueueReceipt(via: phone)
            try await refresh(phone)
        } catch {
            readFailed(error, via: phone)
        }
    }

    func backToHome() {
        guard mode == .home, online, !connecting, !recovering, !session.busy,
              let phone = session.phone, permits(phone) else { return }
        if threadID != nil {
            poll?.cancel()
            selectThread(nil)
        }
        homeNotice = ""
    }

    func automaticHomeOffset(nearby offset: Int?) -> Int? {
        // A covered footer must clear the task ID so it can retry the same offset on return.
        guard canLoadMoreHome, !homeLoadFailed, home?.nextOffset == offset else { return nil }
        return offset
    }

    func loadMoreHome(at offset: Int, retry: Bool = false) async {
        while let poll, !Task.isCancelled { await poll.value }
        guard !Task.isCancelled, mode == .home, online, !navigating, canLoadMoreHome, retry || !homeLoadFailed,
              let home, home.nextOffset == offset, let phone = session.phone, permits(phone) else { return }
        let scope = homeScope
        await performRead {
            guard self.canLoadMoreHome else { return }
            self.loadingMoreHome = true
            self.pollingHome = true
            defer {
                self.loadingMoreHome = false
                self.pollingHome = false
            }
            do {
                let updated = try await home.loadingMore {
                    try await self.readHomeBatch(at: $0, via: phone, pinnedOnly: home.pinnedOnly,
                                                 previous: home, scope: scope, pagination: true)
                }
                try Task.checkCancellation()
                guard self.permits(phone), scope == self.homeScope else { return }
                self.applyHome(updated)
                self.homeLoadFailed = false
            } catch is SubmissionWaiting {
                // Keep the loaded board available when Start interrupts pagination.
            } catch {
                guard !(error is CancellationError), !Task.isCancelled, self.permits(phone), scope == self.homeScope else { return }
                self.homeLoadFailed = true
                if Phone.isRecoverableReadFailure(error) || error as? PilotError == .denied {
                    self.readFailed(error, via: phone)
                }
            }
        }
    }

    @discardableResult func showPinned(_ pinnedOnly: Bool) async -> Bool {
        guard let home, home.pinFilter != nil else { return !pinnedOnly }
        if home.pinnedOnly == pinnedOnly { return true }
        guard mode == .home, online, !connecting, !recovering, !session.busy, threadID == nil,
              let phone = session.phone, permits(phone) else { return false }
        session.busy = true
        defer { session.busy = false }
        poll?.cancel()
        await poll?.value
        guard online, permits(phone) else { return false }
        do {
            let page = try await readHomeBatch(at: 0, via: phone, pinnedOnly: pinnedOnly)
            homeLoadFailed = false
            applyHome(page)
            homeNotice = page.pinnedOnly == pinnedOnly ? "" : "The Pinned filter is unavailable on this Mac."
            return page.pinnedOnly == pinnedOnly
        } catch {
            guard permits(phone) else { return false }
            homeNotice = "Couldn’t load sessions from your Mac. Try again."
            return false
        }
    }

    func setPin(_ card: HomeCard) async {
        guard mode == .home, online, !connecting, !recovering, !session.busy, threadID == nil,
              let pin = card.pin, let phone = session.phone, permits(phone) else { return }
        session.busy = true
        defer { session.busy = false }
        poll?.cancel()
        await poll?.value
        guard online, permits(phone) else { return }

        // An interrupted acknowledgement may have followed a committed write.
        // Read current Mac state before offering another action.
        var request = pin.request(session: card.session)
        if card.completion != nil { request.includeDone = true }
        let result = try? await send(request, via: phone)
        guard permits(phone) else { return }
        do {
            try await readHome(via: phone)
            switch result?.status {
            case "ok": homeNotice = ""
            case "stale": homeNotice = "Pins were refreshed. Review the current pin before trying again."
            case "denied": homeNotice = "Enable interactive controls in Orbit’s Mobile settings on your Mac."
            case "unavailable": homeNotice = "This session is unavailable."
            case nil: homeNotice = "Couldn’t confirm the change. Pins were refreshed from your Mac."
            default: homeNotice = "Couldn’t change the pin. Try again."
            }
        } catch is CancellationError {
            return
        } catch {
            guard permits(phone) else { return }
            disconnect()
            self.error = "Reconnect to check pins on your Mac."
        }
    }

    func threadCompletion(for id: String) async -> SessionCompletion? {
        guard mode == .home, online, !connecting, !recovering, !session.busy, threadID == id,
              let shown = session.page?.completion, let phone = session.phone, permits(phone) else { return nil }
        do {
            let result = try await send(Request(action: "sessionDoneOptions", session: id), via: phone)
            guard threadID == id, !Task.isCancelled else { return nil }
            guard session.page?.completion == shown else {
                session.notice = "This session changed. Review its current state before trying again."
                return nil
            }
            switch result.status {
            case "ok": return result.completion
            case "unavailable":
                session.notice = "This session is unavailable."
                return nil
            default:
                session.notice = "Session controls are unavailable. Check Mobile settings on your Mac."
                return nil
            }
        } catch {
            if permits(phone), threadID == id, !Task.isCancelled {
                session.notice = "Couldn’t load session actions. Try again."
            }
            return nil
        }
    }

    func setSessionCompletion(_ completion: SessionCompletion, choice: SessionCompletionChoice,
                              id: String, fromThread: Bool) async {
        guard mode == .home, online, !connecting, !recovering, !session.busy, pendingStart == nil,
              fromThread ? (threadID == id && session.pending == nil && !session.refreshNeeded) : threadID == nil,
              let request = completion.request(session: id, choice: choice),
              let phone = session.phone, permits(phone) else { return }
        session.busy = true
        defer { session.busy = false }
        poll?.cancel()
        await poll?.value
        guard online, permits(phone), !Task.isCancelled else { return }

        // A lost response can follow a committed change. Refresh both views before offering another action.
        let result = try? await send(request, via: phone)
        guard permits(phone) else { return }
        do {
            try await readHome(via: phone)
            // A filtered or paginated board can omit this session. Read the conversation
            // last so a reopen during the board refresh keeps it open.
            if fromThread { try await refresh(phone, homeAlreadyRead: true) }
            applyCompletionResult(result?.status, choice: choice, id: id, fromThread: fromThread)
        } catch is CancellationError {
            return
        } catch {
            connectionLost(phone)
        }
    }

    // A refresh alone can reflect a change from the Mac, or follow a lost acknowledgement.
    // Only a confirmed mark from this phone should trigger the animation.
    func applyCompletionResult(_ status: String?, choice: SessionCompletionChoice, id: String, fromThread: Bool) {
        let notice: String
        switch status {
        case "ok":
            notice = ""
            if choice != .reopen && stillDone(id, fromThread: fromThread) {
                if fromThread {
                    // The write still holds the busy guard. Park the draft just as Back does.
                    session.notice = ""
                    selectThread(nil, homeRefreshed: true)
                }
                homeNotice = ""
                completionFeedback = CompletionFeedback(count: completionFeedback.count + 1, fromThread: fromThread)
                #if os(iOS)
                AccessibilityNotification.Announcement("Session marked done").post()
                #endif
                return
            }
        case "stale": notice = "This session changed. Review its current state before trying again."
        case "denied": notice = "Enable interactive controls in Orbit’s Mobile settings on your Mac."
        case "unavailable": notice = "This session is unavailable."
        case nil: notice = "Couldn’t confirm the change. Session state was refreshed from your Mac."
        default: notice = "Couldn’t update the session. Try again."
        }
        if fromThread, threadID == id { session.notice = notice }
        else if !notice.isEmpty || !fromThread { homeNotice = notice }
    }

    private func stillDone(_ id: String, fromThread: Bool) -> Bool {
        if fromThread {
            guard threadID == id, session.page?.session == id, session.page?.completion?.done == true else { return false }
        }
        // A mark can move a card beyond the loaded pages. A visible card must agree.
        guard let card = home?.cards.first(where: { $0.session == id }) else { return true }
        // The Mac confirmed the selected batch. A new side session can join after that write.
        return card.completion?.done == true
    }

    func discardDraft(_ draft: StartDraft) {
        guard mode == .home, online, !session.busy, showsComposer, tabDraft === draft,
              pendingStart == nil, let phone = session.phone, permits(phone) else { return }
        drafts[draft.tab] = StartDraft(draft.choices, tab: draft.tab)
        startNotice = ""
    }

    func draftStatus(for card: HomeCard) -> HomeDraftStatus? {
        guard let state = threadStates[card.id] else { return nil }
        if state.pending != nil { return .checkDelivery }
        return state.composer.hasContent ? .draft : nil
    }

    func startSession(_ draft: StartDraft, revision: String, retryID: String?) async {
        guard mode == .home, online, !connecting, !recovering, !session.busy, showsComposer, tabDraft === draft,
              let phone = session.phone, permits(phone) else { return }
        #if os(iOS)
        guard canSendToAgent() else { return }
        #endif
        let optionsChanged = "The Mac’s options changed. Review them before starting again."
        let previous = pendingStart
        let previousDelivery = startDelivery
        let submission: StartSubmission
        if let retryID {
            guard let previous, previous.request.id == retryID, canRetryStart else { return }
            submission = previous
        } else {
            guard previous == nil else { return }
            guard let prepared = draft.submission(revision: revision) else {
                startNotice = optionsChanged
                return
            }
            submission = prepared
        }
        let request = submission.request
        #if os(iOS)
        conversationImages.remember(request.images)
        #endif
        let context = submissionContext
        @MainActor func current(_ device: Device) -> Bool {
            device.permitsSubmission(context, via: phone, request: request) && device.tabDraft === draft &&
                draft.matches(request) && submission.draftVersion.matches(draft.message) &&
                !draft.message.loading && !draft.message.isDictating
        }

        starting = true
        session.busy = true
        defer {
            starting = false
            session.busy = false
        }
        // Keep the tapped request fixed while a board read finishes. It may invalidate the destination.
        await poll?.value
        let unsent = "Session start canceled. Review your draft and options before trying again."
        if needsStartOffer && current(self) {
            do {
                let page = try await readHomeBatch(at: 0, via: phone, pinnedOnly: false, scope: homeScope, trackBoard: false)
                updateStartOptions(page.startOptions)
            } catch {
                draft.notice = unsent
                readFailed(error, via: phone)
                return
            }
        }
        guard current(self), pendingStart?.request.id == previous?.request.id else {
            if drafts[draft.tab] === draft { draft.notice = unsent }
            return
        }
        startNotice = ""
        pendingStart = submission
        startDelivery = .unconfirmed

        let result: ResultPage
        do {
            result = try await phone.send(request) { [weak self] in
                guard let self else { return false }
                return current(self) && self.pendingStart?.request.id == request.id
            }
        } catch PilotError.inactive {
            guard pendingStart?.request.id == request.id else { return }
            pendingStart = previous
            startDelivery = previousDelivery
            startNotice = unsent
            return
        } catch PilotError.oversized {
            guard pendingStart?.request.id == request.id else { return }
            pendingStart = previous
            startDelivery = previousDelivery
            startNotice = "This request is too large to send."
            return
        } catch is MobileWriteNotAttempted {
            guard pendingStart?.request.id == request.id else { return }
            pendingStart = previous
            startDelivery = previousDelivery
            startNotice = "Couldn’t connect to the Mac. Your draft is ready to try again."
            return
        } catch {
            guard pendingStart?.request.id == request.id else { return }
            startDelivery = .unknown
            startNotice = "Delivery is uncertain. Check delivery before starting again."
            connectionLost(phone)
            return
        }
        guard pendingStart?.request.id == request.id else { return }
        guard submissionDestination == context.destination, sameGrant(as: context.credential), permits(phone) else {
            startDelivery = .unknown
            startNotice = "Check delivery before starting again."
            return
        }

        if acceptStart(result) {
            await refreshAfterStart(via: phone)
            return
        }
        switch result.status {
        case "sending":
            startDelivery = .sending
            startNotice = "Starting session…"
            return
        case "reviewOnMac": startNotice = "Paste the agent definition into Agents on your Mac to review it."
        case "invalid": startNotice = "The Mac rejected the message or its attachments."
        case "failed": startNotice = "The Mac couldn’t start the session."
        case "stale": startNotice = optionsChanged
        case "unknown", "conflict", "denied":
            startDelivery = .unknown
            startNotice = "The Mac couldn’t confirm delivery. Check delivery before starting again."
            return
        default:
            startNotice = "No confirmation. Check delivery before starting again."
            return
        }
        pendingStart = nil
        if result.status == "stale" || result.status == "failed" {
            if showsHome { await refreshAfterStart(via: phone) }
            else {
                do {
                    let page = try await readHomeBatch(at: 0, via: phone, pinnedOnly: false, scope: homeScope, trackBoard: false)
                    if permits(phone) { updateStartOptions(page.startOptions) }
                } catch { readFailed(error, via: phone) }
            }
        }
    }

    func checkStartDelivery() async {
        guard mode == .home, online, !navigating, pendingStart != nil,
              let phone = session.phone, permits(phone) else { return }
        session.busy = true
        defer { session.busy = false }
        do {
            try await checkStartReceipt(via: phone)
            try await refresh(phone)
        } catch {
            readFailed(error, via: phone)
        }
    }

    private func checkStartReceipt(via phone: any MobileConnection) async throws {
        guard let pendingStart else { return }
        let receipt = try await send(Request(action: "receipt", id: pendingStart.request.id), via: phone)
        guard self.pendingStart?.request.id == pendingStart.request.id else { return }
        if acceptStart(receipt) { return }
        switch receipt.status {
        case "sending":
            startDelivery = .sending
            startNotice = "Starting session…"
        case "missing":
            if startDelivery == .sending || startDelivery == .unknown {
                startDelivery = .unknown
                startNotice = "The Mac couldn’t confirm delivery. Check Home on your Mac before editing or starting again."
            } else {
                startDelivery = .missing
                startNotice = "The Mac has no receipt for this request."
            }
        case "unknown", "conflict":
            startDelivery = .unknown
            startNotice = "The Mac couldn’t confirm delivery. Check Home on your Mac before editing or starting again."
        case "failed", "invalid", "stale":
            startNotice = "The Mac couldn’t start the session."
            self.pendingStart = nil
            startDelivery = .unconfirmed
        default:
            if startDelivery != .unknown && startDelivery != .sending {
                startDelivery = .unconfirmed
                startNotice = "No confirmation. Check delivery before starting again."
            }
        }
    }

    func resumeStartEditing() {
        guard mode == .home, online, !navigating, threadID == nil, pendingStart != nil,
              startDelivery == .missing || startDelivery == .unknown,
              let phone = session.phone, permits(phone) else { return }
        pendingStart = nil
        startNotice = startDelivery == .unknown ? "The previous start remains unconfirmed." : ""
        startDelivery = .unconfirmed
    }

    private func acceptStart(_ result: ResultPage) -> Bool {
        guard result.status == "accepted", let id = result.session, !id.isEmpty else { return false }
        // An interview opens only while Agents is still in front. Ordinary Home starts retain Search's return path.
        let openHere = pendingStart?.tab == destination && (destination != .agents || searchID == nil)
        let checkLink = pendingStart?.request.workTarget != nil && result.meetingLinked != true
        if let pendingStart, let draft = drafts[pendingStart.tab] {
            draft.notice = ""
            if pendingStart.draftVersion.matches(draft.message) {
                drafts[draft.tab] = StartDraft(draft.choices, tab: draft.tab)
            }
        }
        pendingStart = nil
        startDelivery = .unconfirmed
        guard openHere else {
            if checkLink { homeNotice = "Session started. Check the meeting link on your Mac." }
            return true
        }
        homeNotice = ""
        selectThread(id, fromWork: destination != .home)
        if checkLink { session.notice = "Session started. Check the meeting link on your Mac." }
        return true
    }

    private func refreshAfterStart(via phone: any MobileConnection) async {
        do { try await refresh(phone) }
        catch { readFailed(error, via: phone) }
    }

    private func connectionLost(_ phone: any MobileConnection) {
        guard session.phone === phone else { return }
        disconnect()
        error = "Connection lost. Reconnect to check the Mac."
    }

    private func updateSubmittedThread(_ context: SubmissionContext, _ update: (inout Session.ThreadState) -> Void) {
        let key = context.threadID.map { Data($0.utf8) }
        if threadID.map({ Data($0.utf8) }) == key {
            update(&session.thread)
        } else if let key {
            var state = threadStates[key] ?? .init()
            update(&state)
            storeThread(state, for: key)
        }
    }

    func submit(_ action: String, shown: WriteTarget?) async {
        let takesPriority = action == "reply" || action == "queue"
        guard online, !connecting, !recovering, !session.busy, takesPriority || !checking, let page = session.page,
              let phone = session.phone, permits(phone) else { return }
        let target = WriteTarget(page)
        let changed = "Request canceled. Review the current session before trying again."
        if takesPriority && target != shown {
            session.notice = changed
            return
        }
        session.busy = true
        defer {
            session.busy = false
            scheduleReplyDraftSave()
        }

        if action == "refresh" && session.refreshNeeded {
            await refreshAfterReceipt(phone, notice: session.notice)
            return
        }

        if session.thread.updating != nil, ["sessionSetting", "reply", "queue"].contains(action) { return }
        if action == "queue", session.thread.queued != nil { return }
        let previous = session.pending
        if action == "check", mode.isLive, let previous, !previous.isDecision || previous.request.isControl {
            do {
                try await checkThreadReceipt(via: phone)
                await refreshAfterReceipt(phone, notice: session.notice)
            } catch {
                connectionLost(phone)
            }
            return
        }
        if action == "edit", !session.thread.replySending, let previous, (!previous.isDecision || previous.request.isControl), previous.target == shown,
           session.thread.replyOutcomeUnknown || (page.attachments != true && previous.request.images != nil) {
            if previous.request.action == "queue" { session.composer.restoreIfEmpty(previous.request) }
            session.protectUnsentReplyDraft(previous)
            session.pending = nil
            session.thread.replyOutcomeUnknown = false
            return
        }
        var write: PendingWrite
        if action == "retry" {
            guard let previous, !previous.request.isControl, previous.target == shown,
                  !session.thread.replySending, !session.thread.replyOutcomeUnknown else { return }
            write = previous
        } else {
            var request = Request(action: action, id: UUID().uuidString, session: page.session, generation: page.generation)
            guard previous == nil, !session.refreshNeeded, action == "sessionSetting" ? page.session == shown?.session : target == shown,
                  request.isControl ? mode == .home : ["reply", "allow", "deny"].contains(action) else { return }
            let draft = ["reply", "queue", "steer"].contains(action) ? session.composer : nil
            if let draft {
                guard draft.canSend, draft.items.isEmpty || page.attachments == true else { return }
                request.text = draft.text
                request.images = draft.images
                if mode.isLive && action == "reply" { request.pendingReceipt = true }
            }
            if action == "sessionSetting" {
                guard let setting = shown?.setting else { return }
                request.generation = shown?.settingsGeneration
                switch setting {
                case let .model(id): request.model = id
                case let .effort(level): request.effort = level
                }
            } else if request.isControl {
                request.generation = request.isPromptDecision
                    ? page.prompt?.generation : page.controls?.generation
                request.answers = action == "answer" ? shown?.answers : nil
                request.confirmed = action == "stop" ? true : nil
            }
            write = PendingWrite(request: request, target: target, draftVersion: draft?.version)
        }
        guard write.matches(page, mode: mode),
              !write.isDecision || session.decided != write.target else { return }

        #if os(iOS)
        if write.request.needsAIConsent && !canSendToAgent() { return }
        conversationImages.remember(write.request.images)
        #endif

        let context = submissionContext
        @MainActor func current(_ device: Device, pendingID: String?, write: PendingWrite) -> Bool {
            let session = device.session
            guard device.permitsSubmission(context, via: phone, request: write.request),
                  session.pending?.request.id == pendingID, !session.refreshNeeded,
                  let latest = session.page, write.matches(latest, mode: device.mode),
                  write.request.action == "sessionSetting" || WriteTarget(latest) == write.target,
                  !write.isDecision || session.decided != write.target else { return false }
            if session.thread.updating != nil, ["sessionSetting", "reply", "queue"].contains(write.request.action) {
                return false
            }
            if write.request.action == "queue", session.thread.queued != nil { return false }
            return write.draftVersion?.matches(session.composer) != false &&
                (write.draftVersion == nil || (!session.composer.loading && !session.composer.isDictating))
        }

        func noteUnsent(_ notice: String, reserved: Bool = false) {
            let sameGrant = sameGrant(as: context.credential)
            guard sameGrant || reserved else { return }
            updateSubmittedThread(context) { state in
                if reserved {
                    guard state.pending?.request.id == write.request.id else { return }
                    state.pending = sameGrant ? previous : nil
                    followUpRecoveries.removeAll { $0.id == write.request.id }
                } else if state.pending?.request.id != previous?.request.id && !state.notice.isEmpty {
                    return
                }
                state.notice = notice
            }
        }

        func noteUnconfirmed() {
            guard sameGrant(as: context.credential) else { return }
            updateSubmittedThread(context) { state in
                guard state.pending?.request.id == write.request.id else { return }
                state.replyOutcomeUnknown = mode.isLive && !write.isDecision
                state.notice = "No receipt. The request’s outcome is unknown."
            }
        }

        if takesPriority { await poll?.value }
        guard current(self, pendingID: previous?.request.id, write: write) else {
            noteUnsent(changed)
            return
        }

        #if os(iOS)
        if mode.isLive && (write.isDecision || write.request.action == "stop") {
            let reason = switch write.request.action {
            case "allow", "allowOnce": "Confirm Allow once for this request."
            case "answer": "Confirm these answers."
            case "savePlan": "Save this plan for future agent runs."
            case "dismissPlan": "Dismiss this proposed plan."
            case "stop": "Confirm Stop for this turn."
            default: "Confirm Deny for this request."
            }
            guard await authenticate(reason), permits(phone) else {
                if previous == nil { session.notice = "Authenticate to confirm this action." }
                return
            }
        }
        #endif

        let fastQueue = action == "queue" && session.page?.fastQueue == true
        if mode.isLive && !fastQueue && (write.isDecision || write.request.isControl || previous != nil) {
            do {
                try await refresh(phone)
            } catch {
                if !(error is CancellationError), permits(phone) {
                    disconnect()
                    self.error = unavailable
                }
                noteUnsent(changed)
                return
            }
        }
        guard current(self, pendingID: previous?.request.id, write: write) else {
            noteUnsent(changed)
            return
        }

        if write.request.isReplyMessage, mode == .home, session.composer.supportsSharedReply, let id = threadID {
            let state = session.thread
            let shared = state.sharedReply
            cancelReplyDraftTimer()
            while let saving = shared.saving { await saving.value }
            guard current(self, pendingID: previous?.request.id, write: write) else {
                noteUnsent(changed)
                return
            }
            if previous == nil && shared.needsSave(state.composer) {
                await saveReplyDraft(state, id: id, via: phone)?.value
            }
            guard current(self, pendingID: previous?.request.id, write: write) else {
                noteUnsent(changed)
                return
            }
            guard !shared.blocksSend, !shared.needsSave(state.composer),
                  previous == nil || write.request.draftRevision == shared.revision else {
                noteUnsent(shared.conflict != nil ? "Choose which draft to use before sending." :
                           "Check the saved draft before sending again.")
                return
            }
            if previous == nil { write.request.draftRevision = shared.revision }
        }

        let submitted = write
        session.pending = submitted
        let receipt: ResultPage
        do {
            receipt = try await phone.send(submitted.request) { [weak self] in
                guard let self else { return false }
                return current(self, pendingID: submitted.request.id, write: submitted) &&
                    (!fastQueue || self.session.page?.fastQueue == true)
            }
        } catch PilotError.inactive {
            noteUnsent(changed, reserved: true)
            return
        } catch PilotError.oversized {
            noteUnsent("This request is too large to send.", reserved: true)
            return
        } catch is MobileWriteNotAttempted {
            noteUnsent("Couldn’t connect to the Mac. Review the session and try again.", reserved: true)
            return
        } catch {
            noteUnconfirmed()
            if mode.isLive && sameGrant(as: context.credential) && permits(phone) {
                disconnect()
                self.error = "Connection lost. Reconnect to check the session."
            }
            return
        }

        guard submissionDestination == context.destination, sameGrant(as: context.credential),
              session.pending?.request.id == write.request.id, permits(phone) else {
            noteUnconfirmed()
            return
        }
        if write.request.isControl {
            session.applyControlReceipt(receipt.status, write: write)
            session.refreshNeeded = session.pending == nil
            await refreshAfterReceipt(phone, notice: session.notice)
            return
        }
        let notice: String
        switch receipt.status {
        case "accepted",
             "answered" where write.isDecision:
            if write.request.action == "reply" { session.clearSubmittedDraft(write) }
            if mode.isLive && write.isDecision { session.decided = write.target }
            notice = ""
        case "sending" where write.request.pendingReceipt == true:
            session.applyReceipt(receipt.status, mode: mode)
            return
        case "unknown", "conflict", "denied":
            notice = "Delivery is uncertain. Check the session on your Mac before sending again."
            if !write.isDecision {
                session.thread.replyOutcomeUnknown = true
                session.notice = notice
                return
            }
        case "invalid", "failed": notice = "The Mac rejected this request."
        case "stale":
            session.protectUnsentReplyDraft(write)
            if mode.isLive && write.isDecision { session.decided = write.target }
            notice = "The request changed. Review the current session."
        case "busy": notice = "The Mac is busy. Check the session before trying again."
        case "blocked": notice = receipt.blocked ?? "The Mac is blocking new messages."
        default:
            if mode.isLive && !write.isDecision { session.thread.replyOutcomeUnknown = true }
            session.notice = "No confirmation. The request’s outcome is unknown."
            return
        }
        session.pending = nil
        session.refreshNeeded = true
        await refreshAfterReceipt(phone, notice: notice)
    }

    private func refreshAfterReceipt(_ phone: any MobileConnection, notice: String) async {
        session.notice = notice
        guard permits(phone) else { return }
        do {
            try await refresh(phone)
        } catch {
            if mode.isLive { readFailed(error, via: phone) }
        }
    }

    #if os(iOS)
    func forget() {
        allowsAISharing = false
        showingAIConsent = false
        for query in [Credential.pendingQuery, Credential.query] {
            let result = SecItemDelete(query as CFDictionary)
            guard result == errSecSuccess || result == errSecItemNotFound else {
                disconnect()
                error = "Unlock your phone to forget this Mac."
                return
            }
            pendingPairing = nil
        }
        clearConnection()
    }
    #endif

    func clearConnection() {
        #if os(iOS)
        conversationImages.clear()
        // Detach first so a pending read cannot use this connection again.
        // Forget locally even when the Mac cannot acknowledge the unsubscribe.
        if mode == .home, online, let phone = session.phone, permits(phone) {
            session.phone = nil
            Task {
                _ = try? await phone.send(Request(action: "unsubscribe")) {
                    UIApplication.shared.applicationState == .active
                }
                await phone.close()
            }
        }
        OrbitAlerts.shared.reset()
        unlocked = false
        reconnectOnActive = false
        #endif
        disconnect()
        credential = nil
        pendingPairing = nil
        session.page = nil
        session.resetTranscript(clearRows: true)
        session.thread = .init()
        threadStates.removeAll()
        parkedQueues.removeAll()
        followUpRecoveries.removeAll()
        threadID = nil
        home = nil
        showDestination(.home)
        interruptedHomeCount = nil
        session.macTheme = nil
        homeLoadFailed = false
        homeNotice = ""
        drafts.removeAll()
        pendingStart = nil
        startDelivery = .unconfirmed
        #if os(iOS)
        work.reset()
        #endif
        error = ""
    }

    #if os(macOS)
    var verifying: Bool { ProcessInfo.processInfo.environment["PILOT_CAPTURE"] == "verify" }
    func verify() async {
        guard verifying else { return }
        guard online else { exit(1) }
        await reconnect()
        guard online else { exit(1) }
        session.draft = "Rerun just the two failing checks."
        await submit("reply", shown: session.page.map(WriteTarget.init))
        guard session.page?.command == "npm test" else { exit(1) }
        try? await Task.sleep(for: .milliseconds(400))
        await submit("allow", shown: session.page.map(WriteTarget.init))
        guard session.page?.messages?.last == "Simulated rerun complete." else { exit(1) }
        NSApp.terminate(nil)
    }
    #endif
}

struct DeviceView: View {
    @State private var device = Device()
    @State private var showFollowUpRecovery = false
    #if os(iOS)
    @State private var browsing = HomeBrowsing()
    @AppStorage("colorTheme") private var colorTheme = ""
    private var theme: MobileTheme { .resolve(override: colorTheme, mac: device.session.macTheme) }
    #endif
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            #if os(iOS)
            if phase == .active { MobileRoot(device: device, browsing: $browsing, colorTheme: $colorTheme) }
            else { Color.black.ignoresSafeArea().accessibilityHidden(true) }
            #else
            content
            #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .disabled(showFollowUpRecovery)
        .safeAreaInset(edge: .bottom) {
            if phase == .active, device.followUpRecovery != nil {
                Button("Recover follow-up draft") { showFollowUpRecovery = true }
                    .buttonStyle(.bordered)
                    .padding(8)
            }
        }
        .alert(device.followUpRecovery?.dropped == true ? "Follow-up dropped" : "Follow-up delivery unconfirmed",
               isPresented: $showFollowUpRecovery, presenting: device.followUpRecovery) { recovery in
            #if os(iOS)
            if recovery.request.images != nil {
                Button("Copy to Home draft") { device.dismissFollowUpRecovery(copy: true) }
                    .disabled(!device.canPrefillHomeDraft || device.session.busy)
                Button("Later") {}
            } else {
                Button("Copy draft") { device.dismissFollowUpRecovery(copy: true) }
            }
            #else
            Button("Copy draft") { device.dismissFollowUpRecovery(copy: true) }
            #endif
            Button("Dismiss", role: .cancel) { device.dismissFollowUpRecovery(copy: false) }
        } message: { recovery in
            Text((recovery.dropped ? "" : "Check the original session on your Mac. ") +
                 (recovery.request.images == nil ? "You can copy the draft here." :
                    "Copy the message and attachments to an empty Home draft."))
        }
        .onChange(of: phase) { _, value in if value != .active { showFollowUpRecovery = false } }
        #if os(iOS)
        .environment(\.orbitTheme, theme)
        .preferredColorScheme(theme.scheme)
        .onChange(of: phase, initial: true) { _, phase in device.sceneChanged(phase) }
        // Keep media review alive while a brief interruption hides MobileRoot.
        .fullScreenCover(item: $device.cameraDraft) { draft in
            let close = { if device.cameraDraft === draft { device.cameraDraft = nil } }
            Group {
                if device.cameraDraft === draft {
                    switch device.mediaSource {
                    case .camera: CameraPicker(draft: draft, active: $device.cameraDraft)
                    case .library(let items): LibraryReview(draft: draft, selection: items, dismiss: close)
                    case .attachment(let item): AttachmentReview(draft: draft, item: item, dismiss: close)
                    }
                }
            }
            .accessibilityHidden(phase != .active)
            .overlay {
                if phase != .active { Color.black.ignoresSafeArea() }
            }
        }
        .sheet(isPresented: Binding(get: { device.scanID != nil }, set: { if !$0 { device.scanID = nil } })) {
            if phase == .active, let id = device.scanID {
                Scanner { payload in
                    Task { @MainActor in
                        guard phase == .active, device.scanID == id else { return }
                        device.scanID = nil
                        if let payload { await device.pair(payload) }
                        else { device.error = "Camera unavailable. Try scanning again." }
                    }
                }
                .overlay(alignment: .topTrailing) {
                    Button("Cancel") { device.scanID = nil }
                        .buttonStyle(.borderedProminent).tint(.black.opacity(0.7)).padding()
                }
            } else {
                Color.black.ignoresSafeArea()
            }
        }
        .privacySensitive()
        #else
        .preferredColorScheme(.dark)
        #endif
        #if os(macOS)
        .task {
            await device.start()
            await device.verify()
        }
        #endif
        .task(id: phase) {
            guard phase == .active else { return }
            #if os(macOS)
            if device.verifying { return }
            #else
            // A background launch must never read the interactive pairing.
            await device.start()
            #endif
            await device.runRefreshLoop()
        }
        #if os(iOS)
        .task(id: phase) {
            guard phase == .active else { return }
            while !Task.isCancelled {
                await OrbitAlerts.shared.update(device)
                try? await Task.sleep(for: .seconds(2))
            }
        }
        #endif
    }

    #if os(macOS)
    private var content: some View {
        VStack(spacing: 18) {
            if device.online {
                Conversation(session: device.session, mode: device.mode, checking: device.checking) { action, target in
                    Task { await device.submit(action, shown: target) }
                }.disabled(phase != .active)
            } else if !device.code.isEmpty {
                Text("Confirm on your Mac").font(.title2.bold())
                Text(verbatim: device.code).font(.system(size: 42, weight: .semibold, design: .monospaced)).tracking(4)
                Text("Enter this code in the pairing window.")
            } else if device.connecting {
                ProgressView("Connecting…")
            } else {
                Image(systemName: "laptopcomputer").font(.largeTitle).foregroundStyle(.mint)
                Text("Orbit").font(.title.bold())
                if !device.error.isEmpty { Text(verbatim: device.error).foregroundStyle(.orange) }
                if device.credential != nil {
                    Button("Reconnect") { Task { await device.reconnect() } }
                        .buttonStyle(.borderedProminent).disabled(device.checking || device.session.busy)
                }
            }
        }.padding(.vertical)
    }
    #endif
}

#if os(iOS)
struct Scanner: UIViewControllerRepresentable {
    let found: @MainActor (String?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(found) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let view = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])])
        view.delegate = context.coordinator
        return view
    }
    func updateUIViewController(_ view: DataScannerViewController, context: Context) {
        guard !view.isScanning else { return }
        do { try view.startScanning() } catch { found(nil) }
    }
    static func dismantleUIViewController(_ view: DataScannerViewController, coordinator: Coordinator) {
        view.delegate = nil
        view.stopScanning()
    }
    @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: @MainActor (String?) -> Void
        init(_ found: @escaping @MainActor (String?) -> Void) { self.found = found }
        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            found(nil)
        }
        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case let .barcode(code) in items {
                if let payload = code.payloadStringValue { scanner.stopScanning(); found(payload); break }
            }
        }
    }
}
#endif

#if !COMPANION
@main struct OrbitDevice: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(AlertDelegate.self) private var alertDelegate
    init() { StatusRefresh.register() }
    #endif
    #if os(macOS)
    @NSApplicationDelegateAdaptor(Delegate.self) var delegate
    class Delegate: NSObject, NSApplicationDelegate {
        func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    }
    #endif
    var body: some Scene {
        #if os(macOS)
        Window("Orbit", id: "mobile") { DeviceView() }.defaultSize(width: 390, height: 680)
            .defaultPosition(UnitPoint(x: 0.77, y: 0.5))
        #else
        WindowGroup { DeviceView() }
        #endif
    }
}
#endif
