import AppKit
import CryptoKit
import SwiftUI

@main struct ReceiptTests {
    @MainActor private static func checkConversationImages() async throws {
        let cache = ConversationImages()
        var reads = 0
        let data = Data([10, 20, 30])
        func read() -> Data { reads += 1; return data }
        let upload = MessagePhoto(id: "upload", digest: Data(SHA256.hash(data: data)).base64EncodedString())
        cache.remember([MobileAttachment(mediaType: "image/png", name: "Photo", data: data)])
        for full in [false, true] {
            let result = try await cache.bytes(upload, full: full) { read() }
            precondition(result == data && reads == 0)
        }
        let generated = MessagePhoto(id: "generated", digest: nil)
        for full in [false, false, true, true] {
            _ = try await cache.bytes(generated, full: full) { read() }
        }
        precondition(reads == 2)
        cache.clear()
        _ = try await cache.bytes(generated, full: false) { read() }
        _ = try await cache.bytes(upload, full: false) { read() }
        precondition(reads == 4)
        do {
            _ = try await cache.bytes(generated, full: true) { cache.clear(); return read() }
            preconditionFailure("A cleared connection must drop a late image")
        } catch PilotError.missingResponse {}
        _ = try await cache.bytes(generated, full: true) { read() }
        precondition(reads == 6)
        let history = MessagePhoto(id: "history", digest: nil, history: true)
        _ = try await cache.bytes(history, full: true) { read() }
        do {
            _ = try await cache.bytes(history, full: true, validate: { throw PilotError.denied }) { read() }
            preconditionFailure("A cached History image must still require controls")
        } catch PilotError.denied {}
        precondition(reads == 7)
    }

    @MainActor static func main() async throws {
        for action in ["start", "startInterview", "reply", "queue", "steer", "answer", "allow", "allowOnce", "savePlan", "workAgentRun"] {
            precondition(Request(action: action).needsAIConsent)
        }
        for action in ["read", "receipt", "saveDraft", "stop", "deny", "denyRequest", "dismissPlan", "work", "workReceipt", "workTaskAdd"] {
            precondition(!Request(action: action).needsAIConsent)
        }

        checkAgentActivity()
        checkPromptLayout()
        try checkThemes()
        checkHomeSwipe()
        checkHomeCardClock()
        try checkHomeCardPalettes()
        try checkTickets()
        let session = Session()
        let page = ResultPage(status: "ok", session: "session", title: "Test", folder: "/tmp",
                              messages: [], roles: [], attachments: true)
        var approval = page
        approval.command = "npm test"
        approval.generation = "generation"
        let file = MobileAttachment(mediaType: "text/plain", name: "fixture.txt", data: Data("contents".utf8))
        try checkPhotoAttachment()
        try await checkConversationImages()
        try checkMediaReplacement(file)
        try await checkClipPosters()
        try await checkShutterCountdown()
        checkDraftValidation(file)
        let draft = MobileDraft(text: "Check this", items: [.init(file: file)])
        session.thread.composer = draft
        let reply = PendingWrite(request: Request(action: "reply", id: "reply", session: page.session,
                                                  text: draft.text, images: draft.images),
                                 target: WriteTarget(page))
        try session.apply(page, mode: .home)
        session.pending = reply

        session.applyReceipt("missing", mode: .home)
        try session.apply(approval, mode: .home)
        precondition(session.pending == nil, "A missing reply must release the approval controls")
        precondition(session.composer === draft && session.composer.canSend)
        precondition(session.draft == "Check this" && session.composer.images?.first?.data == file.data)

        let decision = PendingWrite(request: Request(action: "allow", id: "decision", session: approval.session,
                                                     generation: approval.generation), target: WriteTarget(approval))
        session.pending = decision
        session.applyReceipt("missing", mode: .home)
        try session.apply(approval, mode: .home)
        precondition(session.pending?.request.id == decision.request.id && decision.matches(approval, mode: .home),
                     "A missing decision must still be retryable")

        session.pending = reply
        session.applyReceipt("unknown", mode: .home)
        session.applyReceipt("missing", mode: .home)
        precondition(session.pending?.request.id == reply.request.id && session.thread.replyOutcomeUnknown,
                     "An earlier unknown receipt must stay unconfirmed")
        precondition(session.composer === draft)
        try checkStartDraft(file)
        try await checkDisplayedResult()
        try checkHomeStacks()
        try await checkHomeLoading()
        try await checkPlan()
        try await checkRefreshDestinations()
        try await checkGlobalSearch()
        try await checkStartDuringSearch()
        try await checkTabStarts()
        checkReminderDeadlines()
        try await checkSearchRecovery()
        try await checkSearchCompatibility()
        try await checkCameraReads()
        try await checkSettingsPagination()
        try await checkSettingsPendingWrites()
        try await checkThreadCompletion()
        try await navigateDuringRecovery()
        try checkTranscriptReuse()
        try await checkReadRecovery()
        try await checkSessionDetailsRecovery()
        try await checkPins()
        try await checkSubmissionPriority()
        try await checkStartPriorityOverPagination()
        try await checkFastQueue()
        try await checkPendingDelivery()
        try await checkStopWriteBoundaries()
        try await checkPlanDecisions()
        try await checkSharedDraftCadence()
        try await checkDraftAccessChange()
        try await checkSharedDraftConflicts(file)
        try await checkSharedDraftSubmission()
        try await checkSharedDraftParking()
        try await checkSharedDraftReadRaces()
        print("Mobile receipts, submission, draft validation, theme and Home checks passed")
    }

    @MainActor private final class FakePhone: MobileConnection {
        var requests: [Request] = []
        var handler: ((Request) async throws -> ResultPage)?
        var beforeWrite: ((Request) async throws -> Void)?
        var closed = false

        func send(_ request: Request, permitted: (@MainActor @Sendable () -> Bool)?) async throws -> ResultPage {
            guard permitted?() != false else { throw PilotError.inactive }
            try await beforeWrite?(request)
            guard permitted?() != false else { throw PilotError.inactive }
            requests.append(request)
            guard let handler else { throw PilotError.missingResponse }
            return try await handler(request)
        }

        func close() async { closed = true }
        func isDirect() async throws -> Bool { true }
        var homeReads: [Request] { requests.filter { $0.action == "read" && $0.session == nil } }
    }

    @MainActor private final class Clock {
        var durations: [Duration] = []
        var current: AsyncStream<Void>.Continuation?

        func sleep(_ duration: Duration) async throws {
            durations.append(duration)
            let (stream, continuation) = AsyncStream<Void>.makeStream()
            current = continuation
            for await _ in stream { break }
            try Task.checkCancellation()
        }

        func tick() { current?.finish() }
    }

    @MainActor private final class DraftClock {
        var now = ContinuousClock.now
        let sleeps = Clock()

        func advance(_ duration: Duration) {
            now = now.advanced(by: duration)
            sleeps.tick()
        }
    }

    @MainActor private static func waitFor(_ condition: () -> Bool) async {
        for _ in 0..<10_000 {
            if condition() { return }
            await Task.yield()
        }
        preconditionFailure("Expected fixture event did not arrive")
    }

    @MainActor private static func credential() throws -> Credential {
        Credential(identity: try Identity.generate(), address: "synthetic-address", mode: .home)
    }

    private static func homeResult(_ label: String, prefix: String? = nil) -> ResultPage {
        ResultPage(status: "ok", cards: [.init(session: label, title: label, folder: "Example",
                   section: "Working", detail: "", pinned: false, group: nil, parent: nil, parentTitle: nil,
                   sideSession: nil, differentFolder: nil)], projects: [], models: [],
                   permissions: "Auto", revision: label, prefixDigest: prefix)
    }

    private static func threadResult(_ id: String) -> ResultPage {
        ResultPage(status: "ok", session: id, title: "Example", folder: "Scratch", messages: [], roles: [])
    }

    @MainActor private final class HeldRead {
        private var response: CheckedContinuation<ResultPage, Never>?
        var waiting: Bool { response != nil }

        func read() async -> ResultPage { await withCheckedContinuation { response = $0 } }
        func release(_ page: ResultPage) {
            response?.resume(returning: page)
            response = nil
        }
    }

    @MainActor private static func composerDevice(_ phone: FakePhone, page: ResultPage? = nil,
                                                  draftClock: DraftClock? = nil) throws -> Device {
        let device = Device(connectPhone: { _ in phone }, replyDraftNow: { draftClock?.now ?? .now },
                            replyDraftSleep: { duration in
            if let draftClock { try await draftClock.sleeps.sleep(duration) }
            else { try await Task.sleep(for: duration) }
        })
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        try device.applyHome(HomePage(startPage()))
        if let page {
            device.selectThread(page.session)
            try device.session.apply(page, mode: .home)
        }
        return device
    }

    private static func startPage() -> ResultPage {
        ResultPage(status: "ok", attachments: true, cards: [],
                   projects: [.init(id: "scratch", label: "Scratch")],
                   models: [.init(id: "example", label: "Example", efforts: ["high"], effort: "normal")],
                   permissions: "Auto", revision: "choices")
    }

    private static func workingPage(_ generation: String = "current-turn", fast: Bool? = true) -> ResultPage {
        var page = threadResult("session")
        page.attachments = true
        page.queueAttachments = true
        page.controls = TurnControls(generation: generation, queue: true, steer: true, stop: true, queued: false)
        page.fastQueue = fast
        return page
    }

    @MainActor private static func checkSharedDraftCadence() async throws {
        let phone = FakePhone()
        let clock = DraftClock()
        var page = threadResult("done")
        page.completion = SessionCompletion(generation: "done", done: true, family: nil)
        let device = try composerDevice(phone, page: page, draftClock: clock)
        let long = String(repeating: "📎", count: 50_000)
        device.session.draft = long
        precondition(!device.session.composer.canSend, "Older Macs retain the legacy limit")
        page.longText = true
        try device.session.apply(page, mode: .home)
        precondition(device.session.composer.canSend, "Long replies also work without draft sync")
        device.session.draft = ""
        var saved = ReplyDraft(revision: "empty", text: "")
        phone.handler = { request in
            if request.action == "read" {
                precondition(request.session == "done" && request.includeDone == true)
                var result = page
                if request.draftRevision != saved.revision { result.replyDraft = saved }
                return result
            }
            precondition(request.action == "saveDraft" && request.session == "done" && request.longText == true)
            precondition(request.id == nil && request.draftRevision == saved.revision && request.images == nil)
            saved = ReplyDraft(revision: "r\(phone.requests.count)", text: request.text ?? "")
            return ResultPage(status: "ok", replyDraft: saved)
        }
        await device.update()
        precondition(phone.requests.first?.longText == true && phone.requests.first?.draftRevision == "" && device.session.composer.supportsSharedReply)
        for _ in 0..<4 { await device.update() }
        precondition(phone.requests.count == 5 && phone.requests.dropFirst().allSatisfy { $0.draftRevision == "empty" })
        precondition(clock.sleeps.durations.isEmpty, "Unchanged reads start no saves or timers")

        device.session.draft = long + "x"
        precondition(device.session.composer.textWarning != nil)
        device.session.draft = long
        precondition(device.session.composer.textWarning == nil)
        let wire = Request(action: "saveDraft", session: "done", text: long, draftRevision: "empty")
        let bytes = try JSONEncoder().encode(wire).count
        precondition(bytes > 8192 && wire.fitsWire(bytes))
        let escaped = String(repeating: "\u{0001}", count: 100_000)
        for action in ["start", "startInterview", "reply", "queue", "steer", "workTaskAdd", "workMeetingTaskAdd"] {
            let request = Request(action: action, text: escaped)
            let size = try JSONEncoder().encode(request).count
            precondition(size > 600_000 && request.fitsWire(size))
            precondition(!request.fitsWire(700_000))
        }
        precondition(!Request(action: "answer").fitsWire(bytes))
        precondition(Request(action: "workTaskDraft").responseLimit > 600_000)
        precondition(Request(action: "read", session: "done", draftRevision: "").responseLimit > 600_000)
        precondition(Request(action: "read").responseLimit == 64 * 1024)

        await waitFor { clock.sleeps.durations.count == 1 }
        precondition(clock.sleeps.durations.last == .seconds(1))
        for edit in 1...6 {
            // Keep the most recent edit ahead of the debounce but inside the same burst.
            clock.advance(.milliseconds(800))
            device.session.draft = "\(edit)"
            await waitFor { clock.sleeps.durations.count == edit + 1 }
            precondition(phone.requests.count == 5)
        }
        precondition(clock.sleeps.durations.last == .milliseconds(200))
        clock.advance(.milliseconds(200))
        await waitFor { saved.text == "6" && device.session.thread.sharedReply.saving == nil }
        precondition(phone.requests.filter { $0.action == "saveDraft" }.count == 1)
        device.session.draft = "after quiet"
        await waitFor { clock.sleeps.durations.count == 8 }
        precondition(clock.sleeps.durations.last == .seconds(1))
        clock.advance(.seconds(1))
        await waitFor { saved.text == "after quiet" && device.session.thread.sharedReply.saving == nil }
        precondition(phone.requests.filter { $0.action == "saveDraft" }.count == 2)
        device.session.draft = "temporary"
        device.session.draft = "after quiet"
        clock.advance(.seconds(10))
        device.session.draft = "fresh burst"
        await waitFor { clock.sleeps.durations.count == 9 }
        precondition(clock.sleeps.durations.last == .seconds(1) && saved.text == "after quiet")
        device.session.draft = "after quiet"
    }

    @MainActor private static func checkDraftAccessChange() async throws {
        let phone = FakePhone()
        var page = threadResult("session")
        let device = try composerDevice(phone, page: page)
        page.replyDraft = ReplyDraft(revision: "initial", text: "Keep this reply")
        phone.handler = { request in
            if request.action == "read" { return page }
            precondition(request.action == "reply" && request.text == "Keep this reply" && request.draftRevision == nil)
            return ResultPage(status: "accepted")
        }
        await device.update()
        precondition(device.session.composer.supportsSharedReply)
        page.replyDraft = nil
        page.replyDraftsDisabled = true
        await device.update()
        precondition(!device.session.composer.supportsSharedReply && device.session.draft == "Keep this reply")
        await device.submit("reply", shown: WriteTarget(page))
        precondition(device.session.draft.isEmpty && device.session.pending == nil)
        precondition(phone.requests.filter { $0.action == "reply" }.count == 1)
    }

    @MainActor private static func checkSharedDraftConflicts(_ file: MobileAttachment) async throws {
        let phone = FakePhone()
        var page = threadResult("session")
        page.attachments = true
        let clock = DraftClock()
        let device = try composerDevice(phone, page: page, draftClock: clock)
        device.session.thread.composer = MobileDraft(items: [.init(file: file)])
        let item = device.session.composer.items[0]
        var saved = ReplyDraft(revision: "one", text: "Mac text")
        phone.handler = { request in
            if request.action == "read" {
                var result = page
                if request.draftRevision != saved.revision { result.replyDraft = saved }
                return result
            }
            precondition(request.action == "saveDraft")
            guard request.draftRevision == saved.revision else {
                return ResultPage(status: "conflict", replyDraft: saved)
            }
            saved = ReplyDraft(revision: "three", text: request.text ?? "")
            return ResultPage(status: "ok", replyDraft: saved)
        }
        await device.update()
        let target = WriteTarget(page)
        precondition(device.session.draft == "" && device.session.thread.sharedReply.conflict?.text == "Mac text")
        await device.submit("reply", shown: target)
        precondition(phone.requests.map(\.action) == ["read"])
        device.resolveReplyDraft(.useSaved(revision: "one"), session: "session")
        precondition(device.session.draft == "Mac text" && device.session.composer.items.first === item)
        precondition(phone.requests.map(\.action) == ["read"])

        device.session.draft = "Phone text"
        saved = ReplyDraft(revision: "two", text: "New Mac text")
        await waitFor { clock.sleeps.durations.count == 1 }
        clock.advance(.seconds(1))
        await waitFor { device.session.thread.sharedReply.conflict?.revision == "two" }
        precondition(device.session.draft == "Phone text" && device.session.composer.items.first === item)
        device.resolveReplyDraft(.keepLocal(revision: "one"), session: "session")
        precondition(device.session.thread.sharedReply.conflict?.revision == "two")
        device.resolveReplyDraft(.keepLocal(revision: "two"), session: "session")
        await waitFor { device.session.thread.sharedReply.revision == "three" }
        precondition(saved.text == "Phone text" && device.session.composer.items.first === item)
        precondition(phone.requests.filter { $0.action == "saveDraft" }.map(\.draftRevision) == ["one", "two"])

        saved = ReplyDraft(revision: "clear", text: "")
        await device.update()
        precondition(device.session.draft == "Phone text" && device.session.thread.sharedReply.conflict?.text == "")
        device.resolveReplyDraft(.useSaved(revision: "clear"), session: "session")
        precondition(device.session.draft.isEmpty && device.session.composer.items.first === item)
    }

