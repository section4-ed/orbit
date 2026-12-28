import Foundation

@main struct SmartAlertsTests {
    private static let first = String(repeating: "a", count: 64)
    private static let second = String(repeating: "b", count: 64)
    private static let third = String(repeating: "c", count: 64)
    private static let fourth = String(repeating: "d", count: 64)
    private static let now = Date(timeIntervalSince1970: 1_800_000_000)

    private static func summary(_ items: [SmartAlertSummary.Item]?, viewing: String? = nil) -> SmartAlertSummary {
        SmartAlertSummary(working: 1, needsYou: 1, completed: 1, failed: 1, viewing: viewing, items: items,
                          agentAttention: nil, reminders: nil)
    }

    private static func item(_ key: String, _ state: SmartAlertSummary.State, _ event: String,
                             at date: Date? = nil) -> SmartAlertSummary.Item {
        SmartAlertSummary.Item(key: key, state: state, event: event, at: date.map { Int64($0.timeIntervalSince1970 * 1000) })
    }

    private static func deliver(_ history: inout SmartAlertHistory, _ summary: SmartAlertSummary,
                                at now: Date, opening: String? = nil) -> [SmartAlert] {
        let deliveries = history.observe(summary, at: now, opening: opening)
        for delivery in deliveries { history.acknowledge(delivery.receipts) }
        return deliveries.map(\.alert)
    }

    @MainActor static func main() async throws {
        try pushAndPoll()
        try quietForegroundAndTitles()
        try transitionsAndRelaunch()
        suppressionAndStaleness()
        timestampedTransitions()
        try retries()
        try await batchPersistence()
        try await cancelDuringEnqueue()
        try wireCompatibility()
        try reminderAndAgentTransitions()
        print("Smart Alerts checks passed")
    }

    private static func quietForegroundAndTitles() throws {
        let json = """
        {"working":0,"needsYou":1,"completed":2,"failed":0,"items":[
          {"key":"\(first)","state":"needsYou","event":"request","title":"Review outline"},
          {"key":"\(second)","state":"idle","event":"finished","title":"Draft agenda"},
          {"key":"\(third)","state":"idle","event":"done","title":"Plan demo"}],
          "reminders":[{"key":"\(fourth)","session":"\(first)","at":\(Int64((now + 1).timeIntervalSince1970 * 1000))}]}
        """
        let sample = try SmartAlertSummary.decode(json)
        var history = SmartAlertHistory()
        let start = summary([item(second, .working, "a"), item(third, .working, "b")])
        precondition(history.observe(start, at: now).isEmpty)
        var generic = history
        // Older Macs and sessions without titles still produce the same alerts and receipts.
        var untitled = summary(sample.items!.map { item($0.key, $0.state, $0.event) })
        untitled.reminders = sample.reminders
        let hidden = generic.observe(untitled, at: now + 2)
        precondition(hidden.count == 3 && hidden.allSatisfy { $0.alert.sessionTitle == nil })
        var titled = history
        let named = titled.observe(sample, at: now + 2)
        precondition(named.map(\.requestKey) == hidden.map(\.requestKey))
        precondition(named.map(\.alert.sessionTitle) == ["Review outline", nil, "Draft agenda · Plan demo"])
        precondition(named[0].alert.link == first && named.last?.alert.link == nil)
        let stored = try JSONEncoder().encode(titled)
        precondition(!String(decoding: stored, as: UTF8.self).contains("Draft agenda"))
        let single = history.observe(summary([sample.items![1]]), at: now + 1)
        precondition(single.first?.alert == SmartAlert(kind: .completion(1), link: second, sessionTitle: "Draft agenda"))
        // A retry, new requests in other sessions and reminders all go quiet while using Orbit.
        precondition(history.observe(sample, at: now + 2, foreground: true).isEmpty)
        let saved = try JSONEncoder().encode(history)
        history = try JSONDecoder().decode(SmartAlertHistory.self, from: saved)
        precondition(history.observe(sample, at: now + 3).isEmpty)
        var waiting = item(first, .needsYou, "second request")
        waiting.push = "pending"
        precondition(history.observe(summary([waiting]), at: now + 4, foreground: true).isEmpty)
        waiting.push = nil
        precondition(history.observe(summary([waiting]), at: now + 5).isEmpty)
        precondition(history.observe(summary([item(first, .needsYou, "new")]), at: now + 6).count == 1)
    }

