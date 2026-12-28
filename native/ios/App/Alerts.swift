import CryptoKit
import Foundation

private func alertDigest(_ value: String) -> Data {
    Data(SHA256.hash(data: Data(value.utf8)))
}

private extension OrbitReminderUpdate {
    var receipt: Data { alertDigest("reminder:" + key) }
    var eventDate: Date { Date(timeIntervalSince1970: Double(at) / 1000) }

    func isRecent(at now: Date) -> Bool {
        let age = now.timeIntervalSince(eventDate)
        return age >= 0 && age < 60 * 60
    }
}

struct SmartAlertSummary: Decodable {
    enum State: String, Codable {
        case working, needsYou, idle, failed
    }

    /// Why status is unavailable: the Mac's controls are off, or it predates status updates.
    static func unavailableNote(controlsOff: Bool) -> String {
        controlsOff
            ? "To get updates and Smart Notifications, open Settings → Mobile on your Mac and choose Enable controls."
            : "Update Orbit on your Mac to get Smart Notifications. Open Orbit to refresh Live Activity counts."
    }

    struct Item: Decodable {
        let key: String
        let state: State
        let event: String
        let at: Int64?
        let agent: Bool?
        var push: String?
        var title: String?

        init(key: String, state: State, event: String, at: Int64? = nil, agent: Bool? = nil) {
            self.key = key
            self.state = state
            self.event = event
            self.at = at
            self.agent = agent
        }

        var receipt: Data { alertDigest(key + ":" + state.rawValue + ":" + event) }

        var eventDate: Date? {
            at.map { Date(timeIntervalSince1970: Double($0) / 1000) }
        }
    }

    let working: Int
    let needsYou: Int
    let completed: Int
    let failed: Int
    let viewing: String?
    let items: [Item]?
    var available: Bool?
    var agentAttention: Int?
    var reminders: [OrbitReminderUpdate]?

    static func isLink(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func decode(_ json: String) throws -> Self {
        let summary = try JSONDecoder().decode(Self.self, from: Data(json.utf8))
        guard [summary.working, summary.needsYou, summary.completed, summary.failed].allSatisfy({ $0 >= 0 }),
              summary.viewing.map(isLink) != false,
              summary.agentAttention.map({ $0 >= 0 && $0 <= summary.needsYou }) != false,
              OrbitReminderUpdate.areValid(summary.reminders, isLink: isLink) else { throw InvalidSummary() }
        if let items = summary.items {
            var keys = Set<String>()
            guard items.allSatisfy({ isLink($0.key) && !$0.event.isEmpty && $0.event.utf8.count <= 256 &&
                keys.insert($0.key).inserted }) else { throw InvalidSummary() }
        }
        return summary
    }

    private struct InvalidSummary: Error {}
}

// Only the current opt-in can route a tap. The authenticated Mac resolves the opaque link.
struct AttentionPush: Sendable {
    let key: String
    let event: String
    let subscription: String

    init?(_ info: [AnyHashable: Any]) {
        guard let key = info["orbit"] as? String, SmartAlertSummary.isLink(key),
              let event = info["event"] as? String, SmartAlertSummary.isLink(event),
              let subscription = info["subscription"] as? String else { return nil }
        self.key = key
        self.event = event
        self.subscription = subscription
    }

    func matches(_ current: UUID?) -> Bool { subscription == current?.uuidString }
    var receipt: Data { alertDigest(key + ":needsYou:" + event) }
}

struct SmartAlert: Equatable {
    enum Kind: Equatable { case completion(Int), needsYou, agentAttention, failed, reminder }
    let kind: Kind
    let link: String?
    var sessionTitle: String? = nil

    var body: String {
        switch kind {
        case .completion(1): "A session finished."
        case .completion(let count): "\(count) sessions finished."
        case .needsYou: "A session needs your input."
        case .agentAttention: "An agent needs your input."
        case .failed: "A session stopped unexpectedly."
        case .reminder: "A reminder is due."
        }
    }
}

struct SmartAlertDelivery {
    let alert: SmartAlert
    let receipts: [Data]
    var priorKey: String? = nil