    @MainActor private static func checkSharedDraftSubmission() async throws {
        for action in ["reply", "queue", "steer"] {
            let phone = FakePhone()
            let page = action == "reply" ? threadResult("session") : workingPage()
            let clock = DraftClock()
            let device = try composerDevice(phone, page: page, draftClock: clock)
            let saving = HeldRead()
            let sending = HeldRead()
            var saved = ReplyDraft(revision: "initial", text: "")
            phone.handler = { request in
                switch request.action {
                case "read":
                    var result = page
                    if request.draftRevision != saved.revision { result.replyDraft = saved }
                    return result
                case "saveDraft":
                    if request.text == "original" { return await saving.read() }
                    precondition(request.draftRevision == "cleared")
                    saved = ReplyDraft(revision: "next", text: request.text ?? "")
                    return ResultPage(status: "ok", replyDraft: saved)
                case action:
                    precondition(request.draftRevision == "original" && request.text == "original" && request.id != nil)
                    return await sending.read()
                default: preconditionFailure("Unexpected request \(request.action)")
                }
            }
            await device.update()
            device.session.draft = "original"
            await waitFor { clock.sleeps.durations.count == 1 }
            clock.advance(.seconds(1))
            await waitFor { saving.waiting }
            let submission = Task { await device.submit(action, shown: WriteTarget(page)) }
            await waitFor { device.session.busy }
            precondition(phone.requests.filter { $0.action == action }.isEmpty)
            saved = ReplyDraft(revision: "original", text: "original")
            saving.release(ResultPage(status: "ok", replyDraft: saved))
            await waitFor { sending.waiting }
            device.session.draft = "next"
            saved = ReplyDraft(revision: "cleared", text: "")
            sending.release(ResultPage(status: action == "queue" ? "queued" : "accepted"))
            await submission.value
            precondition(device.session.draft == "next")
            precondition(phone.requests.last?.draftRevision == "", "Re-read the revision after the receipt")

            // Leaving immediately flushes the edit made during submission.
            device.backToHome()
            await waitFor { saved.revision == "next" }
            precondition(phone.requests.filter { $0.action == "saveDraft" }.map(\.text) == ["original", "next"])
            precondition(phone.requests.filter { $0.action == action }.count == 1)
        }
    }

    @MainActor private static func checkSharedDraftParking() async throws {
        let phone = FakePhone()
        let page = threadResult("session")
        let clock = DraftClock()
        let device = try composerDevice(phone, page: page, draftClock: clock)
        let held = HeldRead()
        var saved = ReplyDraft(revision: "initial", text: "")
        phone.handler = { request in
            if request.action == "read" {
                var result = page
                if request.draftRevision != saved.revision { result.replyDraft = saved }
                return result
            }
            precondition(request.action == "saveDraft")
            if request.text == "first" { return await held.read() }
            let next = saved.revision == "first" ? "second" : "third"
            precondition(request.text == next && request.draftRevision == saved.revision)
            saved = ReplyDraft(revision: next, text: next)
            return ResultPage(status: "ok", replyDraft: saved)
        }
        await device.update()
        device.session.draft = "first"
        device.sceneChanged(.inactive)
        await waitFor { held.waiting }
        device.sceneChanged(.active)
        device.session.draft = "second"
        device.backToHome()
        precondition(device.threadID == nil && device.retainedThreadCount == 1)
        saved = ReplyDraft(revision: "first", text: "first")
        held.release(ResultPage(status: "ok", replyDraft: saved))
        await waitFor { saved.revision == "second" }
        device.selectThread("session")
        await waitFor { device.session.thread.sharedReply.saving == nil }
        await device.update()
        precondition(device.session.draft == "second" && phone.requests.last?.draftRevision == "second")
        precondition(phone.requests.map(\.action) == ["read", "saveDraft", "saveDraft", "read"])

        // If the scene goes straight to the background, keep the local edit for reconnect.
        device.session.draft = "third"
        device.sceneChanged(.background)
        precondition(!device.online && saved.text == "second")
        device.sceneChanged(.active)
        await device.reconnect()
        precondition(device.online && device.session.draft == "third" && phone.requests.last?.draftRevision == "")
        await waitFor { clock.sleeps.durations.count == 1 }
        clock.advance(.seconds(1))
        await waitFor { saved.text == "third" }
        precondition(phone.requests.filter { $0.action == "saveDraft" }.count == 3)
    }

    @MainActor private static func checkSharedDraftReadRaces() async throws {
        let phone = FakePhone()
        let page = threadResult("session")
        let clock = DraftClock()
        let device = try composerDevice(phone, page: page, draftClock: clock)
        let held = HeldRead()
        var holdRead = false
        var loseSave = false
        var saved = ReplyDraft(revision: "initial", text: "")
        phone.handler = { request in
            switch request.action {
            case "read":
                if holdRead { return await held.read() }
                var result = page
                if request.draftRevision != saved.revision { result.replyDraft = saved }
                return result
            case "saveDraft":
                precondition(request.draftRevision == saved.revision)
                saved = ReplyDraft(revision: "saved-\(phone.requests.count)", text: request.text ?? "")
                if loseSave { throw PilotError.emptyResponse }
                return ResultPage(status: "ok", replyDraft: saved)
            case "reply":
                precondition(request.draftRevision == saved.revision)
                saved = ReplyDraft(revision: "mac-edit", text: "New Mac text")
                return ResultPage(status: "stale")
            default: preconditionFailure("Unexpected request \(request.action)")
            }
        }
        await device.update()
        holdRead = true
        let reading = Task { await device.update() }
        await waitFor { held.waiting }
        device.session.draft = "Phone version"
        await waitFor { clock.sleeps.durations.count == 1 }
        clock.advance(.seconds(1))
        await waitFor { device.session.thread.sharedReply.revision == saved.revision && saved.text == "Phone version" }
        let currentRevision = saved.revision
        var oldPage = page
        oldPage.replyDraft = ReplyDraft(revision: "old-response", text: "Older Mac text")
        held.release(oldPage)
        await reading.value
        holdRead = false
        precondition(device.session.thread.sharedReply.revision == currentRevision && device.session.draft == "Phone version")

        let shared = device.session.thread.sharedReply
        device.session.draft = "New local edit"
        shared.reportFailure(attemptedText: "New local edit")
        shared.receive(saved, in: device.session.composer)
        precondition(shared.failed && device.session.draft == "New local edit")
        shared.retry()

        loseSave = true
        device.session.draft = "Response lost"
        await waitFor { clock.sleeps.durations.count == 2 }
        clock.advance(.seconds(1))
        await waitFor { device.session.thread.sharedReply.failed }
        await device.update()
        precondition(!device.session.thread.sharedReply.failed && device.session.thread.sharedReply.revision == saved.revision)
        precondition(phone.requests.filter { $0.action == "saveDraft" }.count == 2, "A lost save response needs no repeat write")

        await device.submit("reply", shown: WriteTarget(page))
        precondition(device.session.thread.sharedReply.conflict?.revision == "mac-edit")
        precondition(device.session.draft == "Response lost" && device.session.pending == nil)
        precondition(phone.requests.filter { $0.action == "reply" }.count == 1)
    }

    @MainActor private static func checkShutterCountdown() async throws {
        var ticks = [Int]()
        var waits = 0
        for delay in [0, 3, 5, 10] {
            ticks = []
            waits = 0
            try await shutterCountdown(seconds: delay, tick: { ticks.append($0) }, wait: { waits += 1 })
            precondition(waits == delay && ticks == Array(stride(from: delay, to: 0, by: -1)))
        }
        ticks = []
        do {
            try await shutterCountdown(seconds: 5, tick: { ticks.append($0) }, wait: { throw CancellationError() })
            preconditionFailure("Leaving the camera must interrupt the shutter")
        } catch is CancellationError {}
        precondition(ticks == [5])
    }

    @MainActor private static func checkMediaReplacement(_ existing: MobileAttachment) throws {
        let first = MobileDraft.Item(file: existing)
        let draft = MobileDraft(text: "Check the recording", items: [first])
        let budget = draft.remainingBytes
        try draft.attach(clip(budget))
        let original = draft.items[1]
        let before = draft.version
        do {
            try draft.attach(clip(budget + 1), replacing: original)
            preconditionFailure("An oversized edit replaced the clip")
        } catch AttachmentReadError.oversized {}
        precondition(before.matches(draft) && draft.remainingBytes == 0)
        try draft.attach(clip(24), replacing: original)
        precondition(!before.matches(draft) && draft.items.count == 2 && draft.items[0] === first)
        precondition(draft.remainingBytes == budget - 24 && draft.canSend)
        draft.clearSharedSubmission(before)
        precondition(draft.items.count == 2, "An old receipt must preserve a replacement")
        draft.remove(draft.items[1].id)
        do {
            try draft.attach(clip(12), replacing: original)
            preconditionFailure("A stale editor resurrected a removed clip")
        } catch is CancellationError {}
        precondition(draft.items.count == 1 && draft.items[0] === first)
    }

    private static func clip(_ bytes: Int) -> MobileAttachment {
        MobileAttachment(mediaType: "video/mp4", name: "Video.mp4", data: Data(count: bytes))
    }

    @MainActor private static func checkClipPosters() async throws {
        let frame = ImageRenderer(content: Color.black.frame(width: 4, height: 4)).cgImage!
        var reads: [Int] = []
        func read(_ file: MobileAttachment) -> (CGImage, Double) {
            reads.append(file.data.count)
            return (frame, Double(file.data.count))
        }
        let draft = MobileDraft()
        try draft.attach(clip(12))
        let original = draft.items[0]
        await original.loadPoster { _ in throw AttachmentReadError.unreadable }
        let cancelled = Task { await original.loadPoster { file in try Task.checkCancellation(); return read(file) } }
        cancelled.cancel()
        await cancelled.value
        precondition(original.poster == nil && reads.isEmpty, "A failed or cancelled frame must be tried again")
        // A cancelled view can finish after its replacement. Its failure must not erase the finished frame.
        await original.loadPoster { _ in
            await original.loadPoster { read($0) }
            throw CancellationError()
        }
        for _ in 0..<2 { await original.loadPoster { read($0) } }
        precondition(reads == [12] && original.poster?.1 == 12, "Returning to Orbit must reuse the clip's frame")
        try draft.attach(clip(24), replacing: original)
        await draft.items[0].loadPoster { read($0) }
        precondition(reads == [12, 24] && draft.items[0].poster?.1 == 24, "A replaced clip needs its own frame")
        let photo = MobileDraft.Item(file: MobileAttachment(mediaType: "image/png", name: "Photo", data: Data(count: 8)))
        await photo.loadPoster { read($0) }
        precondition(reads == [12, 24] && photo.poster == nil)
    }