    private static func pushAndPoll() throws {
        let session = UUID()
        let info = ["orbit": first, "event": second, "subscription": session.uuidString]
        let notification = AttentionPush(info)!
        precondition(notification.receipt == item(first, .needsYou, second).receipt)
        precondition(notification.matches(session) && !notification.matches(nil) && !notification.matches(UUID()))
        precondition(AttentionPush(["orbit": "file:///private", "event": second, "subscription": session.uuidString]) == nil)
        var history = SmartAlertHistory()
        precondition(deliver(&history, summary([]), at: now).isEmpty)
        func poll(_ event: String, _ status: String, _ time: TimeInterval) throws -> [SmartAlert] {
            let json = """
            {"working":0,"needsYou":1,"completed":0,"failed":0,"items":[
              {"key":"\(first)","state":"needsYou","event":"\(event)","push":"\(status)"}]}
            """
            let sample = try SmartAlertSummary.decode(json)
            if event == second { precondition(notification.receipt == sample.items?.first?.receipt) }
            return deliver(&history, sample, at: now + time)
        }
        let pending = try poll(second, "pending", 1)
        let accepted = try poll(second, "sent", 2)
        let reconnect = try poll(second, "", 3)
        precondition(pending.isEmpty && accepted.isEmpty && reconnect.isEmpty)
        let waiting = try poll(third, "pending", 4)
        let failed = try poll(third, "", 5)
        let replay = try poll(third, "", 6)
        precondition(waiting.isEmpty && failed == [SmartAlert(kind: .needsYou, link: first)] && replay.isEmpty)
    }

    private static func transitionsAndRelaunch() throws {
        var history = SmartAlertHistory()
        let baseline = summary([
            item(first, .working, "turn-1"), item(second, .needsYou, "prompt-1"),
            item(third, .working, "turn-1"), item(fourth, .failed, "old-failure")
        ])
        precondition(deliver(&history, baseline, at: now).isEmpty)
        let changed = summary([
            item(first, .idle, "done-1"), item(second, .needsYou, "prompt-2"),
            item(third, .idle, "done-1"), item(fourth, .failed, "old-failure")
        ])
        precondition(deliver(&history, changed, at: now + 1) == [
            SmartAlert(kind: .needsYou, link: second), SmartAlert(kind: .completion(2), link: nil)
        ])
        let stored = try JSONEncoder().encode(history)
        let json = String(decoding: stored, as: UTF8.self)
        precondition(!json.contains(first) && !json.contains("prompt-2") && !json.contains("old-failure"))
        var restored = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        precondition(deliver(&restored, changed, at: now + 2).isEmpty)
        precondition(deliver(&restored, summary([item(first, .working, "turn-2")]), at: now + 3).isEmpty)
        precondition(deliver(&restored, changed, at: now + 4).isEmpty)
        precondition(deliver(&restored, summary([item(first, .working, "turn-3")]), at: now + 5).isEmpty)
        precondition(deliver(&restored, summary([item(first, .failed, "failure-3")]), at: now + 6) == [
            SmartAlert(kind: .failed, link: first)
        ])
        precondition(deliver(&restored, summary([item(first, .working, "turn-4")]), at: now + 7).isEmpty)
        precondition(deliver(&restored, summary([item(first, .idle, "done-4")]), at: now + 8) == [
            SmartAlert(kind: .completion(1), link: first)
        ])
        // The Mac changes the digest even if polling misses the intervening turn.
        precondition(deliver(&restored, summary([item(first, .idle, "done-5")]), at: now + 9) == [
            SmartAlert(kind: .completion(1), link: first)
        ])
        precondition(deliver(&restored, summary([item(first, .failed, "failed-6")]), at: now + 10) == [
            SmartAlert(kind: .failed, link: first)
        ])
    }