    static let needsYouPrefix = "needs."
    static let groupPrefix = "group."

    var requestKey: String {
        if let priorKey { return priorKey }
        let keys = receipts.map { $0.base64EncodedString() }
        if let key = keys.first, keys.count == 1 {
            let prefix = switch alert.kind {
            case .needsYou, .agentAttention: Self.needsYouPrefix
            case .reminder: "reminder."
            case .completion, .failed: "session."
            }
            return prefix + key
        }
        return Self.groupPrefix + alertDigest(keys.sorted().joined()).base64EncodedString()
    }
}

struct SmartAlertHistory: Codable, Equatable {
    private var previous: Set<Data>?
    private var receipts: [Data] = []
    private var sampledAt: Date?
    // Optional so history saved before enqueue retries still decodes.
    private var pending: [Data: Date]?
    private var completionKeys: [Data: String]?
    private static let terminalWindow: TimeInterval = 60 * 60
    private static let receiptLimit = 8192

    mutating func observe(_ summary: SmartAlertSummary, at now: Date, opening: String? = nil,
                          requestedAt: Date? = nil, foreground: Bool = false,
                          showTitles: Bool = false) -> [SmartAlertDelivery] {
        if let sampledAt, now < sampledAt { return [] }
        guard let items = summary.items else {
            previous = nil
            sampledAt = nil
            pending = nil
            completionKeys = nil
            return []
        }
        var next = Set<Data>()
        var seen = Set(receipts)
        var retry = [Data: Date]()
        var deliveries: [SmartAlertDelivery] = []
        typealias Completion = (key: String, receipt: Data, title: String?)
        var completed: [Completion] = []
        var priorCompletions: [String: [Completion]] = [:]
        for item in items {
            let key = alertDigest(item.key)
            next.insert(key)
            guard item.state != .working else { continue }
            // While APNs is deciding, leave the receipt available for a later local retry.
            if !foreground && item.state == .needsYou && item.push == "pending" { continue }
            let receipt = item.receipt
            let firstObservation = seen.insert(receipt).inserted
            if firstObservation { receipts.append(receipt) }
            // Consume foreground events (including pending retries) without queueing them on exit.
            if foreground || (item.state == .needsYou && item.push == "sent") { continue }
            guard let previous, let sampledAt, item.key != summary.viewing, item.key != opening else { continue }
            let retrySince = pending?[receipt]
            guard firstObservation || retrySince != nil else { continue }
            if item.state != .needsYou {
                // A Mac with event timestamps can report a newly finished card
                // even when no sample caught its working state.
                let since = item.eventDate ?? retrySince ?? sampledAt
                guard now.timeIntervalSince(since) <= Self.terminalWindow, since <= now else { continue }
                if retrySince == nil {
                    if let occurred = item.eventDate {
                        guard occurred > sampledAt else { continue }
                    } else {
                        guard previous.contains(key) else { continue }
                    }
                }
            }
            retry[receipt] = retrySince ?? now
            let title = showTitles ? item.title : nil
            switch item.state {
            case .needsYou:
                let kind: SmartAlert.Kind = item.agent == true ? .agentAttention : .needsYou
                deliveries.append(SmartAlertDelivery(alert: SmartAlert(kind: kind, link: item.key, sessionTitle: title), receipts: [receipt]))
            case .failed:
                deliveries.append(SmartAlertDelivery(alert: SmartAlert(kind: .failed, link: item.key), receipts: [receipt]))
            case .idle:
                if let priorKey = completionKeys?[receipt] {
                    priorCompletions[priorKey, default: []].append((item.key, receipt, title))
                } else {
                    completed.append((item.key, receipt, title))
                }
            case .working:
                break
            }
        }
        for reminder in summary.reminders ?? [] where reminder.isRecent(at: now) {
            let receipt = reminder.receipt
            let firstObservation = seen.insert(receipt).inserted
            if firstObservation { receipts.append(receipt) }
            guard !foreground, let sampledAt, reminder.session != summary.viewing, reminder.session != opening else { continue }
            let retrySince = pending?[receipt]
            guard retrySince != nil || (firstObservation && reminder.eventDate > sampledAt) else { continue }
            retry[receipt] = retrySince ?? now
            let alert = SmartAlert(kind: .reminder, link: reminder.session)
            deliveries.append(SmartAlertDelivery(alert: alert, receipts: [receipt]))
        }
        previous = next
        // A turn may finish after the Mac took this snapshot but before it arrived.
        sampledAt = requestedAt ?? now
        pending = retry
        if receipts.count > Self.receiptLimit { receipts.removeFirst(receipts.count - Self.receiptLimit) }
        var keys: [Data: String] = [:]
        func appendCompletions(_ group: [Completion], priorKey: String? = nil) {
            guard let first = group.first else { return }
            let names = group.lazy.compactMap(\.title).prefix(2).joined(separator: " · ")
            let alert = SmartAlert(kind: .completion(group.count), link: group.count == 1 ? first.key : nil,
                                   sessionTitle: names.isEmpty ? nil : names)
            let delivery = SmartAlertDelivery(alert: alert, receipts: group.map(\.receipt), priorKey: priorKey)
            let requestKey = delivery.requestKey
            for receipt in delivery.receipts { keys[receipt] = requestKey }
            deliveries.append(delivery)
        }
        // A restart can see a different set of finished cards. Keep the original
        // notification identifier for every eligible receipt from that enqueue.
        for key in priorCompletions.keys.sorted() {
            appendCompletions(priorCompletions[key] ?? [], priorKey: key)
        }
        appendCompletions(completed)
        completionKeys = keys.isEmpty ? nil : keys
        return deliveries
    }

