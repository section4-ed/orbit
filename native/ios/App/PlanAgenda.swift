import Foundation

struct WorkPreview: Decodable, Identifiable {
    let kind, title: String
    private let idFromMac: String?
    private enum CodingKeys: String, CodingKey {
        case kind, title, session, address, label, state, dueOn, generation, start, end, dueAt, allDay, railStart
        case idFromMac = "id"
    }
    let session, address, label, state, dueOn, generation: String?
    let start, end, dueAt, railStart: Double?
    let allDay: Bool?
    var id: String { idFromMac ?? session ?? address ?? "\(kind)-\(start ?? 0)-\(title)" }

    var symbol: String {
        switch kind {
        case "session": "bubble.left.and.bubble.right"
        case "task": "checkmark.circle"
        case "agent": "cpu"
        case "site": "safari"
        case "reminder": "bell"
        case "shift": "moon.stars"
        case "group": "folder"
        default: "calendar"
        }
    }

    var time: String? {
        if allDay == true { return "All day" }
        if let start, let end {
            let format = Date.FormatStyle(date: .omitted, time: .shortened)
            return Date(timeIntervalSince1970: start / 1000).formatted(format) + " – " +
                Date(timeIntervalSince1970: end / 1000).formatted(format)
        }
        if let dueAt { return Date(timeIntervalSince1970: dueAt / 1000).formatted(date: .abbreviated, time: .shortened) }
        return dueOn
    }
}

struct PlanAgenda: Decodable {
    struct Site: Decodable, Identifiable {
        let id, title, url: String
    }
    let day, zone, coverage: String
    var dateLabel: String {
        guard let date = try? Date.ISO8601FormatStyle().year().month().day().parse(day) else { return day }
        return date.formatted(Date.FormatStyle(timeZone: .gmt).weekday(.wide).month(.abbreviated).day())
    }
    let meetings: [WorkPreview]
    let blocks, highlights: [WorkPreview]?
    let refreshAt: Double?
    let sites: [Site]
    let more: Bool
}

extension PlanAgenda {
    struct Timeline {
        let earlier, remaining: [WorkPreview]
        let current, next: String?
    }

    // A slow reply can cross midnight, or the phone can reach an item boundary
    // just before the Mac. Retry at most once per visible minute until it catches up.
    func refreshMinute(at now: Date) -> Int? {
        let format = Date.ISO8601FormatStyle(timeZone: TimeZone(identifier: zone) ?? .current).year().month().day()
        guard day < now.formatted(format) || (refreshAt ?? .infinity) <= now.timeIntervalSince1970 * 1000 else { return nil }
        return Int(now.timeIntervalSince1970 / 60)
    }

    func timeline(at date: Date) -> Timeline {
        let now = date.timeIntervalSince1970 * 1000
        let items = (meetings + (blocks ?? []) + (highlights ?? [])).sorted { ($0.railStart ?? $0.start ?? 0) < ($1.railStart ?? $1.start ?? 0) }
        let earlier = items.filter { $0.allDay != true && ($0.end ?? 0) <= now }
        let remaining = items.filter { $0.allDay == true || ($0.end ?? 0) > now }
        let timed = remaining.filter { $0.allDay != true }
        let live = timed.filter { ($0.start ?? 0) <= now }
        let current = live.first { $0.kind == "meeting" }
            ?? live.first { $0.kind == "adhoc" || $0.kind == "protected" }
            ?? live.first
        let next = timed.first { ($0.start ?? 0) > now }
        return Timeline(earlier: earlier, remaining: remaining, current: current?.id, next: next?.id)
    }
}