    private static func suppressionAndStaleness() {
        var history = SmartAlertHistory()
        let baseline = summary([item(first, .working, "turn-1"), item(second, .working, "turn-1")])
        precondition(deliver(&history, baseline, at: now).isEmpty)
        let changed = [item(first, .failed, "failure-1"), item(second, .needsYou, "prompt-1"),
                       item(third, .idle, "historical-completion"), item(fourth, .failed, "historical-failure")]
        precondition(deliver(&history, summary(changed, viewing: first), at: now + 1, opening: second).isEmpty)
        precondition(deliver(&history, summary(changed), at: now + 2).isEmpty)
        precondition(deliver(&history, baseline, at: now + 3).isEmpty)
        let late = summary([item(first, .idle, "done-1"), item(second, .needsYou, "prompt-2")])
        precondition(deliver(&history, late, at: now + 4000) == [SmartAlert(kind: .needsYou, link: second)])
        let outOfOrder = summary([item(first, .needsYou, "older-prompt")])
        precondition(deliver(&history, outOfOrder, at: now + 4).isEmpty)
        precondition(deliver(&history, late, at: now + 4001).isEmpty)
        precondition(deliver(&history, summary(nil), at: now + 4002).isEmpty)
        precondition(deliver(&history, summary([item(third, .needsYou, "prompt-3")]), at: now + 4003).isEmpty)
        precondition(deliver(&history, summary([item(third, .needsYou, "prompt-4")]), at: now + 4004) == [
            SmartAlert(kind: .needsYou, link: third)
        ])
    }

    private static func timestampedTransitions() {
        var history = SmartAlertHistory()
        let inFlight = summary([item(first, .working, "working")])
        precondition(history.observe(inFlight, at: now + 4, requestedAt: now).isEmpty)
        let justFinished = summary([item(first, .idle, "finished", at: now + 2)])
        precondition(deliver(&history, justFinished, at: now + 5) == [SmartAlert(kind: .completion(1), link: first)])
        precondition(deliver(&history, justFinished, at: now + 6).isEmpty)
        history = SmartAlertHistory()
        let finished = item(first, .idle, "new-completion", at: now + 7100)
        let failed = item(second, .failed, "new-failure", at: now + 7150)
        let stale = item(third, .idle, "old-completion", at: now + 500)
        let historical = item(fourth, .failed, "historical-failure", at: now - 1)
        precondition(deliver(&history, summary([historical]), at: now).isEmpty)
        let afterGap = summary([finished, failed, stale, historical])
        precondition(deliver(&history, afterGap, at: now + 7200) == [
            SmartAlert(kind: .failed, link: second), SmartAlert(kind: .completion(1), link: first)
        ])
        precondition(deliver(&history, afterGap, at: now + 7201).isEmpty)
        let backfill = item(first, .idle, "backfilled-completion", at: now + 7190)
        precondition(deliver(&history, summary([backfill]), at: now + 7202).isEmpty)
        let future = item(first, .idle, "future-completion", at: now + 7220)
        precondition(deliver(&history, summary([future]), at: now + 7203).isEmpty)

        history = SmartAlertHistory()
        precondition(deliver(&history, afterGap, at: now + 7200).isEmpty)
        precondition(deliver(&history, afterGap, at: now + 7201).isEmpty)
    }