    @discardableResult mutating func acknowledge(_ receipts: [Data]) -> Bool {
        var changed = false
        for receipt in receipts {
            if pending?.removeValue(forKey: receipt) != nil { changed = true }
            completionKeys?.removeValue(forKey: receipt)
        }
        if completionKeys?.isEmpty == true { completionKeys = nil }
        return changed
    }
}

@MainActor enum SmartAlertEnqueue {
    static func deliver(_ deliveries: [SmartAlertDelivery], prefix: String, enqueued: Set<String>,
                        current: () -> Bool, ownsPrefix: () -> Bool,
                        add: (String, SmartAlert) async throws -> Void, remove: (String) -> Void,
                        acknowledge: ([Data]) -> Void) async throws {
        var acknowledged: [Data] = []
        // A Live Activity change stops new deliveries but keeps this notification history.
        defer { if !acknowledged.isEmpty && ownsPrefix() { acknowledge(acknowledged) } }
        var deliveryError: Error?
        for delivery in deliveries {
            guard current(), ownsPrefix(), !Task.isCancelled else { break }
            let id = prefix + delivery.requestKey
            do {
                if !enqueued.contains(id) { try await add(id, delivery.alert) }
                acknowledged.append(contentsOf: delivery.receipts)
            } catch {
                deliveryError = error
            }
            // An opt-out or reset can remove all notifications while add is suspended.
            if !ownsPrefix() { remove(id) }
        }
        if let deliveryError { throw deliveryError }
    }
}

#if os(iOS)
@preconcurrency import ActivityKit
import SwiftUI
import UserNotifications

@MainActor final class AlertDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        OrbitAlerts.shared.registered(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        OrbitAlerts.shared.registered(nil)
    }

