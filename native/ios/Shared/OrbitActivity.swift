import Foundation

/// A recent reminder delivery from the paired Mac. Both identifiers are scoped to that pairing.
struct OrbitReminderUpdate: Decodable {
    let key: String
    let session: String
    let at: Int64

    static func areValid(_ updates: [Self]?, isLink: (String) -> Bool) -> Bool {
        guard let updates else { return true }
        guard updates.count <= 50 else { return false }
        var keys = Set<String>()
        return updates.allSatisfy {
            isLink($0.key) && isLink($0.session) && $0.key != $0.session && $0.at > 0 && keys.insert($0.key).inserted
        }
    }
}

#if os(iOS)
import ActivityKit

struct OrbitActivity: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let working: Int
        let needsYou: Int
        let completed: Int
        let failed: Int
        let refreshedAt: Date?
        // Optional so an activity already on the Lock Screen still decodes after an upgrade.
        let agentAttention: Int?
        let remindersDue: Int?

        init(working: Int, needsYou: Int, completed: Int, failed: Int, refreshedAt: Date?,
             agentAttention: Int? = nil, remindersDue: Int? = nil) {
            self.working = working
            self.needsYou = needsYou
            self.completed = completed
            self.failed = failed
            self.refreshedAt = refreshedAt
            self.agentAttention = agentAttention
            self.remindersDue = remindersDue
        }
    }
}
#endif