    private static func retries() throws {
        var history = SmartAlertHistory()
        let running = summary([item(first, .working, "turn"), item(second, .working, "turn"),
                               item(third, .working, "turn"), item(fourth, .working, "turn")])
        precondition(history.observe(running, at: now).isEmpty)
        let changes = [
            item(first, .idle, "done", at: now + 1), item(second, .idle, "done", at: now + 1),
            item(third, .needsYou, "prompt"), item(fourth, .failed, "failure", at: now + 1)
        ]
        let pending = history.observe(summary(changes), at: now + 2)
        precondition(pending.map(\.alert) == [
            SmartAlert(kind: .needsYou, link: third), SmartAlert(kind: .failed, link: fourth),
            SmartAlert(kind: .completion(2), link: nil)
        ])
        // Both local successes are acknowledged while the failed group remains pending.
        history.acknowledge(pending[0].receipts)
        history.acknowledge(pending[1].receipts)
        let stored = try JSONEncoder().encode(history)
        var restored = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        let retried = restored.observe(summary(changes), at: now + 3)
        precondition(retried.map(\.alert) == [SmartAlert(kind: .completion(2), link: nil)])
        precondition(retried[0].receipts == pending[2].receipts)
        precondition(retried[0].requestKey == pending[2].requestKey)
        let reversed = SmartAlertDelivery(alert: pending[2].alert, receipts: Array(pending[2].receipts.reversed()))
        precondition(reversed.requestKey == pending[2].requestKey)
        precondition(pending[0].requestKey.hasPrefix(SmartAlertDelivery.needsYouPrefix))
        precondition(pending[2].requestKey.hasPrefix(SmartAlertDelivery.groupPrefix))
        restored.acknowledge(retried[0].receipts)
        precondition(restored.observe(summary(changes), at: now + 4).isEmpty)

        var aged = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        precondition(aged.observe(summary(changes), at: now + 3700).isEmpty)
        var viewed = try JSONDecoder().decode(SmartAlertHistory.self, from: stored)
        precondition(deliver(&viewed, summary(changes, viewing: first), at: now + 4) == [
            SmartAlert(kind: .completion(1), link: second)
        ])
        precondition(viewed.observe(summary(changes), at: now + 5).isEmpty)
        var reenabled = SmartAlertHistory()
        precondition(reenabled.observe(summary(changes), at: now + 4).isEmpty)
        precondition(reenabled.observe(summary(changes), at: now + 5).isEmpty)
    }

    @MainActor private final class NotificationCenter {
        var present = Set<String>()
        var attempts: [String] = []
        var fail: String?

        func add(_ id: String, _ alert: SmartAlert) throws {
            attempts.append(id)
            if id == fail { throw DeliveryFailure.interrupted }
            precondition(present.insert(id).inserted, "Do not enqueue an identifier already in the center")
        }
    }

    private enum DeliveryFailure: Error { case interrupted }

    @MainActor private final class Persistence {
        var history = SmartAlertHistory()
        var saves: [Data] = []

        func save() { saves.append(try! JSONEncoder().encode(history)) }

        func acknowledge(_ receipts: [Data]) {
            if history.acknowledge(receipts) { save() }
        }
    }

    @MainActor private static func batchPersistence() async throws {
        func event(_ index: Int, _ state: SmartAlertSummary.State) -> SmartAlertSummary.Item {
            item(String(format: "%064x", index), state, "fixture-event")
        }
        for count in [1_000, 8_192] {
            let storage = Persistence()
            let baseline = summary((0..<count).map { event($0, .needsYou) })
            precondition(storage.history.observe(baseline, at: now).isEmpty)
            let changes = summary((count..<(count + 20)).map { event($0, .needsYou) })
            let deliveries = storage.history.observe(changes, at: now + 1)
            precondition(deliveries.count == 20)
            storage.save()
            let intents = storage.saves[0]
            let center = NotificationCenter()
            try await SmartAlertEnqueue.deliver(deliveries, prefix: "fixture.", enqueued: center.present,
                                                current: { true }, ownsPrefix: { true }, add: center.add,
                                                remove: { _ in }, acknowledge: storage.acknowledge)
            precondition(center.attempts.count == 20 && storage.saves.count == 2)
            let encodedBytes = storage.saves.reduce(0) { $0 + $1.count }
            precondition(encodedBytes < count * 130 + 10_000 && encodedBytes > count * 80)
            let saved = try JSONSerialization.jsonObject(with: storage.saves.last!) as! [String: Any]
            precondition((saved["receipts"] as? [String])?.count == min(count + 20, 8_192))
            storage.acknowledge(deliveries.flatMap(\.receipts))
            precondition(storage.saves.count == 2)

            // Restore the intent save exactly as if the process had stopped before its final write.
            for enqueuedCount in [0, 7, 20] {
                let restarted = Persistence()
                restarted.history = try JSONDecoder().decode(SmartAlertHistory.self, from: intents)
                let center = NotificationCenter()
                center.present = Set(deliveries.prefix(enqueuedCount).map { "fixture." + $0.requestKey })
                let retry = restarted.history.observe(changes, at: now + 2)
                if enqueuedCount == 7 { center.fail = "fixture." + deliveries[10].requestKey }
                do {
                    try await SmartAlertEnqueue.deliver(retry, prefix: "fixture.", enqueued: center.present,
                                                        current: { true }, ownsPrefix: { true }, add: center.add,
                                                        remove: { _ in }, acknowledge: restarted.acknowledge)
                    precondition(enqueuedCount != 7)
                } catch DeliveryFailure.interrupted {
                    precondition(enqueuedCount == 7)
                }
                precondition(center.attempts.count == 20 - enqueuedCount && restarted.saves.count == 1)
                let missing = restarted.history.observe(changes, at: now + 3)
                precondition(missing.count == (enqueuedCount == 7 ? 1 : 0))
                if let first = missing.first { precondition("fixture." + first.requestKey == center.fail) }
            }
        }

        let group = Persistence()
        let center = NotificationCenter()
        _ = group.history.observe(summary([event(1, .working), event(2, .working)]), at: now)
        let original = group.history.observe(summary([event(1, .idle), event(2, .idle)]), at: now + 1)
        group.save()
        precondition(original.count == 1 && original[0].alert.kind == .completion(2))
        center.present.insert("fixture." + original[0].requestKey)
        let retry = group.history.observe(summary([event(1, .idle), event(2, .idle)], viewing: event(2, .idle).key), at: now + 2)
        precondition(retry.count == 1 && retry[0].alert.kind == .completion(1))
        precondition(retry[0].requestKey == original[0].requestKey)
        try await SmartAlertEnqueue.deliver(retry, prefix: "fixture.", enqueued: center.present,
                                            current: { true }, ownsPrefix: { true }, add: center.add,
                                            remove: { _ in }, acknowledge: group.acknowledge)
        precondition(center.attempts.isEmpty && group.saves.count == 2)
    }