    // UIKit can restore a scene synchronously from the completion handler.
    // The async delegate trampoline may call it from a background executor.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler complete: @escaping @Sendable () -> Void) {
        let request = response.notification.request
        let id = request.identifier
        let link = request.content.userInfo["orbit"] as? String
        let push = AttentionPush(request.content.userInfo)
        let tapped = response.actionIdentifier == UNNotificationDefaultActionIdentifier
        Task { @MainActor in
            if tapped {
                if let push { OrbitAlerts.shared.openPush(push) }
                else { OrbitAlerts.shared.openNotification(link, requestID: id) }
            }
            complete()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler complete: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
        // iOS calls willPresent only in the foreground, for local alerts and remote pushes alike.
        complete([])
    }
}

@MainActor @Observable final class OrbitAlerts {
    static let shared = OrbitAlerts()
    private static let notificationPrefix = "orbit.smart."
    private static let storageKey = "orbitSmartUpdates"
    private typealias Live = Activity<OrbitActivity>

    private struct Settings: Codable {
        var owner: Data?
        var notificationSession: UUID?
        var notificationTitles: Bool?
        var live = false
        var liveStarted = false
        var history = SmartAlertHistory()

        mutating func setNotifications(_ enabled: Bool) {
            notificationSession = enabled ? UUID() : nil
            notificationTitles = nil
            history = SmartAlertHistory()
        }

        mutating func setLive(_ enabled: Bool) {
            live = enabled
            liveStarted = false
        }
    }

    private var settings: Settings = {
        guard let data = UserDefaults.standard.data(forKey: storageKey),
              let saved = try? JSONDecoder().decode(Settings.self, from: data) else { return Settings() }
        return saved
    }() {
        didSet { UserDefaults.standard.set(try? JSONEncoder().encode(settings), forKey: Self.storageKey) }
    }

    var notify: Bool { settings.notificationSession != nil }
    var showTitles: Bool { notify && settings.notificationTitles == true }
    var live: Bool { settings.live }
    var wantsUpdates: Bool { notify || live }
    var unavailable = false
    private(set) var note = ""
    var showing = false { didSet { refresh = .distantPast } }
    private(set) var supportsSmart: Bool?
    /// The Mac answered that its controls are off, so it sends no status until they are turned on.
    /// The footer says so for as long as it holds; no note is left behind for when they come back.
    private(set) var controlsOff = false
    private(set) var backgroundAvailable = false

    private enum Destination: Equatable {
        case home
        case session(String)

        var link: String? {
            if case .session(let key) = self { return key }
            return nil
        }
    }

    private var pushToken: String?
    private var retryRegistration = Date.distantPast
    private var destination: Destination?

    func registered(_ token: Data?) {
        guard notify else { return }
        pushToken = token?.map { String(format: "%02x", $0) }.joined()
        refresh = .distantPast
    }

    private func unregisterPush() {
        if UIApplication.shared.isRegisteredForRemoteNotifications {
            UIApplication.shared.unregisterForRemoteNotifications()
        }
        pushToken = nil
        retryRegistration = .distantPast
    }

    func openPush(_ push: AttentionPush) {
        if push.matches(settings.notificationSession) { destination = .session(push.key) }
    }

    private var refresh = Date.distantPast
    private var revision = UUID()
    private var notificationChoice = UUID()
    private var reading = false
    private var consuming = false
    private var removing = false
    private var pendingRemoval: Data?
    private var retryRemovalAt = Date.distantPast
    private var ending = Set<String>()

    private var notificationPrefix: String? {
        settings.notificationSession.map { Self.notificationPrefix + $0.uuidString + "." }
    }

    func openNotification(_ link: String?, requestID: String) {
        guard let prefix = notificationPrefix, requestID.hasPrefix(prefix) else { return }
        if let link, SmartAlertSummary.isLink(link) {
            destination = .session(link)
        } else if requestID.hasPrefix(prefix + SmartAlertDelivery.groupPrefix) {
            destination = .home
        }
    }