    private static func checkPhotoAttachment() throws {
        let context = CGContext(data: nil, width: 24, height: 36, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        let pixels = context.makeImage()!
        let file = try MobileAttachment.jpeg(pixels, limit: MobileAttachment.totalLimit)
        precondition(file.mediaType == "image/jpeg" && file.isInlineImage)
        let preview = NSBitmapImageRep(data: file.data)
        precondition(preview?.pixelsWide == 24 && preview?.pixelsHigh == 36)
        _ = try MobileAttachment.jpeg(pixels, limit: file.data.count)
        do {
            _ = try MobileAttachment.jpeg(pixels, limit: file.data.count - 1)
            preconditionFailure("A photo must fit in the remaining draft budget")
        } catch AttachmentReadError.oversized {}
    }

    @MainActor private static func checkDraftValidation(_ file: MobileAttachment) {
        for isTask in [true, false] {
            let draft = MobileDraft(text: String(repeating: "📎", count: 49_990), isTask: isTask)
            precondition(!draft.canSend)
            draft.supportsLongText = true
            for length in 99_981...100_000 {
                draft.text.append("x")
                precondition(draft.text.utf16.count == length && draft.textWarning == nil && draft.canSend)
            }
            draft.text.append("x")
            precondition(draft.textWarning != nil && !draft.canSend)
            draft.text.removeLast()
            precondition(draft.canSend)
            draft.isDictating = true
            precondition(!draft.canSend)
            draft.isDictating = false
            precondition(draft.canSend)
            draft.text = "Text\u{0000}"
            precondition(!draft.canSend)
        }
        let image = MobileAttachment(mediaType: "image/png", name: "fixture.png", data: file.data)
        let draft = MobileDraft(items: [.init(file: image)])
        precondition(draft.canSend)
        let submitted = draft.version
        draft.remove(draft.items[0].id)
        precondition(!draft.canSend && !submitted.matches(draft))
    }

    @MainActor private static func checkDisplayedResult() async throws {
        let phone = FakePhone()
        var page = threadResult("session")
        page.resultSeenToken = "offered"
        let device = try composerDevice(phone, page: page)
        phone.handler = { _ in ResultPage(status: "ok") }
        await device.acknowledgeDisplayedResult(session: "session", token: "offered")
        device.resultDisplayUncovered = true
        await device.acknowledgeDisplayedResult(session: "session", token: "stale")
        await device.acknowledgeDisplayedResult(session: "other", token: "offered")
        precondition(phone.requests.isEmpty)
        phone.beforeWrite = { _ in device.resultDisplayUncovered = false }
        await device.acknowledgeDisplayedResult(session: "session", token: "offered")
        precondition(phone.requests.isEmpty)
        phone.beforeWrite = nil
        device.resultDisplayUncovered = true
        device.showingSettings = true
        await device.acknowledgeDisplayedResult(session: "session", token: "offered")
        precondition(phone.requests.isEmpty)
        device.showingSettings = false
        for _ in 0..<3 { await device.acknowledgeDisplayedResult(session: "session", token: "offered") }
        precondition(phone.requests.map(\.action) == ["resultSeen"])
        precondition(phone.requests.first?.generation == "offered")
    }

    @MainActor private static func checkSubmissionPriority() async throws {
        for action in ["start", "reply", "queue"] {
            let page = action == "queue" ? workingPage() : threadResult("session")
            let phone = FakePhone()
            let held = HeldRead()
            let device = try composerDevice(phone, page: action == "start" ? nil : page)
            let draft = action == "start" ? device.startDraft!.message : device.session.composer
            draft.text = "First message"
            phone.handler = { request in
                if phone.requests.count == 1 { return await held.read() }
                if request.action == action {
                    // The user can have a newer draft by the time a receipt arrives.
                    draft.text = "Newer draft"
                    return ResultPage(status: action == "queue" ? "queued" : "accepted", session: page.session)
                }
                precondition(request.action == "read")
                var current = page
                current.receiptID = request.receiptID
                current.receiptStatus = request.receiptID == nil ? nil : "sending"
                return current
            }
            @MainActor func tap() async {
                if action == "start" {
                    await device.startSession(device.startDraft!, revision: "choices", retryID: nil)
                } else {
                    await device.submit(action, shown: WriteTarget(page))
                }
            }
            let poll = Task { await device.update() }
            await waitFor { held.waiting }
            let send = Task { await tap() }
            await waitFor { device.session.busy }
            await tap()
            precondition(phone.requests.map(\.action) == ["read"], "One tap waits for the current exchange")
            held.release(action == "start" ? startPage() : page)
            await poll.value
            await send.value
            precondition(phone.requests.map(\.action) == ["read", action, "read"])
            precondition(phone.requests[1].text == "First message")
            precondition(draft.text == "Newer draft")
            precondition(action == "start" ? device.startDraft?.message === draft : device.session.composer === draft)
        }

        for change in ["turn", "approval", "draft", "navigation", "foreground", "connection", "grant"] {
            let phone = FakePhone()
            let held = HeldRead()
            let page = workingPage()
            let device = try composerDevice(phone, page: page)
            let draft = device.session.composer
            draft.text = "Keep my message"
            phone.handler = { _ in await held.read() }
            let poll = Task { await device.update() }
            await waitFor { held.waiting }
            let send = Task { await device.submit("queue", shown: WriteTarget(page)) }
            await waitFor { device.session.busy }
            var latest = page
            switch change {
            case "turn": latest = workingPage("new-turn")
            case "approval":
                latest.command = "Run checks"
                latest.generation = "new-approval"
            case "draft": draft.text = "Second draft"
            case "navigation": device.selectThread("other")
            case "foreground":
                device.sceneChanged(.inactive)
                device.sceneChanged(.active)
            case "connection": device.session.phone = FakePhone()
            case "grant": device.credential = nil
            default: break
            }
            held.release(latest)
            await poll.value
            await send.value
            precondition(phone.requests.map(\.action) == ["read"] && device.session.pending == nil, change)
            if change == "navigation" { device.selectThread("session") }
            precondition(device.session.composer === draft && draft.hasContent, change)
            if change != "grant" { precondition(device.session.notice.contains("canceled"), change) }
        }

        let phone = FakePhone()
        let held = HeldRead()
        let device = try composerDevice(phone)
        let draft = device.startDraft!
        draft.message.text = "Start this"
        phone.handler = { _ in await held.read() }
        let poll = Task { await device.update() }
        await waitFor { held.waiting }
        let send = Task { await device.startSession(draft, revision: "choices", retryID: nil) }
        await waitFor { device.session.busy }
        var changed = startPage()
        changed.revision = "new-choices"
        held.release(changed)
        await poll.value
        await send.value
        precondition(phone.requests.map(\.action) == ["read"])
        precondition(device.pendingStart == nil && draft.message.text == "Start this" && !device.startNotice.isEmpty)
    }

    @MainActor private static func checkStartPriorityOverPagination() async throws {
        for holdPageZero in [false, true] {
            let phone = FakePhone()
            let held = HeldRead()
            let device = try composerDevice(phone)
            var initial = startPage()
            initial.cards = homeResult("original").cards
            initial.boardDigest = "original"
            initial.more = true
            try device.applyHome(HomePage(initial))

            var changed = initial
            changed.cards = homeResult("replacement").cards
            changed.boardDigest = "changed"
            var last = changed
            last.cards = homeResult("last").cards
            last.more = false
            let expectedOffsets: [Int?] = holdPageZero ? [1, nil] : [1]
            phone.handler = { request in
                if request.action == "start" { return ResultPage(status: "accepted", session: "started") }
                if let session = request.session { return threadResult(session) }
                let reads = phone.homeReads.count
                if reads == expectedOffsets.count { return await held.read() }
                return reads <= 2 ? changed : last
            }

            let draft = device.startDraft!
            draft.message.text = "Start this"
            let pagination = Task { await device.loadMoreHome(at: 1) }
            await waitFor { held.waiting }
            let send = Task { await device.startSession(draft, revision: "choices", retryID: nil) }
            await waitFor { device.starting }
            precondition(phone.requests.count == expectedOffsets.count && device.loadingMoreHome)
            held.release(changed)
            await pagination.value
            await send.value

            precondition(phone.homeReads.map(\.offset) == expectedOffsets,
                         "A waiting Start prevents the next pagination request, including a rebase or refill")
            precondition(phone.requests.map(\.action) == expectedOffsets.map { _ in "read" } + ["start", "read"])
            precondition(device.threadID == "started" && device.session.page?.session == "started")
            precondition(device.home?.cards.map(\.session) == ["original"] && device.home?.nextOffset == 1)
            precondition(!device.homeLoadFailed && !device.loadingMoreHome)
        }
    }

    @MainActor private static func checkFastQueue() async throws {
        for status in ["accepted", "dropped", "missing", "unknown", "mismatched", "old"] {
            let phone = FakePhone()
            var page = workingPage(fast: status == "old" ? nil : true)
            page.transcriptDigest = "same-transcript"
            let device = try composerDevice(phone, page: page)
            let file = MobileAttachment(mediaType: "image/png", name: "fixture.png", data: Data([1, 2]))
            device.session.composer.restoreIfEmpty(Request(action: "queue", text: "", images: [file]))
            var readsWithReceipt = 0
            var operation: String?
            phone.handler = { request in
                switch request.action {
                case "queue":
                    operation = request.id
                    precondition(request.generation == page.controls?.generation && request.images?.first?.data == file.data)
                    return ResultPage(status: "queued")
                case "read":
                    guard let id = request.receiptID else { return page }
                    precondition(id == operation && UUID(uuidString: id) != nil)
                    readsWithReceipt += 1
                    var current = page
                    current.transcriptUnchanged = true
                    current.messages = nil
                    current.roles = nil
                    current.receiptID = status == "mismatched" ? UUID().uuidString : id
                    current.receiptStatus = readsWithReceipt == 1 ? "sending" : status
                    return current
                case "receipt":
                    precondition(request.id == operation && request.images == nil)
                    return ResultPage(status: "accepted")
                default: preconditionFailure("Unexpected \(request.action)")
                }
            }
            await device.submit("queue", shown: WriteTarget(page))
            let first: [String] = status == "old" ? ["read", "queue", "read"] : ["queue", "read"]
            precondition(phone.requests.map(\.action) == first && device.session.thread.queued?.request.id == operation)
            await device.update()
            let next: [String] = ["old", "mismatched"].contains(status) ? ["receipt", "read"] : ["read"]
            precondition(phone.requests.map(\.action) == first + next && device.session.thread.queued == nil, status)
            if status == "dropped" { precondition(device.session.composer.images?.first?.data == file.data) }
            if ["missing", "unknown"].contains(status) {
                precondition(device.session.pending?.request.id == operation && device.session.thread.replyOutcomeUnknown)
            }
        }
    }

    @MainActor private static func checkPendingDelivery() async throws {
        for action in ["start", "reply"] {
            for status in ["accepted", "missing", "unknown", "failed"] {
                let phone = FakePhone()
                let page = threadResult("session")
                let device = try composerDevice(phone, page: action == "start" ? nil : page)
                let draft = action == "start" ? device.startDraft!.message : device.session.composer
                let file = MobileAttachment(mediaType: "image/png", name: "fixture.png", data: Data([1]))
                draft.restoreIfEmpty(Request(action: action, text: "Keep my message", images: action == "start" ? [file] : nil))
                var operation: String?
                var lookups = 0
                phone.handler = { request in
                    switch request.action {
                    case action:
                        precondition(request.pendingReceipt == true && operation == nil)
                        operation = request.id
                        return ResultPage(status: "sending")
                    case "receipt":
                        precondition(request.id == operation && request.pendingReceipt == nil && request.images == nil)
                        lookups += 1
                        return ResultPage(status: lookups == 1 ? "sending" : status, session: page.session)
                    case "read": return device.threadID == nil ? startPage() : page
                    default: preconditionFailure("Unexpected \(request.action)")
                    }
                }
                if action == "start" {
                    await device.startSession(device.startDraft!, revision: "choices", retryID: nil)
                } else {
                    await device.submit(action, shown: WriteTarget(page))
                }
                precondition(phone.requests.map(\.action) == [action] && draft.hasContent)
                if action == "start" {
                    await device.startSession(device.startDraft!, revision: "choices", retryID: operation)
                } else {
                    await device.submit("retry", shown: WriteTarget(page))
                }
                precondition(phone.requests.map(\.action) == [action])
                await device.update()
                precondition(phone.requests.map(\.action) == [action, "receipt"] && draft.hasContent)
                await device.reconnect()
                precondition(phone.requests.map(\.action) == [action, "receipt", "receipt", "read"])
                precondition(device.online)
                let uncertain = status == "missing" || status == "unknown"
                if action == "start" {
                    precondition((device.pendingStart?.request.id == operation) == uncertain)
                    precondition(!device.canRetryStart)
                } else {
                    precondition((device.session.pending?.request.id == operation) == uncertain)
                    precondition(device.session.thread.replyOutcomeUnknown == uncertain)
                }
                if status != "accepted" {
                    precondition((action == "start" ? device.startDraft?.message : device.session.composer) === draft)
                    precondition(draft.hasContent)
                }
            }
        }
    }

    @MainActor private static func checkPlanDecisions() async throws {
        for action in ["savePlan", "dismissPlan", "replaced"] {
            let phone = FakePhone()
            var page = workingPage()
            let plan = MobilePrompt.Plan(name: "Weekly notes", revision: 2, folder: "/tmp/notes",
                                         settings: "Stays paused", changes: "Steps", previous: "Old", proposed: "New", removed: [])
            page.prompt = MobilePrompt(generation: "original", kind: "plan", plan: plan)
            let device = try composerDevice(phone, page: page)
            device.session.draft = "Keep this draft"
            var answered = false
            phone.handler = { request in
                if request.action == "read" {
                    precondition(request.planGeneration == "original")
                    if answered { return workingPage() }
                    if action == "replaced" {
                        page.prompt = MobilePrompt(generation: "replacement", kind: "plan", plan: plan)
                    } else {
                        page.prompt = MobilePrompt(generation: "original", kind: "plan")
                    }
                    return page
                }
                precondition(request.action == action && request.generation == "original" && request.text == nil)
                answered = true
                return ResultPage(status: "answered")
            }
            await device.submit(action == "replaced" ? "savePlan" : action, shown: WriteTarget(page))
            precondition(phone.requests.map(\.action) == (action == "replaced" ? ["read"] : ["read", action, "read"]))
            precondition(device.session.pending == nil && device.session.draft == "Keep this draft")
        }
    }

    @MainActor private static func checkStopWriteBoundaries() async throws {
        for failure in ["connect", "send", "close", "read", "stale"] {
            let phone = FakePhone()
            let page = workingPage()
            let device = try composerDevice(phone, page: page)
            device.session.draft = "Keep the draft"
            phone.beforeWrite = { request in
                guard request.action == "stop" else { return }
                if failure == "connect" { throw MobileWriteNotAttempted(cause: TailcatError.closed) }
                if failure == "stale" { try device.session.apply(workingPage("new-turn"), mode: .home) }
            }
            phone.handler = { request in
                switch request.action {
                case "stop":
                    if failure == "send" || failure == "close" { throw TailcatError.closed }
                    throw PilotError.emptyResponse
                case "receipt": return ResultPage(status: "missing")
                default: return page
                }
            }
            await device.submit("stop", shown: WriteTarget(page))
            let reachedWrite = ["send", "close", "read"].contains(failure)
            precondition(phone.requests.map(\.action) == (reachedWrite ? ["read", "stop"] : ["read"]), failure)
            precondition(device.session.draft == "Keep the draft")
            if reachedWrite {
                let operation = device.session.pending?.request.id
                precondition(operation != nil && !device.online)
                await device.reconnect()
                precondition(phone.requests.map(\.action) == ["read", "stop", "receipt", "read"])
                precondition(device.session.pending?.request.id == operation && phone.requests[2].id == operation)
                precondition(device.session.thread.replyOutcomeUnknown)
            } else {
                precondition(device.online && device.session.pending == nil && !device.session.notice.isEmpty)
            }
        }
    }

    @MainActor private static func checkCameraReads() async throws {
        for page in [nil, workingPage()] {
            for settings in [false, true] {
                try await checkCoveredReads(page: page, settings: settings)
            }
        }
    }

    @MainActor private static func checkCoveredReads(page: ResultPage?, settings: Bool) async throws {
        let phone = FakePhone()
        let device = try composerDevice(phone, page: page)
        let draft = page == nil ? device.startDraft!.message : device.session.composer
        draft.text = "Keep this draft"
        func cover(_ shown: Bool) {
            if settings { device.showingSettings = shown }
            else { device.cameraDraft = shown ? draft : nil }
        }
        let held = HeldRead()
        phone.handler = { _ in await held.read() }
        let first = Task { await device.update() }
        await waitFor { held.waiting }
        cover(true)
        held.release(ResultPage(status: "unavailable"))
        await first.value
        await device.update()
        precondition(phone.requests.count == 1 && device.online && device.threadID == page?.session)

        let clock = Clock()
        let loop = Task { await device.runRefreshLoop(sleep: { try await clock.sleep($0) }) }
        await waitFor { clock.durations.count == 1 }
        func tick() async {
            let before = clock.durations.count
            clock.tick()
            await waitFor { clock.durations.count == before + 1 }
        }
        for _ in 0..<30 { await tick() }
        precondition(phone.requests.count == 1, "Covered content must do zero reads over 30 ticks")

        // A receipt can finish after dismissal. Only the wake reads the view.
        if let page {
            let request = Request(action: "queue", id: UUID().uuidString, session: page.session, text: "Later")
            device.session.thread.queued = PendingWrite(request: request, target: WriteTarget(page))
            clock.tick()
            await waitFor { held.waiting }
            precondition(phone.requests.last?.action == "receipt" && phone.requests.last?.id == request.id)
        }
        let ticks = clock.durations.count
        phone.handler = { _ in page ?? startPage() }
        cover(false)
        if page != nil { held.release(ResultPage(status: "accepted")) }
        await waitFor { clock.durations.count > ticks }
        precondition(phone.requests.map(\.action) == (page == nil ? ["read", "read"] : ["read", "receipt", "read"]))
        precondition(device.session.thread.queued == nil)

        // This fixture has no seen-state tracking. Its uncovered content still refreshes every tick.
        precondition(!device.resultDisplayUncovered)
        for _ in 0..<30 { await tick() }
        let reads = phone.requests.filter { $0.action == "read" }
        precondition(reads.count == 32 && reads.allSatisfy { $0.session == page?.session })
        precondition(draft.text == "Keep this draft" && device.online && device.threadID == page?.session)
        loop.cancel()
        await loop.value

        if !settings {
            device.cameraDraft = draft
            device.sceneChanged(.inactive)
            device.sceneChanged(.active)
            precondition(device.cameraDraft === draft)
            device.sceneChanged(.background)
            precondition(device.cameraDraft == nil)
        }
    }

    @MainActor private static func checkSettingsPagination() async throws {
        let phone = FakePhone()
        let device = try composerDevice(phone)
        var first = startPage()
        first.cards = homeResult("first").cards
        first.boardDigest = "unchanged"
        first.more = true
        var next = first
        next.cards = homeResult("second").cards
        next.more = false
        try device.applyHome(HomePage(first))

        let nearbyOffset = 1
        let held = HeldRead()
        phone.handler = { _ in await held.read() }
        let initialOffset = device.automaticHomeOffset(nearby: nearbyOffset)
        precondition(initialOffset == nearbyOffset)
        let pagination = Task {
            if let initialOffset { await device.loadMoreHome(at: initialOffset) }
        }
        await waitFor { held.waiting }
        device.showingSettings = true
        precondition(device.automaticHomeOffset(nearby: nearbyOffset) == nil,
                     "Settings must clear the visible footer's pagination task ID")
        held.release(next)
        await pagination.value
        precondition(device.home?.nextOffset == nearbyOffset && !device.homeLoadFailed && !device.loadingMoreHome)

        phone.handler = { request in request.offset == nil ? first : next }
        let clock = Clock()
        let loop = Task { await device.runRefreshLoop(sleep: { try await clock.sleep($0) }) }
        await waitFor { clock.durations.count == 1 }
        precondition(phone.homeReads.map(\.offset) == [nearbyOffset])
        device.showingSettings = false
        await waitFor { clock.durations.count == 2 }
        precondition(phone.homeReads.map(\.offset) == [nearbyOffset, nil])
        let resumedOffset = device.automaticHomeOffset(nearby: nearbyOffset)
        precondition(resumedOffset == initialOffset && device.home?.cards.map(\.session) == ["first"])
        if let resumedOffset { await device.loadMoreHome(at: resumedOffset) }
        precondition(phone.homeReads.map(\.offset) == [nearbyOffset, nil, nearbyOffset])
        precondition(device.home?.cards.map(\.session) == ["first", "second"] && device.home?.nextOffset == nil)
        precondition(device.automaticHomeOffset(nearby: nearbyOffset) == nil && !device.homeLoadFailed)
        loop.cancel()
        await loop.value
    }

    @MainActor private static func checkSettingsPendingWrites() async throws {
        for action in ["start", "reply"] {
            let phone = FakePhone()
            let page = threadResult("session")
            let starting = action == "start"
            let device = try composerDevice(phone, page: starting ? nil : page)
            let draft = starting ? device.startDraft!.message : device.session.composer
            draft.text = "Keep this draft"
            let held = HeldRead()
            phone.handler = { request in
                switch request.action {
                case action: return ResultPage(status: "sending")
                case "receipt": return await held.read()
                default: preconditionFailure("Unexpected \(request.action) while Settings covers the view")
                }
            }
            if starting { await device.startSession(device.startDraft!, revision: "choices", retryID: nil) }
            else { await device.submit(action, shown: WriteTarget(page)) }
            let lookup = Task { await device.update() }
            await waitFor { held.waiting }
            device.showingSettings = true
            held.release(ResultPage(status: "failed"))
            await lookup.value
            precondition(phone.requests.map(\.action) == [action, "receipt"] && phone.requests.last?.id == phone.requests.first?.id)
            precondition(device.pendingStart == nil && device.session.pending == nil && !device.session.thread.replySending)
            precondition(draft.text == "Keep this draft" && device.online)
        }
    }

    @MainActor private static func checkGlobalSearch() async throws {
        let phone = FakePhone()
        let device = Device()
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        var pins = homeResult("pinned")
        pins.pinnedOnly = true
        try device.applyHome(HomePage(pins))
        let draft = device.startDraft!
        draft.message.text = "Keep this"
        phone.handler = { request in
            if request.session == "withdrawn" { return ResultPage(status: "unavailable") }
            if let session = request.session { return threadResult(session) }
            precondition(request.pinnedOnly == nil)
            return request.prefixDigest == "initial" ? homeResult("renamed") : homeResult("all", prefix: "initial")
        }
        for tab in [HomeTab.home, .plan, .agents] {
            device.showDestination(tab)
            let before = phone.homeReads.count
            device.openSearch()
            let id = device.searchID!
            await device.update()
            precondition(device.destination == tab && phone.homeReads.count == before)
            let results = try await device.searchPage(id, after: nil)
            precondition(results.cards.first?.session == "all" && phone.homeReads.count == before + 1)
            let refreshed = try await device.searchPage(id, after: results, refresh: true)
            precondition(phone.homeReads.last?.prefixLength == 1 && refreshed.cards.first?.session == "renamed")
            let snapshot = try await device.searchPage(id, after: refreshed, refresh: true)
            precondition(snapshot == refreshed && phone.homeReads.count == before + 2)
            await device.openThread("renamed", fromSearch: true)
            precondition(device.threadID == "renamed")
            device.backToHome()
            precondition(device.searchID == id && device.destination == tab)
            await device.openThread("renamed", fromSearch: true)
            await device.openLinkedSession("withdrawn", from: "renamed")
            precondition(device.threadID == nil && device.homeNotice == "This session is unavailable.")
            precondition(device.searchID == id && device.destination == tab)
            device.showDestination(tab)
            precondition(device.searchID == nil && device.destination == tab && device.home?.pinnedOnly == true)
            precondition(device.startDraft === draft && draft.message.text == "Keep this")
            do {
                _ = try await device.searchPage(id, after: nil)
                preconditionFailure("A dismissed search must not read Home")
            } catch PilotError.inactive {}
            precondition(phone.homeReads.count == before + 2)
        }
    }

    private static func checkReminderDeadlines() {
        let page = MobileReminderPage(reminders: [1, 2, 2, 3].enumerated().map { index, seconds in
            .init(id: String(index), title: "Review", session: "sample", dueAt: Double(seconds * 1000))
        }, next: "next-page")
        let now = Date(timeIntervalSince1970: 1)
        precondition(page.nextCursor?.expires == now.addingTimeInterval(2) && page.nextCursor?.token == "next-page")
        precondition(page.upcoming(after: now).count == 3)
        precondition(page.upcoming(after: now.addingTimeInterval(2)).isEmpty)
        precondition(page.deadlines(after: now, visible: false).isEmpty)
        precondition(page.deadlines(after: now, visible: true) == [now.addingTimeInterval(1), now.addingTimeInterval(2)])
        precondition(page.deadlines(after: now.addingTimeInterval(2), visible: true).isEmpty)
    }

    @MainActor private static func checkTabStarts() async throws {
        let phone = FakePhone()
        let device = try composerDevice(phone)
        let home = device.startDraft!
        home.message.text = "Keep on Home"
        device.showDestination(.agents)
        let interview = device.tabDraft!
        interview.message.text = "Design my daily briefing"
        precondition(!interview.hasApprovedSelection && interview.submission(revision: "choices") == nil)
        var page = startPage()
        page.interviews = true
        page.projects?.insert(.init(id: "project", label: "Example"), at: 0)
        page.models?.append(.init(id: "other", label: "Other", efforts: [], effort: "", provider: "copilot"))
        try device.applyHome(HomePage(page))
        precondition(interview.choices.models.count == 1 && home.choices.models.count == 2)
        precondition(interview.selectedProject?.id == "scratch")
        device.showDestination(.plan)
        let plan = device.tabDraft!
        plan.message.text = "Plan my day"
        precondition(plan.submission(revision: "choices")?.request.action == "start")
        await device.startSession(interview, revision: "choices", retryID: nil)
        precondition(phone.requests.isEmpty)
        phone.handler = { request in
            switch request.action {
            case "startInterview": return ResultPage(status: "sending")
            case "receipt": return ResultPage(status: "accepted", session: "design")
            case "read": return threadResult("design")
            default: preconditionFailure("Unexpected request")
            }
        }
        device.showDestination(.agents)
        await device.startSession(interview, revision: "choices", retryID: nil)
        device.showDestination(.plan)
        await device.update()
        precondition(phone.requests.map(\.action) == ["startInterview", "receipt"])
        precondition(device.threadID == nil && device.destination == .plan && device.pendingStart == nil)
        precondition(device.tabDraft === plan && plan.message.text == "Plan my day")
        precondition(device.startDraft === home && home.message.text == "Keep on Home")
        device.showDestination(.agents)
        precondition(device.tabDraft?.message.hasContent == false)
        let next = device.tabDraft!
        next.selectProject("project")
        next.message.text = "Design the next briefing"
        phone.requests.removeAll()
        phone.handler = { request in
            switch request.action {
            case "work": return ResultPage(status: "ok")
            case "read": return request.session == nil ? page : threadResult("new")
            case "startInterview":
                precondition(request.project == "project")
                return ResultPage(status: "accepted", session: "new")
            default: preconditionFailure("Unexpected request")
            }
        }
        await device.reconnect()
        precondition(phone.homeReads.isEmpty)
        await device.startSession(next, revision: "choices", retryID: nil)
        precondition(phone.requests.map(\.action) == ["work", "read", "startInterview", "read"])
        precondition(device.threadID == "new" && phone.homeReads.count == 1)
        device.selectThread(nil)
        phone.requests.removeAll()
        phone.handler = { request in
            request.action == "startInterview" ? ResultPage(status: "sending") : ResultPage(status: "accepted", session: "later")
        }
        let later = device.tabDraft!
        later.message.text = "Design a digest"
        await device.startSession(later, revision: "choices", retryID: nil)
        device.openSearch()
        await device.update()
        precondition(phone.requests.map(\.action) == ["startInterview", "receipt"])
        precondition(device.pendingStart == nil && device.threadID == nil && device.searchID != nil)
    }

    @MainActor private static func checkStartDuringSearch() async throws {
        let phone = FakePhone()
        let device = try composerDevice(phone)
        phone.handler = { request in
            switch request.action {
            case "start": return ResultPage(status: "sending")
            case "receipt": return ResultPage(status: "accepted", session: "started")
            case "read": return threadResult("started")
            default: preconditionFailure("Unexpected request")
            }
        }
        device.startDraft!.message.text = "Start while searching"
        await device.startSession(device.startDraft!, revision: "choices", retryID: nil)
        device.openSearch()
        await device.update()
        precondition(device.pendingStart == nil && device.threadID == "started" && device.searchID != nil)
        precondition(phone.requests.map(\.action) == ["start", "receipt", "read"] && phone.homeReads.isEmpty)
    }

    @MainActor private static func checkSearchCompatibility() async throws {
        for status in ["ok", "locked", "denied"] {
            let phone = FakePhone()
            let device = Device()
            device.credential = try credential()
            device.session.phone = phone
            device.online = true
            device.showDestination(.agents)
            device.openSearch()
            phone.handler = { request in
                precondition(request.action == "search")
                return ResultPage(status: request.includeCopilot == true ? "denied" : status)
            }
            for text in [String(repeating: "a", count: 257), "a\0b", "  ", "\u{FEFF}"] {
                let result = try await device.mobileRead(Request(action: "search", text: text))
                precondition(result.status == "denied" && phone.requests.isEmpty)
            }
            for text in ["first", "second"] {
                let result = try await device.mobileRead(Request(action: "search", text: text))
                precondition(result.status == status)
            }
            let expected: [Bool?] = status == "denied" ? [true, nil] : [true, nil, nil]
            precondition(phone.requests.map(\.includeCopilot) == expected)
            precondition(phone.requests.map(\.includeDone) == expected)
            precondition(phone.homeReads.isEmpty)
        }
    }

    @MainActor private static func checkSearchRecovery() async throws {
        for fallback in [false, true] {
            let first = FakePhone()
            let replacement = FakePhone()
            let device = Device(connectPhone: { _ in replacement }, recoverySleep: { _ in })
            device.credential = try credential()
            device.session.phone = first
            device.online = true
            first.handler = { _ in throw TailcatError.closed }
            replacement.handler = { _ in homeResult("recovered") }
            device.showDestination(.agents)
            device.openSearch()
            let id = device.searchID!
            func read() async throws {
                if fallback { _ = try await device.searchPage(id, after: nil) }
                else { _ = try await device.mobileRead(Request(action: "search", text: "sample")) }
            }
            do {
                try await read()
                preconditionFailure("The closed connection must fail the current request")
            } catch TailcatError.closed {}
            await waitFor { !device.recovering }
            precondition(device.online && device.session.phone === replacement && device.searchID == id)
            precondition(replacement.requests.map(\.action) == ["read"] && device.destination == .agents)
            try await read()
            precondition(replacement.requests.map(\.action) == ["read", fallback ? "read" : "search"])
        }
    }

    @MainActor private static func checkPlan() async throws {
        let day = """
        {"day":"2026-06-01","zone":"UTC","coverage":"complete","sites":[],"more":false,
         "meetings":[{"id":"all","title":"Holiday","kind":"meeting","allDay":true,"start":0,"end":5000},
                     {"id":"past","title":"Review","kind":"meeting","start":0,"end":1000},
                     {"id":"now","title":"Design","kind":"meeting","start":1000,"end":2000},
                     {"id":"later","title":"Protected time","kind":"protected","start":3000,"end":4000}],
         "blocks":[{"kind":"focus","title":"Focus","start":2000,"end":3000}]}
        """
        let agenda = try JSONDecoder().decode(PlanAgenda.self, from: Data(day.utf8))
        let live = agenda.timeline(at: Date(timeIntervalSince1970: 1))
        precondition(live.earlier.map(\.id) == ["past"] && live.current == "now")
        precondition(live.remaining.map(\.title) == ["Holiday", "Design", "Focus", "Protected time"])
        let focus = agenda.timeline(at: Date(timeIntervalSince1970: 2))
        precondition(focus.current == live.next && focus.next == "later" && focus.remaining.last?.address == nil)
        let legacy = try JSONDecoder().decode(PlanAgenda.self, from: Data(day.replacingOccurrences(of: "blocks", with: "unused").utf8))
        precondition(legacy.timeline(at: Date(timeIntervalSince1970: 2)).current == nil)
        let busy = day.replacingOccurrences(of: "blocks", with: "highlights")
            .replacingOccurrences(of: #""more":false"#, with: #""more":true,"refreshAt":2000"#)
        let paged = try JSONDecoder().decode(PlanAgenda.self, from: Data(busy.utf8))
        let minutes = [1, 2, 3, 59, 60].map { paged.refreshMinute(at: Date(timeIntervalSince1970: Double($0))) }
        precondition(minutes == [nil, 0, 0, 0, 1])
        let midnight = ISO8601DateFormatter().date(from: "2026-06-02T00:00:00Z")!
        precondition(legacy.refreshMinute(at: midnight.addingTimeInterval(-1)) == nil)
        precondition(legacy.refreshMinute(at: midnight) != nil)

        let overlaps = """
        {"day":"2026-06-01","zone":"UTC","coverage":"complete","sites":[],"more":false,
         "meetings":[{"id":"short","title":"First","kind":"meeting","start":-1000,"railStart":0,"end":1000},
                     {"id":"long","title":"Second","kind":"meeting","start":-2000,"railStart":0,"end":2000},
                     {"id":"late","title":"Quick chat","kind":"adhoc","start":3000,"end":4000}],
         "blocks":[{"kind":"wrap","title":"Wrap-up","start":2000,"end":5000}]}
        """
        let evening = try JSONDecoder().decode(PlanAgenda.self, from: Data(overlaps.utf8))
        precondition(evening.timeline(at: Date(timeIntervalSince1970: 0)).current == "short")
        precondition(evening.timeline(at: Date(timeIntervalSince1970: 3)).current == "late")

        let phone = FakePhone()
        let device = Device()
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        var pinned = homeResult("pin")
        pinned.pinnedOnly = true
        try device.applyHome(HomePage(pinned))
        device.showDestination(.plan)
        phone.handler = { request in
            if request.action == "work" {
                precondition(request.workSection == "today")
                return ResultPage(status: "locked")
            }
            precondition(request.pinnedOnly == nil && request.offset == nil && request.trackBoard == nil)
            return homeResult("active")
        }
        let locked = try await device.mobileRead(Request(action: "work", workSection: "today", includeCopilot: true))
        let sessions = try await device.planSessions()
        precondition(locked.status == "locked" && device.destination == .plan)
        precondition(sessions.stacks().first?.primary?.session == "active" && device.home?.pinnedOnly == true)
        precondition(phone.requests.map(\.action) == ["work", "read"])
        device.openSearch()
        do { _ = try await device.planSessions(); preconditionFailure("Plan read behind Search") }
        catch PilotError.inactive {}
        precondition(phone.homeReads.count == 1)
        device.showDestination(.plan)
        phone.beforeWrite = { _ in device.openSearch() }
        do { _ = try await device.planSessions(); preconditionFailure("Plan sent after Search opened") }
        catch is CancellationError {}
        phone.beforeWrite = nil
        precondition(phone.homeReads.count == 1)
        device.showDestination(.plan)
        let held = HeldRead()
        phone.handler = { _ in await held.read() }
        let stale = Task { try await device.planSessions() }
        await waitFor { held.waiting }
        device.showDestination(.agents)
        held.release(homeResult("late"))
        do { _ = try await stale.value; preconditionFailure("Plan accepted a covered read") }
        catch is CancellationError {}
        precondition(phone.homeReads.count == 2 && device.home?.cards.first?.session == "pin")
    }

    @MainActor private static func checkRefreshDestinations() async throws {
        let phone = FakePhone()
        let clock = Clock()
        let device = Device()
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        try device.applyHome(HomePage(homeResult("before", prefix: "prior-prefix")))
        let draft = device.startDraft!
        draft.message.text = "Keep this draft"
        var held: CheckedContinuation<ResultPage, Never>?
        var queuedReceipt = false
        phone.handler = { request in
            if request.action == "work" { return ResultPage(status: "ok", workDraft: request.workSection) }
            if request.action == "receipt" {
                precondition(request.id == "parked")
                queuedReceipt = true
                return ResultPage(status: "unknown")
            }
            if let session = request.session { return threadResult(session) }
            if phone.homeReads.count == 1 {
                return await withCheckedContinuation { held = $0 }
            }
            return homeResult("fresh")
        }

        let loop = Task { await device.runRefreshLoop(sleep: { try await clock.sleep($0) }) }
        await waitFor { held != nil }
        precondition(phone.homeReads[0].prefixLength == 1 && phone.homeReads[0].prefixDigest == "prior-prefix")
        device.showDestination(.plan)
        held?.resume(returning: homeResult("stale"))
        held = nil
        await waitFor { clock.durations.count == 1 }
        precondition(device.home?.cards.first?.session == "before" && device.startDraft === draft)
        let parked = PendingWrite(request: Request(action: "queue", id: "parked", session: "parked", text: "Keep follow-up"),
                                  target: WriteTarget(threadResult("parked")))
        device.selectThread("parked")
        device.session.thread.queued = parked
        device.selectThread(nil)
        for section in [HomeTab.plan, .agents] {
            device.showDestination(section)
            let before = clock.durations.count
            let raw = section == .plan ? "tasks" : "agents"
            for second in 1...60 {
                if second.isMultiple(of: 3) {
                    let current = try await device.mobileRead(Request(action: "work", workSection: raw))
                    precondition(current.workDraft == raw)
                }
                if second.isMultiple(of: 2) {
                    clock.tick()
                    await waitFor { clock.durations.count == before + second / 2 }
                }
            }
            precondition(phone.homeReads.count == 1)
            precondition(phone.requests.filter { $0.action == "work" && $0.workSection == raw }.count == 20)
        }
        precondition(queuedReceipt && device.followUpRecovery?.request.id == "parked")
        precondition(phone.requests.filter { $0.action == "receipt" }.count == 1 && device.retainedThreadCount == 1)
        await device.openThread("thread", fromWork: true)
        precondition(device.threadID == "thread" && phone.requests.last?.session == "thread")
        device.backToHome()
        let workTicks = clock.durations.count
        device.showDestination(.home)
        await waitFor { phone.homeReads.count == 2 && device.home?.cards.first?.session == "fresh" }
        precondition(device.startDraft === draft && draft.message.text == "Keep this draft")
        await waitFor { clock.durations.count > workTicks }
        device.sceneChanged(.background)
        let before = clock.durations.count
        clock.tick()
        await waitFor { clock.durations.count > before }
        precondition(phone.homeReads.count == 2)
        loop.cancel()
        await loop.value
    }

    @MainActor private static func checkTranscriptReuse() throws {
        let session = Session()
        var full = threadResult("thread")
        full.messages = Array(repeating: String(repeating: "Equal reply. ", count: 280), count: 12)
        full.roles = Array(repeating: "assistant", count: 12)
        full.messageKeys = (1...12).map(String.init)
        full.transcriptDigest = "opaque-1"
        full.lastMessage = "12"
        precondition(session.readRequest(mode: .home).trackTranscript == true)
        precondition(session.readRequest(mode: .home).transcriptDigest == nil)
        try session.apply(full, mode: .home)
        let original = session.transcriptRows
        precondition(Set(original.map(\.id)).count == 12 && original[1].speech == original[0].speech)
        var status = threadResult("thread")
        status.messages = nil
        status.roles = nil
        status.transcriptDigest = full.transcriptDigest
        status.transcriptUnchanged = true
        status.lastMessage = "12"
        status.controls = TurnControls(generation: "current-turn", queue: true, steer: false, stop: true, queued: false)
        status.command = "fixture command"
        status.generation = "current-approval"
        let encoder = JSONEncoder()
        var bytes = 0
        var bodyBytes = 0
        for _ in 0..<10 {
            let encoded = try encoder.encode(status)
            bytes += encoded.count
            let decoded = try JSONDecoder().decode(ResultPage.self, from: encoded)
            if let messages = decoded.messages { bodyBytes += try encoder.encode(messages).count }
            try session.apply(decoded, mode: .home, sentDigest: session.readRequest(mode: .home).transcriptDigest)
            precondition(zip(session.transcriptRows, original).allSatisfy { $0 === $1 })
        }
        precondition(bytes > 0 && bodyBytes == 0)
        precondition(session.page?.controls?.stop == true && session.page.map { WriteTarget($0) }?.generation == "current-approval")
        var rolling = full
        rolling.transcriptDigest = "opaque-2"
        rolling.messageKeys = (2...13).map(String.init)
        rolling.lastMessage = "13"
        try session.apply(rolling, mode: .home)
        precondition(zip(session.transcriptRows.dropLast(), original.dropFirst()).allSatisfy { $0 === $1 })
        precondition(session.transcriptRows.last?.id != original.last?.id)
        rolling.messages?[0] = "Clipped excerpt"
        rolling.transcriptDigest = "opaque-3"
        let unclipped = session.transcriptRows[0]
        try session.apply(rolling, mode: .home)
        precondition(session.transcriptRows[0].id == unclipped.id && session.transcriptRows[0] !== unclipped)
        session.resetTranscript()
        precondition(session.readRequest(mode: .home).transcriptDigest == nil)
        do {
            try session.apply(status, mode: .home, sentDigest: "opaque-1")
            preconditionFailure("A stale validator must not restore bodies")
        } catch PilotError.missingResponse {}
        let legacy = threadResult("new-thread")
        try session.apply(legacy, mode: .home)
        precondition(session.readRequest(mode: .home).transcriptDigest == nil && session.transcriptRows.isEmpty)
    }

    @MainActor private static func checkThreadCompletion() async throws {
        let phone = FakePhone()
        let device = Device()
        device.credential = try credential()
        device.session.phone = phone
        device.online = true
        let id = "finish"
        let open = SessionCompletion(generation: "open", done: false, family: nil)
        let done = SessionCompletion(generation: "done", done: true, family: nil)
        var board = homeResult(id)
        board.cards?[0].completion = open
        try device.applyHome(HomePage(board))
        device.selectThread(id)
        var thread = threadResult(id)
        thread.completion = open
        try device.session.apply(thread, mode: .home)
        phone.handler = { request in
            guard request.action == "read" else { return ResultPage(status: "ok") }
            if request.session == nil {
                board.cards?[0].completion = done
                return board
            }
            thread.completion = done
            return thread
        }
        await device.setSessionCompletion(open, choice: .mark, id: id, fromThread: true)
        precondition(phone.homeReads.count == 1 && device.home?.cards.first?.completion?.done == true)
        precondition(device.threadID == nil && device.completionFeedback.count == 1)
    }

    @MainActor private static func navigateDuringRecovery() async throws {
        let initial = FakePhone()
        let next = FakePhone()
        let device = Device(connectPhone: { _ in next }, recoverySleep: { _ in })
        device.credential = try credential()
        device.session.phone = initial
        device.online = true
        initial.handler = { _ in throw TailcatError.closed }
        var held: CheckedContinuation<ResultPage, Never>?
        next.handler = { request in
            if next.requests.count == 1 || request.workSection == "agents" {
                return await withCheckedContinuation { held = $0 }
            }
            precondition(request.action == "read" && request.session == nil && request.trackBoard == nil)
            return homeResult("plan")
        }
        await device.update()
        await waitFor { held != nil }
        device.showDestination(.agents)
        held?.resume(returning: homeResult("obsolete"))
        held = nil
        await waitFor { held != nil }
        device.showDestination(.plan)
        held?.resume(returning: ResultPage(status: "failed"))
        await waitFor { !device.recovering }
        precondition(device.online && device.session.phone === next && device.home == nil && device.destination == .plan)
        precondition(next.requests.map(\.action) == ["read", "work", "read"])
        let restored = try await device.planSessions()
        precondition(restored.cards.first?.session == "plan" && next.requests.count == 3)
        _ = try await device.planSessions()
        precondition(next.requests.count == 4)

        for detail in [WorkSection.tasks, .reminders] {
            let phone = FakePhone()
            let plan = Device(connectPhone: { _ in phone })
            plan.credential = try credential()
            plan.showDestination(.plan, planDetail: detail)
            phone.handler = { _ in ResultPage(status: "locked") }
            await plan.reconnect()
            precondition(plan.online && phone.requests.map(\.workSection) == [detail.rawValue])
            do { _ = try await plan.planSessions(); preconditionFailure("Read Plan behind a detail") }
            catch PilotError.inactive {}
            plan.showDestination(.plan)
            precondition(plan.planDetail == nil && phone.requests.count == 1)
        }
    }

    @MainActor private static func checkReadRecovery() async throws {
        let initial = FakePhone()
        let replacement = FakePhone()
        let clock = Clock()
        var attempts = 0
        let device = Device(connectPhone: { _ in
            attempts += 1
            return replacement
        }, recoverySleep: { try await clock.sleep($0) })
        device.credential = try credential()
        device.session.phone = initial
        device.online = true
        let id = "fixture"
        device.selectThread(id)
        var page = threadResult(id)
        page.transcriptDigest = "old-validator"
        try device.session.apply(page, mode: .home)
        device.session.draft = "Draft kept after dropped stream"
        initial.handler = { _ in throw TailcatError.closed }
        replacement.handler = { request in
            if request.action == "receipt" { return ResultPage(status: "unknown") }
            precondition(request.action == "read" && request.session == id && request.transcriptDigest == nil)
            return threadResult(id)
        }
        await device.update()
        await waitFor { clock.durations.count == 1 }
        precondition(device.recovering && device.online && attempts == 0)
        await device.update()
        precondition(clock.durations.count == 1)
        device.session.pending = PendingWrite(request: Request(action: "reply", id: "in-flight", session: id),
                                              target: WriteTarget(page))
        clock.tick()
        await waitFor { !device.recovering }
        precondition(attempts == 1 && device.online && device.threadID == id)
        precondition(replacement.requests.map(\.action) == ["receipt", "read"] && device.session.thread.replyOutcomeUnknown)
        precondition(device.session.draft == "Draft kept after dropped stream")

        device.session.pending = nil
        replacement.handler = { _ in throw TailcatError.timeout }
        await device.update()
        await waitFor { clock.durations.count == 2 }
        device.sceneChanged(.background)
        await waitFor { !device.recovering }
        precondition(!device.online && attempts == 1 && device.session.draft == "Draft kept after dropped stream")

        device.sceneChanged(.active)
        device.session.phone = replacement
        device.online = true
        replacement.handler = { _ in ResultPage(status: "denied") }
        await device.update()
        precondition(!device.online && !device.recovering && attempts == 1 && !device.error.isEmpty)
        device.clearConnection()
        precondition(device.retainedThreadCount == 0 && device.credential == nil)

        for status in ["denied", "unsupported", "failed"] {
            let older = FakePhone()
            let restored = Device(connectPhone: { _ in older })
            restored.credential = try credential()
            restored.showDestination(.agents)
            older.handler = { request in
                request.action == "work" ? ResultPage(status: status) : homeResult("legacy")
            }
            await restored.reconnect()
            precondition(restored.online && restored.destination == .home && restored.home?.cards.first?.session == "legacy")
            precondition(older.requests.map(\.action) == ["work", "read"])
            restored.showDestination(.plan)
            older.handler = { _ in ResultPage(status: "denied") }
            await restored.reconnect()
            precondition(!restored.online)
        }

        let single = Device()
        let denied = FakePhone()
        single.credential = Credential(identity: try Identity.generate(), address: "synthetic-address", mode: .live)
        single.session.phone = denied
        single.online = true
        denied.handler = { _ in ResultPage(status: "denied") }
        await single.update()
        precondition(!single.online && !single.recovering && single.error.contains("denied access"))

        let stalled = FakePhone()
        let manual = FakePhone()
        let delay = Clock()
        var created = 0
        let preempted = Device(connectPhone: { _ in
            created += 1
            return manual
        }, recoverySleep: { try await delay.sleep($0) })
        preempted.credential = try credential()
        preempted.session.phone = stalled
        preempted.online = true
        stalled.handler = { _ in throw PilotError.emptyResponse }
        manual.handler = { _ in homeResult("manual restored") }
        await preempted.update()
        await waitFor { delay.durations.count == 1 }
        await preempted.reconnect()
        precondition(created == 1 && preempted.online && !preempted.recovering && manual.homeReads.count == 1)

        // Search must authenticate the replacement even when Home is hidden.
        for denied in [false, true] {
            let dropped = FakePhone()
            let recovered = FakePhone()
            let timer = Clock()
            let search = Device(connectPhone: { _ in recovered }, recoverySleep: { try await timer.sleep($0) })
            search.credential = try credential()
            search.session.phone = dropped
            search.online = true
            search.openSearch()
            let searchID = search.searchID
            dropped.handler = { _ in throw TailcatError.closed }
            recovered.handler = { request in
                precondition(request.action == "read")
                if denied { return ResultPage(status: "denied") }
                if timer.durations.reduce(.zero, +) < .seconds(5) { throw TailcatError.closed }
                return homeResult("ready")
            }
            do {
                _ = try await search.mobileRead(Request(action: "search", text: "fixture"))
                preconditionFailure("Expected the initial connection to drop")
            } catch TailcatError.closed {}
            for attempt in 1...(denied ? 1 : 3) {
                await waitFor { timer.durations.count == attempt }
                timer.tick()
            }
            await waitFor { !search.recovering }
            precondition(search.online == !denied && recovered.requests.count == (denied ? 1 : 3))
            if denied { precondition(search.error.contains("denied")) }
            else { precondition(search.searchID == searchID) }
        }

        let permanent = FakePhone()
        let nextDelay = Clock()
        var count = 0
        let failing = Device(connectPhone: { _ in
            count += 1
            return permanent
        }, recoverySleep: { try await nextDelay.sleep($0) })
        permanent.handler = { _ in throw TailcatError.timeout }
        failing.credential = try credential()
        failing.session.phone = permanent
        failing.online = true
        await failing.update()
        for attempt in 1...3 {
            await waitFor { nextDelay.durations.count == attempt }
            nextDelay.tick()
        }
        await waitFor { !failing.recovering }
        precondition(!failing.online && count == 3 && permanent.requests.allSatisfy { $0.action == "read" })

        let late = FakePhone()
        var result: CheckedContinuation<ResultPage, Never>?
        late.handler = { _ in await withCheckedContinuation { result = $0 } }
        failing.session.phone = late
        failing.online = true
        failing.selectThread("old")
        let stale = Task { await failing.update() }
        await waitFor { result != nil }
        failing.clearConnection()
        failing.credential = try credential()
        failing.session.phone = manual
        failing.online = true
        failing.selectThread("replacement")
        failing.session.draft = "Draft for replacement"
        result?.resume(returning: threadResult("old"))
        await stale.value
        precondition(failing.threadID == "replacement" && failing.session.page == nil)
        precondition(failing.retainedThreadCount == 0 && failing.session.draft == "Draft for replacement")
    }

    @MainActor private static func checkSessionDetailsRecovery() async throws {
        let id = "details-fixture"
        let result = ResultPage(explore: #"{"items":[]}"#, status: "ok")
        func fixture() throws -> (Device, FakePhone, FakePhone, Clock) {
            let first = FakePhone()
            first.handler = { _ in throw TailcatError.closed }
            let replacement = FakePhone()
            let clock = Clock()
            let device = Device(connectPhone: { _ in replacement }, recoverySleep: { try await clock.sleep($0) })
            device.credential = try credential()
            device.session.phone = first
            device.online = true
            device.selectThread(id)
            return (device, first, replacement, clock)
        }

        let activity = Request(action: "explore", session: id, text: "activity")
        do {
            let (device, first, replacement, clock) = try fixture()
            let page = threadResult(id)
            var done = page
            done.completion = SessionCompletion(generation: "done", done: true, family: nil)
            try device.session.apply(page, mode: .home)
            device.session.pending = PendingWrite(request: Request(action: "reply", id: "in-flight", session: id), target: WriteTarget(page))
            replacement.handler = { request in
                switch request.action {
                case "receipt": return ResultPage(status: "unknown")
                case "read": return done
                default: return result
                }
            }
            let read = Task { try await device.mobileRead(activity) }
            await waitFor { clock.durations.count == 1 }
            clock.tick()
            let restored = try await read.value
            let nextPoll = try await device.mobileRead(activity)
            precondition(restored.explore == result.explore && nextPoll.explore == result.explore)
            precondition(first.requests.map(\.action) == ["explore"] && clock.durations.count == 1)
            precondition(replacement.requests.map(\.action) == ["receipt", "read", "explore", "explore"],
                         "Activity must resume after a single retry without replaying the pending reply")
            precondition(first.requests.first?.includeDone == nil &&
                         replacement.requests.filter { $0.action == "explore" }.map(\.includeDone) == [true, true],
                         "The retry must include Done after the replacement connection reports completion")
        }

        do {
            let (device, _, replacement, clock) = try fixture()
            let held = HeldRead()
            replacement.handler = { request in request.action == "read" ? await held.read() : result }
            var cancellations = 0
            func readUntilCancelled() async throws {
                do { _ = try await device.mobileRead(activity); preconditionFailure("Expected cancellation") }
                catch is CancellationError { cancellations += 1 }
            }
            let original = Task { try await readUntilCancelled() }
            await waitFor { clock.durations.count == 1 }
            clock.tick()
            await waitFor { held.waiting }
            var joiningStarted = false
            let joining = Task {
                joiningStarted = true
                try await readUntilCancelled()
            }
            await waitFor { joiningStarted }
            original.cancel()
            joining.cancel()
            await waitFor { cancellations == 2 }
            try await original.value
            try await joining.value
            precondition(device.recovering && held.waiting && !replacement.closed,
                         "Cancelled views must settle before the shared reconnect is released")
            held.release(threadResult(id))
            await waitFor { !device.recovering }
            precondition(device.online && device.session.phone === replacement && replacement.requests.map(\.action) == ["read"])
        }

        do {
            let (device, _, replacement, clock) = try fixture()
            replacement.handler = { request in
                if request.action == "read" { return threadResult(id) }
                throw TailcatError.timeout
            }
            let preview = Request(action: "explore", session: id, text: "preview", generation: "fixture-file")
            let read = Task { try await device.mobileRead(preview) }
            await waitFor { clock.durations.count == 1 }
            clock.tick()
            do { _ = try await read.value; preconditionFailure("Expected the retry to fail") }
            catch TailcatError.timeout {}
            precondition(!device.recovering && clock.durations.count == 1)
            precondition(replacement.requests.map(\.action) == ["read", "explore"] && replacement.requests.last?.generation == "fixture-file")
        }

        do {
            let (device, first, replacement, clock) = try fixture()
            let held = HeldRead()
            first.handler = { request in
                if request.action == "read" { throw TailcatError.closed }
                return await held.read()
            }
            replacement.handler = { $0.action == "read" ? threadResult(id) : result }
            let read = Task { try await device.mobileRead(activity) }
            await waitFor { held.waiting }
            await device.update()
            await waitFor { clock.durations.count == 1 }
            clock.tick()
            await waitFor { !device.recovering }
            held.release(ResultPage(explore: "obsolete", status: "ok"))
            let restored = try await read.value
            precondition(restored.explore == result.explore && replacement.requests.map(\.action) == ["read", "explore"])
        }

        for interruption in ["view", "background", "forget", "denied", "cancelled"] {
            let (device, _, replacement, clock) = try fixture()
            replacement.handler = { _ in interruption == "denied" ? ResultPage(status: "denied") : threadResult(id) }
            let read = Task { try await device.mobileRead(activity, current: { device.destination == .home }) }
            await waitFor { clock.durations.count == 1 }
            switch interruption {
            case "view": device.showDestination(.plan)
            case "background": device.sceneChanged(.background)
            case "forget": device.clearConnection()
            case "cancelled": read.cancel()
            default: break
            }
            clock.tick()
            let dropped = try? await read.value
            precondition(dropped == nil && replacement.requests.allSatisfy { $0.action == "read" },
                         "An interrupted or revoked view must not send the retry")
        }

        let (device, _, replacement, clock) = try fixture()
        let held = HeldRead()
        replacement.handler = { request in request.action == "read" ? threadResult(id) : await held.read() }
        let read = Task { try await device.mobileRead(activity) }
        await waitFor { clock.durations.count == 1 }
        clock.tick()
        await waitFor { held.waiting }
        device.selectThread("different-session")
        held.release(result)
        let dropped = try? await read.value
        precondition(dropped == nil && device.threadID == "different-session", "A late retry must not reach the old view")
    }

    private static func checkAgentActivity() {
        let now = Date(timeIntervalSince1970: 10_000)
        let week = Date(timeIntervalSince1970: 1_000)...now
        func group(_ state: String, _ outcome: String? = nil, at: Double = 2_000_000,
                   linked: Bool = true, detail: String? = nil, needsYou: Bool? = nil) -> WorkAgent.Activity {
            let history = outcome.map { [WorkAgent.Attempt(id: "attempt", state: $0, trigger: "manual",
                                                          at: at, session: nil, linked: linked)] }
            let row = WorkAgent(id: "agent", title: "Report", state: state, detail: detail, project: nil,
                                model: nil, session: nil, generation: nil, scheduled: nil, linked: linked, attempts: history, needsYou: needsYou)
            if needsYou == nil { precondition(row.activityDetail == detail) }
            return row.activity(thisWeek: week)
        }
        precondition(group("busy", "handed_off") == .running)
        precondition(group("busy", "handed_off", detail: "Waiting for you", needsYou: true) == .needsYou)
        precondition(group("busy", "handed_off", detail: "Waiting for you") == .needsYou)
        precondition(group("busy", "handed_off", detail: "Review on Mac", needsYou: true) == .needsYou)
        precondition(group("ready", "completed", detail: "Waiting for you", needsYou: false) == .ran)
        precondition(group("ready", "completed", detail: "Waiting for you") == .ran)
        precondition(group("ready", "completed", needsYou: true) == .needsYou)
        precondition(group("needsReview", "completed") == .needsYou)
        precondition(group("ready", "failed") == .needsYou)
        precondition(group("ready", "interrupted") == .needsYou)
        precondition(group("ready", "completed", at: 1_000_000) == .ran)
        precondition(group("ready", "handed_off") == .ran)
        precondition(group("ready", "completed", at: 999_999) == .idle)
        precondition(group("ready", "completed", at: 10_000_001) == .idle)
        precondition(group("ready", "filtered") == .idle && group("ready", "quiet") == .idle)
        precondition(group("ready", "completed", linked: false) == .idle)
        precondition(group("reference") == .idle)
    }

    @MainActor private static func checkPins() async throws {
        let json = #"""
            {"status":"ok","projects":[],"models":[],"permissions":"Auto","revision":"models","pinnedOnly":true,
             "cards":[{"session":"child","title":"Child","folder":"Orbit","section":"Working","detail":"",
                       "parent":"parent","parentTitle":"Parent","pinned":true,
                       "pin":{"generation":"pin-revision","pinned":true}}]}
            """#
        var result = try JSONDecoder().decode(ResultPage.self, from: Data(json.utf8))
        let filtered = try HomePage(result)
        let card = filtered.cards[0]
        let request = card.pin!.request(session: card.session)
        let fields = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as! [String: Any]
        precondition(Set(fields.keys) == ["action", "session", "pinned", "generation"])
        precondition(fields["action"] as? String == "pin" && fields["pinned"] as? Bool == false)
        precondition(fields["generation"] as? String == "pin-revision")
        precondition(filtered.pinnedOnly && filtered.stacks().count == 1 && filtered.stacks()[0].primary == nil)
        precondition(filtered.stacks()[0].children.map(\.id) == [card.id])

        let device = Device()
        device.applyHome(filtered)
        let draft = device.startDraft!
        draft.message.text = "Keep my draft"

        // A legacy Home response has no filter capability or write affordance.
        result.pinnedOnly = nil
        result.cards?[0].pin = nil
        let legacyCard = result.cards![0]
        result.cards?.append(legacyCard)
        let legacy = try HomePage(result)
        device.applyHome(legacy)
        precondition(legacy.pinFilter == nil && legacy.cards.count == 1 && legacy.cards[0].pin == nil)
        precondition(device.startDraft === draft && draft.message.text == "Keep my draft")
        await device.setPin(card)
        precondition(device.home == legacy && device.startDraft === draft, "An offline tap must leave Home and drafts alone")
    }

    @MainActor private static func checkThemes() throws {
        let device = Device()
        func resolved(_ choice: String = "") -> MobileTheme {
            .resolve(override: choice, mac: device.session.macTheme)
        }
        let choices = MobileTheme.builtIns
        precondition(choices.count == 16 && Set(choices.map(\.id)).count == choices.count)
        precondition(choices.allSatisfy { !$0.id.isEmpty && $0.label?.isEmpty == false },
                     "Only Follow Mac uses the empty selection, and every built-in theme needs a display label")
        precondition(resolved().id == "default", "Follow Mac must work before pairing")
        for theme in choices { precondition(resolved(theme.id) == theme) }

        let home = ResultPage(status: "ok", cards: [], projects: [], models: [], permissions: "Auto",
                              revision: "1", theme: MobileTheme(id: "light"))
        device.applyHome(try HomePage(home))
        precondition(resolved().scheme == .light && resolved().colors?["canvas"] == 0xffffffff)
        for theme in choices { precondition(resolved(theme.id) == theme) }
        let page = ResultPage(status: "ok", session: "one", title: "Test", folder: "/tmp",
                              messages: [], roles: [], theme: MobileTheme(id: "nord"))
        try device.session.apply(page, mode: .home, requestedSession: "one")
        precondition(resolved("light").id == "light" && resolved().id == "nord")
        precondition(resolved("removed") == resolved())

        // These labels just clear 4.5:1 on the canvas, before the footer changes it.
        let customFooters = [
            MobileTheme(id: "file", light: true, colors: ["canvas": 0xffffffff, "secondary": 0x767676ff]),
            MobileTheme(id: "file", light: false, colors: ["canvas": 0x000000ff, "secondary": 0x757575ff]),
            MobileTheme(id: "file", light: true, colors: ["canvas": 0xbebebeff, "secondary": 0x0000ffff])
        ]
        for theme in customFooters {
            precondition(theme.footer != theme.canvas)
            precondition(theme.footerLabel(selected: false) == (theme.light == true ? Color.black : Color.white))
        }
        let readable = MobileTheme(id: "file", light: true, colors: ["canvas": 0xffffffff, "secondary": 0x333355ff])
        precondition(readable.footerLabel(selected: false) == readable.secondary)
        let translucent = MobileTheme(id: "file", light: true, colors: ["canvas": 0x0000001a, "secondary": 0x000000ff])
        let footer = translucent.footer.resolve(in: EnvironmentValues())
        precondition(footer.opacity == 1 && footer.red > 0.8)
        precondition(translucent.footerLabel(selected: false) == translucent.secondary)

        let custom = MobileTheme(id: "file", light: false, colors: MobileTheme.builtIns[0].colors)
        device.session.macTheme = custom
        precondition(resolved() == custom)
        device.session.macTheme = MobileTheme(id: "unknown")
        precondition(resolved().id == "default")
        let legacy = try JSONDecoder().decode(ResultPage.self, from: Data(#"{"status":"ok"}"#.utf8))
        try device.session.apply(legacy, mode: .pilot)
        precondition(resolved().colors?["canvas"] == 0x181818ff && resolved().colors?["accent"] == 0x339cffff)
        precondition(resolved("light").scheme == .light, "Test pairings can still use the iPhone’s theme preference")
    }

    @MainActor private static func checkTickets() throws {
        let json = #"""
        {"status":"ok","tickets":{"total":1,"done":0,"working":true,"items":[{"id":"APP-17","workspace":"sample","state":"started"}]},
         "cards":[{"session":"main","title":"Example","folder":"Demo","section":"Working","detail":"","pinned":false,
         "tickets":{"total":2,"done":0,"working":true,"items":[{"id":"APP-17","workspace":"sample","state":"started"},{"id":"APP-18","workspace":"sample"}]}},
         {"session":"old","title":"Older Mac","folder":"Demo","section":"Working","detail":"","pinned":false}]}
        """#
        let result = try JSONDecoder().decode(ResultPage.self, from: Data(json.utf8))
        let card = result.cards![0]
        precondition(result.cards![1].tickets == nil)
        precondition(result.tickets?.items.first == card.tickets?.items.first)
        precondition(card.tickets?.items.compactMap { $0.destination?.absoluteString } ==
                     ["https://linear.app/sample/issue/APP-17", "https://linear.app/sample/issue/APP-18"])
        precondition(card.matches("app-18", parentTitle: nil, draftStatus: nil))
        precondition(MobileTicket(id: "APP-1", workspace: "../other", state: nil).destination == nil)
        precondition(MobileTicket(id: "APP-1?x", workspace: "sample", state: nil).destination == nil)
    }

    private static func checkHomeSwipe() {
        let open = SessionCompletion(generation: "open", done: false, family: .init(generation: "family", sideCount: 1))
        let done = SessionCompletion(generation: "done", done: true, family: nil)
        for sign: CGFloat in [-1, 1] {
            let short = CGSize(width: sign * 32, height: 5)
            let full = CGSize(width: sign * 120, height: 12)
            let diagonal = CGSize(width: sign * 120, height: 95)
            precondition(HomeSwipe(start: full, completion: nil) == nil)
            precondition(HomeSwipe(start: full, completion: done) == nil)
            let swipe = HomeSwipe(start: short, completion: open)!
            precondition(swipe.completes(full, generation: "open"))
            precondition(!swipe.completes(short, generation: "open"), "Pulling back cancels completion")
            precondition(!swipe.completes(diagonal, generation: "open"))
            precondition(!swipe.completes(full, generation: "changed"))
            precondition(HomeSwipe(start: CGSize(width: 3, height: 20), completion: open) == nil)
        }
    }

    private static func checkHomeCardClock() {
        let start = Calendar.current.startOfDay(for: Date()).addingTimeInterval(12 * 3600)
        let clock = HomeCardClock(activity: start)
        func at(_ minutes: Double) -> Date { start.addingTimeInterval(minutes * 60) }
        precondition([-1, 0, 1, 15, 30, 60, 80, 180].map { clock.fill(at: at($0)) }
                     == [0.24, 0.24, 0.23, 0.14, 0.09, 0.05, 0.04, 0.04])
        precondition([0, 1, 59, 60, 180, 900].map { clock.label(at: at($0)) }
                     == ["Just now", "1m ago", "59m ago", "1h ago", "3h ago", "Yesterday"])
        // The first entry paints immediately. Only visible changes schedule another render.
        for part in [HomeCardClock.Part.fill, .label, .band] {
            precondition(Array(clock.dates(from: start, part: part, visible: false)) == [start])
        }
        precondition(Array(clock.dates(from: start, part: .band, visible: true)) == [start, at(60)])
        let fills = clock.dates(from: start, part: .fill, visible: true).map { clock.fill(at: $0) }
        precondition(fills.count == 21 && Set(fills).count == 21 && fills.last == 0.04)
        precondition(Array(clock.dates(from: at(80), part: .fill, visible: true)) == [at(80)])
        precondition(Array(clock.dates(from: at(3000), part: .label, visible: true)) == [at(3000)])

        func row(_ name: String, _ minutes: Double, unread: Bool = false) -> HomeCard {
            HomeCard(session: name, title: name, folder: "Demo", section: "Recent · Idle", detail: "", pinned: true,
                     group: nil, parent: nil, parentTitle: nil, sideSession: nil, differentFolder: nil,
                     unseen: unread, activeAt: at(minutes).timeIntervalSince1970 * 1000)
        }
        let parent = row("parent", 30)
        let side = row("side", 10, unread: true)
        let family = HomeStack(id: parent.id, primary: parent, children: [side, row("older", 2, unread: true)], section: parent.section)
        precondition(family.unread && family.activity == at(10) && family.pinned)
        let read = HomeStack(id: parent.id, primary: parent, children: [row("side", 10)], section: parent.section)
        precondition(!read.unread && read.activity == at(30) && read.pinned)
    }

    @MainActor private static func checkHomeCardPalettes() throws {
        func family(in section: String, pin: HomePin? = nil) throws -> HomeStack {
            let parent = HomeCard(session: "family", title: "Pinned parent", folder: "Orbit", section: section,
                                  detail: "", pinned: true, group: nil, parent: nil, parentTitle: nil,
                                  sideSession: nil, differentFolder: nil, pin: pin)
            let children = (1...24).map {
                HomeCard(session: "child-\($0)", title: "Side session \($0)", folder: "Orbit", section: "Recent · Idle",
                         detail: "", pinned: true, group: nil, parent: parent.session, parentTitle: parent.title,
                         sideSession: true, differentFolder: nil)
            }
            let page = try HomePage(ResultPage(status: "ok", cards: [parent] + children, projects: [], models: [],
                                               permissions: "Auto", revision: "1"))
            return page.stacks()[0]
        }

        let working = try family(in: "Working")
        let idle = try family(in: "Recent · Idle")
        precondition(idle.id == working.id && idle.section != working.section && idle.children.count == 24)
        let previous = try family(in: "Previous work")
        precondition(idle.id == previous.id && idle.location != previous.location)

        func content(_ stack: HomeStack, _ theme: MobileTheme, expanded: Bool, width: CGFloat = 340) -> some View {
            let wrongTheme = MobileTheme.resolve(override: theme.scheme == .light ? "default" : "light", mac: nil)
            return HomeFamilyCard(stack: stack, theme: theme, selection: .constant(expanded ? .all : nil), showToggle: true,
                                  openDisabled: false, draftStatus: { _ in nil },
                                  open: { _ in }, setPin: { _ in }, setCompletion: { _, _, _ in }, swipeToDone: true)
                .frame(width: width)
                .environment(\.orbitTheme, wrongTheme)
                .environment(\.colorScheme, wrongTheme.scheme)
                .foregroundStyle(Color(red: 1, green: 0, blue: 1))
        }
        let dark = MobileTheme.resolve(override: "", mac: MobileTheme(id: "default"))
        let light = MobileTheme.resolve(override: "light", mac: dark)
        let renderer = ImageRenderer(content: content(working, dark, expanded: false))
        renderer.scale = 2
        func render(_ stack: HomeStack, _ theme: MobileTheme, expanded: Bool = false, width: CGFloat = 340) -> NSBitmapImageRep {
            renderer.content = content(stack, theme, expanded: expanded, width: width)
            guard let image = renderer.cgImage, image.bitsPerComponent == 8 else {
                preconditionFailure("Could not render the Home family as 8-bit RGB")
            }
            return NSBitmapImageRep(cgImage: image)
        }

        func pixel(_ image: NSBitmapImageRep, _ x: Int, _ y: Int) -> (red: Int, green: Int, blue: Int) {
            var channels = [Int](repeating: 0, count: image.samplesPerPixel)
            image.getPixel(&channels, atX: x, y: y)
            let red = image.bitmapFormat.contains(.alphaFirst) ? 1 : 0
            return (channels[red], channels[red + 1], channels[red + 2])
        }

        let darkWorkingHeader = pixel(render(working, dark), 440, 30)
        precondition(darkWorkingHeader.blue > darkWorkingHeader.green + 8,
                     "Working in the Mac's dark theme should have a blue header")
        let lightWorking = render(working, light)
        let moved = render(idle, light)
        let withPin = try family(in: "Working", pin: HomePin(generation: "pin", pinned: true, group: nil))
        let withPinImage = render(withPin, light)
        precondition(pixel(withPinImage, 660, 34) == pixel(withPinImage, 440, 34),
                     "The working tint reaches behind the pin target")
        let workingHeader = pixel(lightWorking, 440, 30)
        let idleHeader = pixel(moved, 440, 30)
        precondition(workingHeader.blue > workingHeader.green + 10 && workingHeader.red > 210,
                     "Working in the light theme should have a light blue header")
        precondition(idleHeader == (255, 255, 255), "A viewed result clears the title tint")
        var result = idle.primary!
        result.unseen = true
        result.activeAt = Date.now.timeIntervalSince1970 * 1000
        let unread = HomeStack(id: idle.id, primary: result, children: [], section: idle.section)
        let fresh = render(unread, light)
        let green = pixel(fresh, 440, 30)
        precondition(green.green > green.red + 10 && green.green > green.blue + 7 && green.red > 210 &&
                     green == pixel(fresh, 440, fresh.pixelsHigh - 40), "Unread tint fills both header and body")
        result.activeAt! -= 90 * 60_000
        let faded = render(HomeStack(id: idle.id, primary: result, children: [], section: idle.section), light)
        let faint = pixel(faded, 440, 30)
        precondition(faint.red > green.red && faint.green > faint.red, "Old unread cards keep a faint fill")
        var stale = working.primary!
        stale.activeAt = result.activeAt
        let quiet = render(HomeStack(id: working.id, primary: stale, children: [], section: working.section), light)
        precondition(pixel(quiet, 440, 30) == idleHeader, "Working loses its title tint after the first hour")
        precondition(pixel(lightWorking, 440, lightWorking.pixelsHigh - 40) == (255, 255, 255) &&
                     pixel(moved, 440, moved.pixelsHigh - 40) == (255, 255, 255),
                     "The card surface should stay white across a light-theme lane change")

        // Both renders keep the same theme ID, light appearance and collapsed state.
        var file = MobileTheme(id: "file", light: true, colors: light.colors)
        file.colors?["surface"] = 0xffe4c0ff
        let beforeEdit = render(idle, .resolve(override: "", mac: file))
        file.colors?["surface"] = 0xf4ffe4ff
        file.colors?["primary"] = 0x500080ff
        file.colors?["secondary"] = 0x007040ff
        let editedTheme = MobileTheme.resolve(override: "", mac: file)
        let afterEdit = render(idle, editedTheme)
        let fileUnread = render(unread, editedTheme)
        precondition(pixel(fileUnread, 440, 30) == green, "A custom theme uses its own Recent and canvas colors")
        precondition(dark.cardInk(dark.primary, unread: true).resolve(in: EnvironmentValues()).red >
                     dark.primary.resolve(in: EnvironmentValues()).red)
        precondition(light.cardInk(light.primary, unread: true) == light.primary)
        let fileHeader = pixel(afterEdit, 440, 30)
        precondition(beforeEdit.pixelsHigh == afterEdit.pixelsHigh &&
                     pixel(beforeEdit, 440, 30) == (255, 228, 192) &&
                     pixel(beforeEdit, 440, beforeEdit.pixelsHigh - 40) == (255, 228, 192) &&
                     fileHeader == (244, 255, 228) && fileHeader == pixel(afterEdit, 440, afterEdit.pixelsHigh - 40),
                     "Editing a file theme updates both surfaces of the collapsed card without a lane tint")

        func contains(_ image: NSBitmapImageRep, _ rgb: (Int, Int, Int), x: Range<Int>, y: Range<Int>) -> Bool {
            y.contains { row in
                x.contains { column in
                    let sample = pixel(image, column, row)
                    return abs(sample.red - rgb.0) < 8
                        && abs(sample.green - rgb.1) < 8
                        && abs(sample.blue - rgb.2) < 8
                }
            }
        }

        let primary = (80, 0, 128)
        let secondary = (0, 112, 64)
        let summary = (afterEdit.pixelsHigh - 84)..<(afterEdit.pixelsHigh - 4)
        // The compact activity controls now share the footer with the folder, at its trailing edge.
        precondition(contains(afterEdit, secondary, x: 28..<120, y: summary), "The folder uses the new secondary color")
        precondition(contains(afterEdit, primary, x: 584..<616, y: summary), "The side-session count uses the new primary color")
        precondition(contains(afterEdit, primary, x: 530..<574, y: summary), "The stack icon uses the new primary color")
        precondition(contains(afterEdit, secondary, x: 620..<656, y: summary), "The collapsed chevron uses the new secondary color")

        // A ticket must not pull the project toward the center of a standalone card.
        var linked = idle.primary!
        linked.tickets = MobileTickets(items: [MobileTicket(id: "APP-17", workspace: "sample", state: "started")],
                                       total: 1, done: 0, working: true)
        for children in [[], idle.children] {
            let stack = HomeStack(id: idle.id, primary: linked, children: children, section: idle.section)
            let image = render(stack, editedTheme)
            precondition(image.pixelsHigh == afterEdit.pixelsHigh, "Short metadata and actions fit on one row")
            precondition(contains(image, secondary, x: 28..<60, y: summary), "Project stays at the leading inset")
            precondition(contains(image, secondary, x: 600..<650, y: summary), "Ticket arrow stays at the trailing inset")

            let narrow = render(stack, editedTheme, width: 200)
            precondition(contains(narrow, secondary, x: 28..<60, y: summary), "Project keeps its inset on narrow cards")
            precondition(contains(narrow, secondary, x: 320..<370, y: summary), "Ticket stays beside the project")
            if !children.isEmpty {
                precondition(narrow.pixelsHigh > image.pixelsHigh, "Side controls get a separate row when space runs out")
                precondition(contains(narrow, primary, x: 250..<340, y: (narrow.pixelsHigh - 80)..<narrow.pixelsHigh),
                             "The disclosure remains visible below the ticket")
            }
        }

        let foldedPin = HomeFamilyCard(stack: idle, theme: editedTheme, selection: .constant(.all), showToggle: true,
                                       openDisabled: false, draftStatus: { _ in nil }, open: { _ in }, compactPin: true)
        let foldedHeight = ImageRenderer(content: foldedPin.frame(width: 340)).cgImage!.height
        precondition(foldedHeight * 2 < afterEdit.pixelsHigh, "A read pin folds even an expanded family")
        let expanded = render(idle, editedTheme, expanded: true)
        precondition(expanded.pixelsHigh > afterEdit.pixelsHigh, "Showing side sessions grows the card")
        let backToDark = render(idle, .resolve(override: dark.id, mac: file), expanded: true)
        precondition(backToDark.pixelsHigh == expanded.pixelsHigh &&
                     pixel(backToDark, 440, backToDark.pixelsHigh - 40) == (33, 33, 33),
                     "The expanded card should keep its size when returning to dark")
        precondition(contains(expanded, secondary, x: 620..<656, y: summary), "The expanded chevron uses the current secondary color")
        for band in [0..<80, (expanded.pixelsHigh - 86)..<expanded.pixelsHigh] {
            precondition(contains(expanded, primary, x: 30..<250, y: band), "Title uses the current primary color")
            precondition(contains(expanded, primary, x: 620..<656, y: band), "Pin uses the current primary color")
            precondition(!contains(expanded, secondary, x: 620..<656, y: band), "Only the disclosure has a chevron")
        }
    }

    private static func checkHomeStacks() throws {
        var result = try JSONDecoder().decode(ResultPage.self, from: Data("""
            {
              "status": "ok", "projects": [], "models": [], "permissions": "Auto", "revision": "v1",
              "cards": [
                {"session":"review","parent":"parent","parentTitle":"Release","group":"Named","sideSession":true,"title":"Review auth","folder":"Orbit","section":"Needs you","detail":"Approval","pinned":true},
                {"session":"working","parent":"parent","parentTitle":"Release","group":"Named","sideSession":true,"differentFolder":true,"title":"Review errors","folder":"Worktree","section":"Working","detail":"","pinned":true},
                {"session":"named","title":"Release","group":"Named","folder":"Orbit","section":"Working","detail":"","pinned":false},
                {"session":"unavailable","title":"Review docs","sideSession":true,"folder":"Orbit","section":"Working","detail":"","pinned":false},
                {"session":"other-child","parent":"other-parent","parentTitle":"Release","group":"Named","title":"Review tests","folder":"Orbit","section":"Working","detail":"","pinned":false},
                {"session":"parent","title":"Release","group":"Named","folder":"Orbit","section":"Recent · Idle","detail":"","pinned":false}
              ]
            }
            """.utf8))
        let page = try HomePage(result)
        let stacks = page.stacks()
        precondition(stacks.map(\.primary?.session) == ["parent", "named", "unavailable", nil])
        let family = stacks[0]
        for button in SideFilter.allCases {
            let opened = button.toggled(from: nil)
            precondition(opened == button && button.isExpanded(opened))
            precondition(button.toggled(from: opened) == nil)
            precondition(SideFilter.all.isExpanded(opened) && SideFilter.all.toggled(from: opened) == nil)
        }
        precondition(SideFilter.working.toggled(from: .recent) == .working)
        precondition(SideFilter.recent.toggled(from: .all) == .recent)
        precondition(family.section == "Needs you" && family.review?.session == "review")
        precondition(family.count(.all) == 2 && family.count(.needsYou) == 0, "A lone request has a direct shortcut")
        precondition(family.rows(.working).map(\.session) == ["working"])
        precondition(family.childDraftStatuses({ _ in .draft }, excluding: .all).isEmpty)
        precondition(family.childDraftStatuses({ $0.session == "working" ? .draft : .checkDelivery }, excluding: .working) == [.checkDelivery])
        var recent = HomeCard(session: "recent", title: "Recent output", folder: "Orbit", section: "Recent · Idle",
                              detail: "", pinned: false, group: nil, parent: "parent", parentTitle: nil,
                              sideSession: true, differentFolder: nil)
        precondition(family.count(.recent) == 0 && recent.unseen == nil && recent.hostName == nil)
        precondition(recent.sessionMark == nil)
        for (provider, name) in [("claude", "Claude"), ("codex", "Codex"), ("gemini", "Gemini"), ("openrouter", "OpenRouter")] {
            recent.provider = provider
            precondition(recent.sessionMark?.asset == "host-\(provider)" && recent.sessionMark?.label == name)
            precondition(recent.matches(name, parentTitle: nil, draftStatus: nil))
        }
        recent.startedByManagedAgent = true
        precondition(recent.sessionMark?.asset == "Vortex" && recent.sessionMark?.label == "Managed by Orbit, OpenRouter")
        recent.startedByManagedAgent = nil
        recent.unseen = true
        recent.provider = "codex"
        let mixed = HomeStack(id: family.id, primary: family.primary, children: family.children + [recent], section: family.section)
        precondition(mixed.rows(.recent).map(\.id) == [recent.id] && recent.hostName == "Codex")
        let waitingParent = HomeCard(session: "parent", title: "Parent", folder: "Orbit", section: "Needs you",
                                     detail: "Approval", pinned: false, group: nil, parent: nil, parentTitle: nil,
                                     sideSession: nil, differentFolder: nil)
        let tied = HomeStack(id: family.id, primary: waitingParent, children: family.children, section: "Needs you")
        precondition(tied.review?.id == waitingParent.id && tied.count(.needsYou) == 1)
        let question = HomeCard(session: "question", title: "Question", folder: "Orbit", section: "Needs you",
                                detail: "Question", pinned: false, group: nil, parent: "parent", parentTitle: nil,
                                sideSession: true, differentFolder: nil)
        let several = HomeStack(id: family.id, primary: family.primary, children: [question] + family.children, section: "Needs you")
        precondition(several.review?.session == "review" && several.count(.needsYou) == 2)
        precondition(several.rows(.needsYou).map(\.session) == ["question", "review"])
        var lower = waitingParent
        var priority = family.children[0]
        lower.priorityRequest = false
        priority.priorityRequest = true
        let reordered = HomeStack(id: family.id, primary: lower, children: [priority], section: "Needs you")
        precondition(reordered.review?.id == priority.id, "Keep the Mac's priority across reordered rows")
        priority.priorityRequest = false
        let partial = HomeStack(id: family.id, primary: lower, children: [priority], section: "Needs you")
        precondition(partial.review == nil && partial.count(.needsYou) == 1, "Keep the filter if the priority row has not loaded")
        precondition(family.children.map(\.section) == ["Needs you", "Working"])
        precondition(stacks[1].children.isEmpty, "A named group and a matching title do not make a side session")
        precondition(stacks[2].primary?.sideSession == true && stacks[2].children.isEmpty)
        precondition(stacks[3].children.map(\.session) == ["other-child"])

        precondition(family.childDraftStatuses { $0.session == "review" ? .draft : .checkDelivery } == [.checkDelivery, .draft])
        precondition(family.childDraftStatuses { _ in .draft } == [.draft])
        precondition(family.childDraftStatuses { _ in nil }.isEmpty)
        precondition(family.children[0].folderLabel(relativeTo: family.primary?.folder) == nil)
        precondition(family.children[1].folderLabel(relativeTo: family.primary?.folder) == "Worktree")
        precondition(family.children[1].folderLabel(relativeTo: "Worktree") == "Worktree",
                     "Different folders can have the same display label")

        let search = page.stacks(query: "errors")
        precondition(search.map(\.primary?.session) == ["parent"])
        precondition(search[0].section == "Working" && search[0].children.map(\.session) == ["working"])
        precondition(page.stacks(query: "Release")[0].children.map(\.session) == ["review", "working"])

        result.cards?.removeLast()
        let offPage = try HomePage(result)
        let siblings = offPage.stacks()[0]
        precondition(siblings.primary == nil && siblings.id == family.id)
        precondition(siblings.children.map(\.id) == family.children.map(\.id), "Draft identity must survive a change in grouping")
        precondition(siblings.children.map { $0.folderLabel(relativeTo: nil) } == ["Orbit", "Worktree"])
        let offPageSearch = offPage.stacks(query: "Release")
        precondition(offPageSearch[0].primary == nil && offPageSearch[0].children.map(\.session) == ["review", "working"])
        precondition(offPageSearch.last?.children.map(\.session) == ["other-child"], "Only the parent ID joins siblings")
    }

    @MainActor private static func checkHomeLoading() async throws {
        func batch(_ ids: [String], digest: String? = "original", more: Bool = false, theme: String = "default",
                   prefix: String? = nil, matched: Bool? = nil, prefixMore: Bool? = nil, pinned: Bool? = nil,
                   revision: String = "options") throws -> HomePage {
            let cards = ids.map { id in
                HomeCard(session: id, title: id, folder: "Orbit", section: "Working", detail: "", pinned: false,
                         group: nil, parent: id == "child" ? "parent" : nil, parentTitle: nil,
                         sideSession: id == "child", differentFolder: nil)
            }
            return try HomePage(ResultPage(status: "ok", cards: cards, projects: [], models: [], permissions: "Auto",
                                           revision: revision, more: more, boardDigest: digest, prefixDigest: prefix,
                                           prefixUnchanged: matched, prefixMore: prefixMore, pinnedOnly: pinned,
                                           theme: MobileTheme(id: theme)))
        }

        let first = try batch(["child", "first"], more: true)
        let device = Device()
        device.applyHome(first)
        let draft = device.startDraft!
        draft.message.text = "Keep this draft while loading"
        let familyID = first.stacks()[0].id
        let loaded = try await first.loadingMore { offset in
            precondition(offset == 2)
            return try batch(["parent", "needle"], more: true)
        }
        device.applyHome(loaded)
        precondition(device.startDraft === draft && draft.message.text == "Keep this draft while loading")
        precondition(loaded.nextOffset == 4 && loaded.cards.map(\.session) == ["child", "first", "parent", "needle"])
        precondition(loaded.stacks(query: "needle").map(\.primary?.session) == ["needle"])
        let family = loaded.stacks(query: "parent")[0]
        precondition(family.id == familyID && family.primary?.session == "parent" && family.children.map(\.session) == ["child"])

        let same = try await batch(["child", "first"], more: true, theme: "light").restoring(loaded) { _ in
            preconditionFailure("An unchanged board must not reread loaded batches")
        }
        precondition(same.nextOffset == 4 && same.cards.map(\.id) == loaded.cards.map(\.id) && same.theme?.id == "light")

        let changed = try await batch(["new", "child"], digest: "changed", more: true).restoring(loaded) { offset in
            precondition(offset == 2)
            return try batch(["parent"], digest: "changed")
        }
        precondition(changed.nextOffset == nil && changed.cards.map(\.session) == ["new", "child", "parent"])
        precondition(changed.stacks().first(where: { $0.id == familyID })?.children.map(\.session) == ["child"])

        let replacement = try batch(["new", "child"], digest: "changed", more: true)
        do {
            _ = try await replacement.restoring(loaded) { _ in try batch(["parent"], digest: "changed again") }
            preconditionFailure("A refresh must not combine batches from different board revisions")
        } catch {}
        do {
            _ = try await replacement.restoring(loaded) { _ in throw CancellationError() }
            preconditionFailure("A canceled refresh must propagate cancellation")
        } catch is CancellationError {}

        var reads: [Int] = []
        let rebased = try await first.loadingMore { offset in
            reads.append(offset)
            return try offset == 0
                ? batch(["new", "child"], digest: "changed", more: true)
                : batch(["parent", "last"], digest: "changed")
        }
        precondition(reads == [2, 0, 2] && rebased.cards.map(\.session) == ["new", "child", "parent", "last"])

        let legacy = try await batch(["first", "second"], digest: nil, more: true).loadingMore { offset in
            precondition(offset == 2)
            return try batch(["second", "third"], digest: nil, more: true)
        }
        precondition(legacy.cards.map(\.session) == ["first", "second", "third"] && legacy.nextOffset == 4,
                     "Overlap must not repeat a card or move the next offset backward")
        let ended = try await legacy.loadingMore { offset in
            if offset == 0 { return try batch(["first", "second", "third"], digest: nil) }
            precondition(offset == 4)
            return try batch([], digest: nil, more: true)
        }
        precondition(ended.nextOffset == nil && ended.cards.map(\.id) == legacy.cards.map(\.id))
        _ = try await ended.loadingMore { _ in preconditionFailure("An empty batch ends the feed") }

        let expected = (0..<240).map { "synthetic-\($0)" }
        let sizes = [25, 31, 18, 35, 28, 44, 23, 36]
        var offsets = [0]
        for size in sizes { offsets.append(offsets.last! + size) }
        precondition(offsets.last == expected.count)
        let prior = try batch(expected, more: true, prefix: "loaded")
        let below = try await batch(Array(expected.prefix(25)), digest: "badge below", more: true, theme: "light",
                                    prefix: "first after refresh", matched: true, prefixMore: true,
                                    revision: "choices changed").restoring(prior) { _ in
            preconditionFailure("A matching 240-card prefix must not request another page")
        }
        precondition(below.cards.map(\.session) == expected && below.nextOffset == 240)
        precondition(below.prefix?.length == 240 && below.prefix?.digest == "loaded")
        let anchor = prior.cards[173].id
        precondition(below.cards[173].id == anchor)
        precondition(below.theme?.id == "light" && below.startOptions.revision == "choices changed")
        let continued = try await below.loadingMore { offset in
            precondition(offset == 240, "The retained prefix must use the latest board revision")
            return try batch(["loaded after the prefix"], digest: "badge below", prefix: "prefix-241")
        }
        precondition(continued.cards.count == 241 && continued.nextOffset == nil)
        let shrunken = try await batch(Array(expected.prefix(25)), digest: "shorter", more: true,
                                       prefix: "first after shrink", matched: true, prefixMore: false).restoring(prior) { _ in
            preconditionFailure("A matching prefix now at the end does not need a pagination request")
        }
        precondition(shrunken.cards.count == 240 && shrunken.nextOffset == nil)

        var reordered = expected
        reordered.remove(at: 100)
        reordered.insert("new", at: 2)
        reordered.swapAt(49, 80)
        var visits = 0
        HomePage.countCardID = { visits += 1 }
        defer { HomePage.countCardID = nil }
        func segment(_ number: Int, board: String = "reordered") throws -> HomePage {
            let end = offsets[number + 1]
            return try batch(Array(reordered[offsets[number]..<end]), digest: board, more: true, prefix: "prefix-\(end)")
        }
        reads = []
        let rebuilt = try await segment(0).restoring(prior) { offset in
            reads.append(offset)
            return try segment(offsets.firstIndex(of: offset)!)
        }
        precondition(rebuilt.cards.map(\.session) == reordered && rebuilt.prefix?.digest == "prefix-240")
        precondition(reads == Array(offsets.dropFirst().dropLast()) && visits == 240, "Refill visits one ID per card")
        var verifiedProgress: HomePage?
        do {
            _ = try await segment(0).restoring(prior, progress: { verifiedProgress = $0 }) { offset in
                try segment(offsets.firstIndex(of: offset)!, board: offset >= 74 ? "new revision" : "reordered")
            }
            preconditionFailure("An interleaved board change must reject the unverified batch")
        } catch HomePage.ReadError.boardChanged {}
        let partial = verifiedProgress!
        precondition(partial.nextOffset == 74 && partial.prefix?.digest == "prefix-74")
        let matchedPartial = try batch(Array(reordered.prefix(25)), digest: "new revision", more: true,
                                       prefix: "prefix-25", matched: true, prefixMore: true)
        reads = []
        let completed = try await matchedPartial.restoring(partial, through: 240) { offset in
            reads.append(offset)
            return try segment(offsets.firstIndex(of: offset)!, board: "new revision")
        }
        precondition(completed.cards.map(\.session) == reordered && reads.first == 74 && reads.count == 5)
        let pinned = try await batch(["pinned"], digest: "new revision", prefix: "pinned", matched: true,
                                     prefixMore: false, pinned: true).restoring(prior) { _ in
            preconditionFailure("Pin filters have independent prefixes")
        }
        precondition(pinned.pinnedOnly && pinned.cards.map(\.session) == ["pinned"])

        let olderMac = try batch(["first", "second"], digest: nil, more: true)
        let afterRemoval = try await olderMac.loadingMore { offset in
            precondition(offset == 0 || offset == 2)
            return try batch(offset == 0 ? ["second", "needle"] : [], digest: nil)
        }
        precondition(afterRemoval.stacks(query: "needle").first?.primary?.session == "needle")

        let verified = try await olderMac.restoring(loaded) { offset in
            precondition(offset == 1)
            return try batch(["second", "needle"], digest: nil)
        }
        precondition(verified.cards.map(\.session) == ["first", "second", "needle"] && verified.nextOffset == nil)
        do {
            _ = try await olderMac.restoring(loaded) { offset in
                precondition(offset == 1)
                return try batch(["needle", "last"], digest: nil)
            }
            preconditionFailure("A shifted boundary cannot be trusted as a complete legacy search")
        } catch {}

        do {
            _ = try await first.loadingMore { _ in throw PilotError.missingResponse }
            preconditionFailure("A failed load must surface the error for retry")
        } catch PilotError.missingResponse {}
        let retried = try await first.loadingMore { offset in
            precondition(offset == 2)
            return try batch(["parent"])
        }
        precondition(retried.nextOffset == nil && retried.cards.map(\.session) == ["child", "first", "parent"])
    }

    private static func checkPromptLayout() {
        func height(_ lines: Int, editing: Bool = true, available: CGFloat = 600) -> CGFloat {
            let measured = CGFloat(lines) * 22 + 2 * PromptLayout.inset
            return PromptLayout.height(editing: editing, measured: measured, lineHeight: 21.5,
                                       window: 844, available: available)
        }
        precondition(height(1) == 44)
        precondition(height(4) == 108)
        precondition(height(5) == 422, "Expand on the fifth visible line")
        precondition(height(50) == height(5), "Scroll longer prompts inside the same editor")
        precondition(height(50, editing: false) == height(1), "Dismissing a long draft returns the space to the conversation")
        precondition(height(50) == 422, "Refocusing the same draft expands it again")
        for lines in [4, 5] {
            let measured = CGFloat(lines) * 60 + 2 * PromptLayout.inset
            precondition(PromptLayout.height(editing: true, measured: measured, lineHeight: 60,
                                             window: 390, available: 300) == 195,
                         "Large type should not make the editor shrink at the fifth line")
        }
        precondition(height(5, available: 290) == 290, "Leave room for the keyboard and actions")
    }

    @MainActor private static func checkStartDraft(_ file: MobileAttachment) throws {
        let device = Device()
        let scratch = HomeProject(id: "scratch", label: "Scratch")
        let project = HomeProject(id: "orbit", label: "~/Projects/Orbit")
        let model = HomeModel(id: "model", label: "Sonnet", efforts: ["low", "high"], effort: "low")
        var board = ResultPage(status: "ok", attachments: true, cards: [], projects: [scratch, project],
                               models: [model], permissions: "Auto", revision: "v1")
        let original = try HomePage(board).startOptions
        var copilot = board
        copilot.models?[0].provider = "copilot"
        let linked = StartDraft(try HomePage(copilot).startOptions)
        linked.meeting = MeetingDraft(address: "orbit://meeting/test", generation: "current", title: "Meeting")
        linked.message.text = "Follow up"
        let linkedStart = linked.submission(revision: "v1")!
        precondition(linkedStart.permissions.hasPrefix("Manual") && linked.permissions == linkedStart.permissions)
        precondition(linkedStart.request.workTarget == linked.meeting?.address)
        precondition(linkedStart.request.generation == "current" && linked.matches(linkedStart.request))
        linked.meeting = nil
        precondition(!linked.matches(linkedStart.request))
        let idle = StartDraft(original)
        let customized = StartDraft(original)
        customized.selectProject(project.id)
        let typing = StartDraft(original)
        typing.message.text = "Stay here"
        let other = HomeModel(id: "other", label: "Opus", efforts: ["high"], effort: "high")
        var updated = board
        updated.projects = [project, scratch]
        updated.models = [other, model]
        updated.revision = "new"
        let defaults = try HomePage(updated).startOptions
        for draft in [idle, customized, typing] { draft.updateChoices(defaults) }
        precondition(idle.selectedProject == project && idle.selectedModel == other && idle.effort == "high")
        precondition(typing.selectedProject == scratch && typing.selectedModel == model)
        customized.updateChoices(original)
        precondition(customized.selectedProject == project && customized.selectedModel == model)

        device.applyHome(try HomePage(board))
        let draft = device.startDraft!
        precondition(draft.selectedProject == scratch && draft.selectedModel == model && draft.effort == "low")
        draft.selectProject(project.id)
        draft.selectEffort("high")
        draft.message.text = "Review the mobile composer"

        board.more = true
        board.cards = [
            HomeCard(session: "a", title: "A session", folder: "Orbit", section: "Working",
                     detail: "", pinned: false, group: nil, parent: nil, parentTitle: nil, sideSession: nil, differentFolder: nil),
        ]
        device.applyHome(try HomePage(board))
        precondition(device.startDraft === draft, "A board refresh must preserve the inline draft")
        let submission = draft.submission(revision: "v1")!
        let request = submission.request
        precondition(request.project == project.id && request.model == model.id && request.effort == "high")
        precondition(request.text == "Review the mobile composer" && draft.matches(request))

        // The project list can change independently of the model revision.
        board.projects = [scratch]
        device.applyHome(try HomePage(board))
        precondition(draft.project == nil && !draft.matches(request))
        precondition(draft.message.text == request.text && draft.submission(revision: "v1") == nil,
                     "An invalid destination must keep the draft without silently switching to Scratch")
        draft.selectProject(scratch.id)

        board.revision = "v2"
        board.models = [HomeModel(id: model.id, label: "Renamed model", efforts: ["low"], effort: "low")]
        board.permissions = "Updated Auto notice"
        device.applyHome(try HomePage(board))
        precondition(draft.effort == nil && draft.submission(revision: "v2") == nil)
        precondition(submission.project == project.label && submission.model == model.label &&
                     submission.effort == "high" && submission.permissions == "Auto",
                     "Recovery must display the target and permissions of the request that was sent")
        draft.selectEffort("low")
        precondition(draft.submission(revision: "v1") == nil && draft.submission(revision: "v2") != nil,
                     "A stale send tap must not use the replacement options")

        let attachmentOnly = StartDraft(try HomePage(board).startOptions,
                                        message: MobileDraft(items: [.init(file: file)]))
        let upload = attachmentOnly.submission(revision: "v2")!.request
        precondition(upload.text == "" && upload.images?.first?.data == file.data)
        board.attachments = false
        attachmentOnly.updateChoices(try HomePage(board).startOptions)
        precondition(!attachmentOnly.matches(upload) && attachmentOnly.submission(revision: "v2") == nil)
        precondition(attachmentOnly.message.items.count == 1, "Capability changes must preserve attached files")
    }
}