    @MainActor private static func cancelDuringEnqueue() async throws {
        for revoked in [false, true] {
            let storage = Persistence()
            _ = storage.history.observe(summary([item(first, .working, "working")]), at: now)
            let deliveries = storage.history.observe(summary([item(first, .needsYou, "new prompt")]), at: now + 1)
            storage.save()
            var suspended: CheckedContinuation<Void, Never>?
            var ownsPrefix = true
            var current = true
            var removed: [String] = []
            let enqueue = Task {
                try await SmartAlertEnqueue.deliver(deliveries, prefix: "fixture.", enqueued: [],
                                                    current: { current }, ownsPrefix: { ownsPrefix }, add: { _, _ in
                    await withCheckedContinuation { suspended = $0 }
                }, remove: { removed.append($0) }, acknowledge: storage.acknowledge)
            }
            for _ in 0..<10_000 {
                if suspended != nil { break }
                await Task.yield()
            }
            precondition(suspended != nil)
            enqueue.cancel()
            current = false
            if revoked { ownsPrefix = false }
            suspended?.resume()
            try await enqueue.value
            precondition(storage.saves.count == (revoked ? 1 : 2))
            precondition(removed.count == (revoked ? 1 : 0))
        }
    }

    private static func wireCompatibility() throws {
        let legacy = try SmartAlertSummary.decode(#"{"working":1,"needsYou":2,"completed":3,"failed":4,"available":true}"#)
        precondition(legacy.items == nil && legacy.viewing == nil)
        precondition(legacy.working == 1 && legacy.needsYou == 2 && legacy.completed == 3 && legacy.failed == 4)
        precondition(legacy.reminders == nil && legacy.agentAttention == nil)
        let modern = try SmartAlertSummary.decode("""
        {"working":0,"needsYou":1,"completed":0,"failed":0,
         "viewing":"\(first)","items":[{"key":"\(first)","state":"needsYou","event":"opaque-digest","at":1800000000000}]}
        """)
        precondition(modern.viewing == first && modern.items?.first?.state == .needsYou)
        precondition(modern.items?.first?.eventDate == now)
        // Controls off is the person's own setting, not an old Mac: the note says where to turn them on.
        let off = SmartAlertSummary.unavailableNote(controlsOff: true)
        precondition(off.contains("Enable controls") && !off.contains("Update Orbit"))
        let old = SmartAlertSummary.unavailableNote(controlsOff: false)
        precondition(old.hasPrefix("Update Orbit on your Mac") && !old.contains("Enable controls"))
        for bad in [
            #"{"working":-1,"needsYou":0,"completed":0,"failed":0}"#,
            #"{"working":0,"needsYou":1,"completed":0,"failed":0,"viewing":"raw-id"}"#,
            #"{"working":0,"needsYou":1,"completed":0,"failed":0,"items":[{"key":"raw-id","state":"needsYou","event":"digest"}]}"#,
            """
            {"working":0,"needsYou":1,"completed":0,"failed":0,"items":[
               {"key":"\(first)","state":"needsYou","event":"digest"},
               {"key":"\(first)","state":"needsYou","event":"other"}]}
            """
        ] {
            precondition((try? SmartAlertSummary.decode(bad)) == nil)
        }
    }

    private static func reminderAndAgentTransitions() throws {
        func sample(reminderAt: Date, viewing: String? = nil, agent: Bool = true) throws -> SmartAlertSummary {
            let at = Int64(reminderAt.timeIntervalSince1970 * 1000)
            let viewingField = viewing.map { ",\"viewing\":\"\($0)\"" } ?? ""
            return try SmartAlertSummary.decode("""
            {"working":0,"needsYou":1,"completed":0,"failed":0,"agentAttention":\(agent ? 1 : 0),
             "items":[{"key":"\(first)","state":"needsYou","event":"opaque-review","agent":\(agent)}],
             "reminders":[{"key":"\(second)","session":"\(third)","at":\(at)}]\(viewingField)}
            """)
        }
        let baseline = summary([])
        let due = try sample(reminderAt: now + 1)
        precondition(due.agentAttention == 1 && due.reminders?.count == 1)
        let expected = [SmartAlert(kind: .agentAttention, link: first), SmartAlert(kind: .reminder, link: third)]
        var history = SmartAlertHistory()
        precondition(history.observe(baseline, at: now).isEmpty)
        let pending = history.observe(due, at: now + 2)
        precondition(pending.map(\.alert) == expected)
        precondition(pending[0].requestKey.hasPrefix(SmartAlertDelivery.needsYouPrefix))
        precondition(pending[1].requestKey != pending[0].requestKey)
        precondition(pending.map(\.alert.body).allSatisfy { !$0.contains("opaque-review") && !$0.contains(third) })

        history.acknowledge(pending[0].receipts)
        let persisted = try JSONEncoder().encode(history)
        precondition([first, second, third].allSatisfy { !String(decoding: persisted, as: UTF8.self).contains($0) })
        history = try JSONDecoder().decode(SmartAlertHistory.self, from: persisted)
        let retry = history.observe(due, at: now + 3)
        precondition(retry.map(\.alert) == [expected[1]] && retry.first?.requestKey == pending[1].requestKey)
        history.acknowledge(retry[0].receipts)
        precondition(history.observe(due, at: now + 4).isEmpty)

        history = SmartAlertHistory()
        precondition(deliver(&history, due, at: now + 2).isEmpty)
        precondition(deliver(&history, due, at: now + 3).isEmpty)

        history = SmartAlertHistory()
        _ = deliver(&history, baseline, at: now)
        let viewing = try sample(reminderAt: now + 1, viewing: third)
        precondition(deliver(&history, viewing, at: now + 2, opening: first).isEmpty)
        precondition(deliver(&history, due, at: now + 3).isEmpty)

        history = SmartAlertHistory()
        _ = deliver(&history, baseline, at: now)
        let stale = try sample(reminderAt: now + 1, agent: false)
        precondition(deliver(&history, stale, at: now + 3602) == [SmartAlert(kind: .needsYou, link: first)])

        for invalid in ["raw-id", second] {
            let json = """
            {"working":0,"needsYou":0,"completed":0,"failed":0,"items":[],
             "reminders":[{"key":"\(second)","session":"\(invalid)","at":1800000000000}]}
            """
            precondition((try? SmartAlertSummary.decode(json)) == nil)
        }
    }
}