    func setLive(_ enabled: Bool, device: Device) {
        guard let address = device.credential?.address else { return }
        remember(address: address)
        guard enabled != live else { return }
        guard !enabled || ActivityAuthorizationInfo().areActivitiesEnabled else {
            note = "Allow Live Activities for Orbit in iPhone Settings."
            return
        }
        invalidate()
        settings.setLive(enabled)
        if enabled { pendingRemoval = nil }
        if !enabled {
            endActivities()
            if !wantsUpdates { stopUpdates(device) }
        }
    }

    func setNotifications(_ enabled: Bool, device: Device) async {
        guard let address = device.credential?.address else { return }
        remember(address: address)
        let choice = UUID()
        notificationChoice = choice
        if enabled {
            guard supportsSmart != false else { return }
            func current() -> Bool {
                !Task.isCancelled && notificationChoice == choice && device.credential?.address == address
            }
            do {
                let allowed = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
                guard current() else { return }
                guard allowed else {
                    note = "Allow notifications for Orbit in iPhone Settings."
                    return
                }
            } catch {
                if current() { note = "Couldn’t request notification permission. Try again." }
                return
            }
        }
        guard enabled != notify else { return }
        invalidate()
        settings.setNotifications(enabled)
        if enabled { pendingRemoval = nil }
        if !enabled {
            unregisterPush()
            clearNotifications()
            stopUpdates(device)
        }
    }

    func setTitles(_ enabled: Bool, device: Device) {
        guard notify, enabled != showTitles else { return }
        invalidate()
        settings.notificationTitles = enabled
        if enabled {
            pendingRemoval = nil
        } else {
            clearNotifications()
            pendingRemoval = settings.owner
            retryRemovalAt = .distantPast
            removeUpdates(device)
        }
    }

    func resetIfUnpaired() {
        if settings.owner != nil { reset() }
    }

    func reset() {
        invalidate()
        notificationChoice = UUID()
        unregisterPush()
        settings = Settings()
        supportsSmart = nil
        controlsOff = false
        showing = false
        clearNotifications()
        endActivities()
        // Device detaches the old connection and sends its final unsubscribe.
        StatusRefresh.clear()
        pendingRemoval = nil
        backgroundAvailable = false
    }

    private func remember(address: String) {
        let owner = alertDigest(address)
        if let previous = settings.owner, previous != owner { reset() }
        if settings.owner != owner { settings.owner = owner }
    }

    private func invalidate() {
        revision = UUID()
        refresh = .distantPast
        note = ""
    }

    private func clearNotifications() {
        destination = nil
        unavailable = false
        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    private func stopUpdates(_ device: Device) {
        if !live {
            StatusRefresh.clear()
            backgroundAvailable = false
        }
        pendingRemoval = settings.owner
        retryRemovalAt = .distantPast
        removeUpdates(device)
    }

    private func summaryRequest(viewed: String? = nil, link: String? = nil, publicKey: String? = nil) -> Request {
        Request(action: "summary", id: viewed, session: link, text: publicKey,
                includeCopilot: true, pushToken: notify ? pushToken : nil,
                pushSubscription: settings.notificationSession?.uuidString,
                notificationTitles: showTitles ? true : nil)
    }

    private func removeUpdates(_ device: Device) {
        // Each request has its own stream. Send the opt-out immediately, even if the now-invalid
        // summary is still waiting for its reply. Never reopen an interactive connection while locked.
        guard !showTitles, !removing, let owner = pendingRemoval,
              Date() >= retryRemovalAt, device.online,
              device.credential.map({ alertDigest($0.address) }) == owner else { return }
        removing = true
        let attempt = revision
        retryRemovalAt = Date().addingTimeInterval(8)
        let current: @MainActor @Sendable () -> Bool = {
            !self.showTitles && self.revision == attempt && self.pendingRemoval == owner &&
                device.credential.map({ alertDigest($0.address) }) == owner
        }
        Task {
            defer { removing = false }
            guard current() else { return }
            // When only titles changed, keep the existing registration for generic pushes.
            let request = notify ? summaryRequest() : Request(action: "unsubscribe", pushOnly: live)
            if let result = try? await device.mobileRead(request, current: current),
               result.status == "ok", current() {
                pendingRemoval = nil
            }
        }
    }

    private func endActivities() {
        for activity in Live.activities where ending.insert(activity.id).inserted {
            Task {
                await activity.end(nil, dismissalPolicy: .immediate)
                ending.remove(activity.id)
            }
        }
    }

    private func updateLive(_ summary: SmartAlertSummary, at now: Date, mayStart: Bool,
                            saving history: SmartAlertHistory) async {
        let enabled = live && ActivityAuthorizationInfo().areActivitiesEnabled
        let existing = enabled ? Live.activities.first(where: {
            !ending.contains($0.id) && ($0.activityState == .active || $0.activityState == .stale)
        }) : nil
        // ActivityKit can omit a dismissed activity on the next launch.
        let start = enabled && existing == nil && mayStart && !settings.liveStarted &&
            UIApplication.shared.applicationState == .active
        var updated = settings
        updated.history = history
        if existing != nil || start { updated.liveStarted = true }
        if updated.history != settings.history || updated.liveStarted != settings.liveStarted { settings = updated }
        guard enabled else {
            if live && mayStart { note = "Allow Live Activities for Orbit in iPhone Settings." }
            return
        }
        guard existing != nil || start else { return }
        let state = OrbitActivity.ContentState(working: summary.working, needsYou: summary.needsYou,
            completed: summary.completed, failed: summary.failed, refreshedAt: now,
            agentAttention: summary.agentAttention, remindersDue: summary.reminders?.count(where: { $0.isRecent(at: now) }))
        let content = ActivityContent(state: state, staleDate: now.addingTimeInterval(20 * 60))
        if let existing {
            await existing.update(content)
        } else {
            do {
                _ = try Live.request(attributes: OrbitActivity(), content: content, pushType: nil)
            } catch {
                note = "Couldn’t start the Live Activity. Turn it off and on to try again."
            }
        }
    }

    private func consume(_ summary: SmartAlertSummary, opening: String? = nil,
                         foreground: Bool, requestedAt: Date, current: @MainActor () -> Bool) async throws {
        guard current(), !consuming else { return }
        consuming = true
        defer { consuming = false }
        supportsSmart = summary.items != nil
        controlsOff = false
        let now = Date()
        let attempt = revision
        let prefix = notificationPrefix
        let titled = showTitles
        var history = settings.history
        let deliveries = notify ? history.observe(summary, at: now, opening: opening, requestedAt: requestedAt,
                                                   foreground: foreground, showTitles: titled) : []
        await updateLive(summary, at: now, mayStart: foreground, saving: history)
        guard current(), revision == attempt, let prefix, notificationPrefix == prefix, let items = summary.items else { return }
        let center = UNUserNotificationCenter.current()
        let needsYouPrefix = prefix + SmartAlertDelivery.needsYouPrefix
        let unresolved = Set(items.lazy.filter { $0.state == .needsYou }.map {
            needsYouPrefix + $0.receipt.base64EncodedString()
        })
        let shown = await center.deliveredNotifications()
        let queued = await center.pendingNotificationRequests()
        guard current(), revision == attempt, notificationPrefix == prefix else { return }
        var enqueued = Set(shown.map(\.request.identifier) + queued.map(\.identifier))
        let resolvedPush = shown.compactMap { notification -> String? in
            let request = notification.request
            guard let push = AttentionPush(request.content.userInfo) else { return nil }
            let localID = needsYouPrefix + push.receipt.base64EncodedString()
            guard push.matches(settings.notificationSession), unresolved.contains(localID) else { return request.identifier }
            // After a Mac restart its in-memory delivery record is gone, but iOS may still show the push.
            enqueued.insert(localID)
            return nil
        }
        if !resolvedPush.isEmpty { center.removeDeliveredNotifications(withIdentifiers: resolvedPush) }
        let resolved = enqueued.filter { $0.hasPrefix(needsYouPrefix) && !unresolved.contains($0) }
        if !resolved.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: Array(resolved))
            center.removeDeliveredNotifications(withIdentifiers: Array(resolved))
        }

        guard !deliveries.isEmpty || showing else { return }
        let authorization = await center.notificationSettings().authorizationStatus
        guard current(), revision == attempt, notificationPrefix == prefix else { return }
        guard [.authorized, .provisional, .ephemeral].contains(authorization) else {
            if pushToken != nil { unregisterPush() }
            note = "Allow notifications for Orbit in iPhone Settings."
            return
        }
        do {
            try await SmartAlertEnqueue.deliver(deliveries, prefix: prefix, enqueued: enqueued, current: {
                current() && revision == attempt
            }, ownsPrefix: {
                notificationPrefix == prefix && (!titled || showTitles)
            }, add: { id, alert in
                let content = UNMutableNotificationContent()
                content.title = alert.sessionTitle ?? "Orbit"
                content.body = alert.body
                content.sound = .default
                if let link = alert.link { content.userInfo = ["orbit": link] }
                try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
            }, remove: { id in
                center.removePendingNotificationRequests(withIdentifiers: [id])
                center.removeDeliveredNotifications(withIdentifiers: [id])
            }, acknowledge: { receipts in
                var history = settings.history
                if history.acknowledge(receipts) { settings.history = history }
            })
        } catch {
            if current() { note = "Couldn’t deliver a Smart Notification." }
            throw error
        }
    }

    func backgroundUpdate(_ json: String, requestedAt: Date) async throws {
        try Task.checkCancellation()
        let attempt = revision
        func current() -> Bool {
            wantsUpdates && revision == attempt && !Task.isCancelled &&
                UIApplication.shared.applicationState != .active
        }
        guard current() else { return }
        try await consume(SmartAlertSummary.decode(json), foreground: false, requestedAt: requestedAt, current: current)
        try Task.checkCancellation()
    }

    // Only the authenticated foreground connection can resolve a tap.
    func update(_ device: Device) async {
        guard device.canRefreshAlerts, device.mode == .home, let address = device.credential?.address,
              !Task.isCancelled else { return }
        remember(address: address)
        removeUpdates(device)
        guard !reading, !removing else { return }
        if !live { endActivities() }
        guard showing || wantsUpdates || destination != nil,
              Date() >= refresh || destination != nil else { return }
        let requestedAt = Date()
        refresh = requestedAt.addingTimeInterval(8)
        reading = true
        defer {
            reading = false
            removeUpdates(device)
        }
        let attempt = revision
        let target = destination
        let link = target?.link
        let viewed = device.threadID
        let phone = device.session.phone
        let current: @MainActor @Sendable () -> Bool = {
            self.revision == attempt && !Task.isCancelled && device.canRefreshAlerts &&
                device.credential?.address == address && device.session.phone === phone && device.threadID == viewed &&
                UIApplication.shared.applicationState == .active
        }
        guard current() else { return }
        let publicKey = StatusRefresh.prepare(owner: address)
        do {
            let request = summaryRequest(viewed: viewed, link: link, publicKey: publicKey)
            let result = try await device.mobileRead(request, current: current)
            guard current() else { return }
            // mobileRead has checked the authenticated connection, including after the reply.
            if target == .home, destination == .home, device.pendingStart == nil {
                destination = nil
                device.backToHome()
                device.showDestination(.home)
            }
            guard result.status == "ok", let json = result.explore else {
                backgroundAvailable = false
                supportsSmart = false
                controlsOff = result.status == "locked"
                if link != nil, destination == target {
                    destination = nil
                    unavailable = true
                }
                note = controlsOff ? "" : "Update Orbit on your Mac to use these updates."
                // The Lock Screen must not keep counts the Mac has stopped sending. Ending one that is showing
                // lets it start again when controls come back; one the person dismissed stays dismissed.
                if controlsOff, !Live.activities.isEmpty {
                    endActivities()
                    settings.liveStarted = false
                }
                return
            }
            let summary = try SmartAlertSummary.decode(json)
            if notify, summary.available == true, pushToken == nil, Date() >= retryRegistration {
                let authorization = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
                guard current() else { return }
                if [.authorized, .provisional, .ephemeral].contains(authorization) {
                    retryRegistration = Date().addingTimeInterval(60)
                    UIApplication.shared.registerForRemoteNotifications()
                }
            }
            backgroundAvailable = wantsUpdates && result.address.map {
                StatusRefresh.save(address: $0, owner: address)
            } == true
            // A Home tap changes the viewed thread and invalidates this sample for alerts.
            guard current() else {
                refresh = .distantPast
                return
            }
            // Keep resolving a tap even if a separate local delivery failed.
            try? await consume(summary, opening: link, foreground: true, requestedAt: requestedAt, current: current)
            guard current(), link != nil, destination == target, device.pendingStart == nil else { return }
            destination = nil
            guard let id = result.session else {
                unavailable = true
                return
            }
            if viewed != id {
                if viewed != nil { device.backToHome() }
                await device.openThread(id, fromSearch: true) {
                    self.revision == attempt && device.credential?.address == address
                }
            }
        } catch {
            if current() { note = "Couldn’t refresh updates from your Mac." }
        }
    }
}

struct AlertSettings: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.orbitTheme) private var theme
    let device: Device
    @Bindable var alerts: OrbitAlerts

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle(isOn: Binding(get: { alerts.live }, set: { alerts.setLive($0, device: device) })) {
                        Label("Live Activity", systemImage: "waveform").foregroundStyle(theme.primary)
                    }
                    .listRowBackground(theme.surface)
                } footer: {
                    Text("Show session counts and when they last refreshed on your Lock Screen and Dynamic Island.")
                        .foregroundStyle(theme.secondary)
                }
                Section {
                    Toggle(isOn: Binding(get: { alerts.notify }, set: { enabled in
                        Task { await alerts.setNotifications(enabled, device: device) }
                    })) {
                        Label("Smart Notifications", systemImage: "bell").foregroundStyle(theme.primary)
                    }
                    .disabled(alerts.supportsSmart == false && !alerts.notify)
                    .listRowBackground(theme.surface)
                } footer: {
                    Text(alerts.supportsSmart == false
                         ? SmartAlertSummary.unavailableNote(controlsOff: alerts.controlsOff)
                         : "While you’re away, get alerts when a session finishes, stops unexpectedly or needs your input.")
                        .foregroundStyle(theme.secondary)
                }
                if alerts.notify {
                    Section {
                        Toggle("Show Session Titles", isOn: Binding(
                            get: { alerts.showTitles }, set: { alerts.setTitles($0, device: device) }
                        )).listRowBackground(theme.surface)
                    } footer: {
                        Text("Titles can appear on your Lock Screen. Your Mac includes them in background updates and sends them to Apple for push alerts.")
                            .foregroundStyle(theme.secondary)
                    }
                }
                if alerts.wantsUpdates && alerts.supportsSmart == true {
                    Text(alerts.backgroundAvailable
                         ? "Your iPhone manages when updates refresh in the background."
                         : "Updates refresh while Orbit is open. For background checks, keep your Mac connected and allow Background App Refresh in iPhone Settings.")
                        .foregroundStyle(theme.secondary).listRowBackground(theme.surface)
                }
                if !alerts.note.isEmpty {
                    Text(alerts.note).foregroundStyle(theme.warning).listRowBackground(theme.surface)
                }
            }
            .scrollContentBackground(.hidden)
            .background(theme.canvas)
            .navigationTitle("Updates").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
        .tint(theme.accent)
        .preferredColorScheme(theme.scheme)
    }
}
#endif
