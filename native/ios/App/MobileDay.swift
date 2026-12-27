#if os(iOS)
import SwiftUI

private struct WorkPreview: Decodable, Identifiable {
    let kind, title: String
    private let idFromMac: String?
    private enum CodingKeys: String, CodingKey {
        case kind, title, session, address, label, state, dueOn, generation, start, end, dueAt, allDay
        case idFromMac = "id"
    }
    let session, address, label, state, dueOn, generation: String?
    let start, end, dueAt: Double?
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

private struct Agenda: Decodable {
    struct Site: Decodable, Identifiable {
        let id, title, url: String
    }
    let day, zone, coverage: String
    var dateLabel: String {
        guard let date = try? Date.ISO8601FormatStyle().year().month().day().parse(day) else { return day }
        return date.formatted(Date.FormatStyle(timeZone: .gmt).weekday(.wide).month(.abbreviated).day())
    }
    let meetings: [WorkPreview]
    let sites: [Site]
    let more: Bool
}

// A read belongs to the destination and foreground that requested it.
@MainActor private struct WorkRead<Value: Decodable & Sendable, Content: View>: View {
    let device: Device
    let section: String
    var target: String?
    var targetExpiresAt: Date?
    var startOver: (() -> Void)?
    var onLocked: (() -> Void)?
    @ViewBuilder var content: (Value, Binding<Int>) -> Content
    @Environment(\.scenePhase) private var phase
    @Environment(\.isEnabled) private var enabled
    @State private var response = ExploreRead<Value>()
    @State private var displayed: Scope?
    @State private var offset = 0
    @State private var reload = UUID()

    private struct Scope: Equatable {
        let section: String
        let target: String?
        let offset, revision: Int
        let reload: UUID
    }

    private var scope: Scope? {
        guard enabled, phase == .active, device.online, !device.recovering else { return nil }
        return Scope(section: section, target: target, offset: offset, revision: device.work.revision, reload: reload)
    }

    var body: some View {
        ExploreContent(state: response.state, retry: {
            if case .stale = response.state { startOver?() }
            reload = UUID()
        }) { page in
            content(page, $offset)
                .disabled(displayed != scope)
        } legacy: {
            ContentUnavailableView("Update Orbit on your Mac", systemImage: "laptopcomputer",
                                   description: Text("This version of Orbit on your Mac doesn’t support this view."))
        }
        .task(id: scope) {
            guard let shown = scope else { return }
            if let targetExpiresAt, targetExpiresAt <= .now, let startOver {
                startOver()
                return
            }
            // Keep the scroll view when Search uncovers the same page, never across page changes.
            if displayed != shown { response.invalidate() }
            displayed = shown
            let request = Request(action: "work", offset: shown.offset == 0 ? nil : shown.offset,
                                  workSection: section, workTarget: target, includeCopilot: true)
            await response.load(current: { scope == shown }) {
                try await device.mobileRead(request, current: { scope == shown })
            }
            if !Task.isCancelled, scope == shown, case .locked = response.state { onLocked?() }
        }
    }
}

private struct WorkPaging: View {
    let previous: (() -> Void)?
    let next: (() -> Void)?

    var body: some View {
        if previous != nil || next != nil {
            HStack {
                Button("Previous") { previous?() }.disabled(previous == nil)
                Spacer()
                Button("More") { next?() }.disabled(next == nil)
            }.frame(minHeight: 44)
        }
    }
}

private extension WorkPaging {
    init(offset: Binding<Int>, more: Bool) {
        previous = offset.wrappedValue > 0 ? { offset.wrappedValue = max(0, offset.wrappedValue - 16) } : nil
        next = more ? { offset.wrappedValue += 16 } : nil
    }
}

struct MobileRemindersView: View {
    @Environment(\.isEnabled) private var enabled
    let device: Device
    @Environment(\.orbitTheme) private var theme
    @State private var cursors: [MobileReminderPage.Cursor] = []

    var body: some View {
        WorkRead(device: device, section: "reminders", target: cursors.last?.token,
                 targetExpiresAt: cursors.last?.expires, startOver: { cursors = [] }) { (page: MobileReminderPage, _: Binding<Int>) in
            TimelineView(.explicit(page.deadlines(after: .now, visible: enabled))) { _ in
                reminderList(page)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func reminderList(_ page: MobileReminderPage) -> some View {
        let upcoming = page.upcoming(after: .now)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if upcoming.isEmpty {
                    if page.nextCursor != nil || !cursors.isEmpty {
                        Button("Refresh reminders", action: refresh).frame(minHeight: 44)
                    } else {
                        ContentUnavailableView("No upcoming reminders", systemImage: "bell")
                    }
                }
                ForEach(upcoming) { reminder in
                    Button {
                        Task { await device.openThread(reminder.session, fromWork: true) }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "bell").foregroundStyle(theme.accent)
                            VStack(alignment: .leading, spacing: 6) {
                                Text(reminder.date.formatted(date: .abbreviated, time: .shortened))
                                    .font(.subheadline).foregroundStyle(theme.secondary)
                                Text(verbatim: reminder.title).font(.headline)
                            }
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(theme.secondary)
                        }.padding(14).background(theme.surface, in: RoundedRectangle(cornerRadius: 14))
                    }.buttonStyle(.plain).disabled(device.navigating || device.work.pending != nil)
                        .accessibilityHint("Open session")
                }
                if !upcoming.isEmpty {
                    WorkPaging(previous: cursors.isEmpty ? nil : { _ = cursors.popLast() },
                               next: page.nextCursor.map { cursor in { cursors.append(cursor) } })
                }
            }.padding(.horizontal, 18).padding(.vertical, 8)
        }.refreshable { refresh() }
    }

    private func refresh() {
        cursors = []
        device.work.revision += 1
    }
}

struct MobileDayView: View {
    let device: Device
    let onLocked: () -> Void
    @Environment(\.orbitTheme) private var theme
    @State private var selected: WorkPreview?
    @State private var revision = UUID()

    var body: some View {
        WorkRead(device: device, section: "today", onLocked: onLocked) { (agenda: Agenda, offset: Binding<Int>) in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    HStack {
                        Text(verbatim: agenda.dateLabel).font(.headline)
                        Spacer()
                        Text(verbatim: agenda.zone).font(.caption).foregroundStyle(theme.secondary)
                    }
                    if agenda.zone != TimeZone.current.identifier {
                        Text("Times shown in \(TimeZone.current.identifier)").font(.footnote).foregroundStyle(theme.secondary)
                    }
                    if agenda.coverage != "complete" {
                        Text(agenda.coverage == "partial" ? "Some calendars are missing. Check Plan on your Mac." :
                             "Open Plan on your Mac to refresh today’s calendar.")
                            .font(.footnote).foregroundStyle(theme.secondary)
                    }
                    if agenda.meetings.isEmpty && offset.wrappedValue == 0 {
                        Text("No meetings to show").foregroundStyle(theme.secondary).padding(.vertical, 12)
                    }
                    TimelineView(.everyMinute) { clock in
                        let now = clock.date.timeIntervalSince1970 * 1000
                        let next = agenda.meetings.first { $0.allDay != true && ($0.start ?? 0) > now }
                        ForEach(agenda.meetings) { meeting in
                            let current = meeting.allDay != true && (meeting.start ?? 0) <= now && (meeting.end ?? 0) > now
                            Button { selected = meeting } label: {
                                HStack(spacing: 12) {
                                    RoundedRectangle(cornerRadius: 2).fill(current ? theme.accent : theme.border).frame(width: 3)
                                    VStack(alignment: .leading, spacing: 6) {
                                        HStack {
                                            if current || next?.id == meeting.id {
                                                Text(current ? "Now" : "Next").foregroundStyle(theme.accent).bold()
                                            }
                                            Text(verbatim: meeting.time ?? "").foregroundStyle(theme.secondary)
                                        }.font(.subheadline)
                                        Text(verbatim: meeting.title).font(.headline).foregroundStyle(theme.primary)
                                    }
                                    Spacer()
                                    Image(systemName: meeting.address == nil ? "lock" : "chevron.right")
                                        .font(.caption).foregroundStyle(theme.secondary)
                                }.padding(14).background(theme.surface, in: RoundedRectangle(cornerRadius: 14))
                            }.buttonStyle(.plain).disabled(meeting.address == nil)
                        }
                    }
                    if !agenda.sites.isEmpty {
                        Label("Pinned sites", systemImage: "pin").font(.headline).padding(.top, 12)
                        ForEach(agenda.sites) { site in
                            if let url = URL(string: site.url), url.scheme == "https", let host = url.host,
                               url.user == nil, url.password == nil {
                                Link(destination: url) {
                                    HStack {
                                        VStack(alignment: .leading) {
                                            Text(verbatim: site.title).foregroundStyle(theme.primary)
                                            Text(verbatim: host).font(.caption).foregroundStyle(theme.secondary)
                                        }
                                        Spacer()
                                        Image(systemName: "arrow.up.right")
                                    }.frame(minHeight: 44)
                                }
                            }
                        }
                    }
                    WorkPaging(offset: offset, more: agenda.more)
                }.padding(.horizontal, 18).padding(.vertical, 8)
            }.refreshable { revision = UUID() }
        }
        .id(revision)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .sheet(item: $selected) { meeting in
            WorkSheet(device: device) { WorkDetail(device: device, item: meeting, canPlan: true) }
        }
    }
}

private struct WorkSheet<Content: View>: View {
    let device: Device
    @ViewBuilder let content: () -> Content
    @Environment(\.orbitTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase

    var body: some View {
        NavigationStack {
            content().frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(theme.canvas.ignoresSafeArea())
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                }
        }
        .foregroundStyle(theme.primary).tint(theme.accent).preferredColorScheme(theme.scheme)
        .onChange(of: phase) { if phase != .active { dismiss() } }
        .onChange(of: device.threadID) { dismiss() }
        .onChange(of: device.online) { if !device.online { dismiss() } }
    }
}

private struct WorkDetail: View {
    let device: Device
    let item: WorkPreview
    var canPlan = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.orbitTheme) private var theme
    @State private var addingTask = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: item.title).font(.title2.bold()).textSelection(.enabled)
            let details = [item.time, item.state].compactMap { $0 }.joined(separator: " · ")
            if !details.isEmpty {
                Text(verbatim: details).font(.subheadline).foregroundStyle(theme.secondary)
            }
            if let session = item.session {
                OpenWorkSession(device: device, session: session)
            } else if let address = item.address {
                if canPlan, let generation = item.generation {
                    ViewThatFits(in: .horizontal) {
                        HStack { actions(address, generation) }
                        VStack(alignment: .leading) { actions(address, generation) }
                    }.buttonStyle(.bordered).disabled(device.navigating || device.work.pending != nil)
                    if !device.canPrefillHomeDraft {
                        Text("Finish your Home draft before preparing a follow-up.").font(.footnote).foregroundStyle(theme.secondary)
                    }
                }
                Text("Linked work").font(.headline).padding(.top, 8)
                MobileLinkedWork(device: device, target: address)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .navigationTitle(item.kind.capitalized).navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private func actions(_ address: String, _ generation: String) -> some View {
        @Bindable var work = device.work
        Button("Add task", systemImage: "plus") { addingTask = true }
            .alert("Add a linked task", isPresented: $addingTask) {
                TextField("Task", text: $work.meetingTask)
                Button("Cancel", role: .cancel) {}
                Button("Save") {
                    let request = Request(action: "workMeetingTaskAdd", id: UUID().uuidString, text: device.work.meetingTask,
                                          generation: generation, workTarget: address)
                    dismiss()
                    Task { await device.submitWork(request) }
                }.disabled(device.work.meetingTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                           device.work.meetingTask.utf16.count > 1000)
            } message: { Text(verbatim: item.title) }
        Button("Follow up", systemImage: "square.and.pencil") {
            guard device.canPrefillHomeDraft, let draft = device.startDraft else { return }
            draft.meeting = MeetingDraft(address: address, generation: generation, title: item.title)
            draft.message.text = "Help me follow up on \(item.title)" + (item.time.map { " (\($0))" } ?? "") + ". "
            dismiss()
            device.showDestination(.home)
        }.disabled(!device.canPrefillHomeDraft)
    }
}

private struct OpenWorkSession: View {
    let device: Device
    let session: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Button("Open session", systemImage: "bubble.left.and.bubble.right") {
            let origin = device.threadID
            dismiss()
            guard origin != session else { return }
            Task { await device.openLinkedSession(session, from: origin) }
        }.disabled(device.navigating)
    }
}

struct MobileLinkedWork: View {
    private struct Links: Decodable { let items: [WorkPreview]; let more: Bool }
    let device: Device
    let target: String
    @Environment(\.orbitTheme) private var theme
    @State private var selected: WorkPreview?

    var body: some View {
        WorkRead(device: device, section: "links", target: target) { (page: Links, offset: Binding<Int>) in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if page.items.isEmpty { Text("No available links").foregroundStyle(theme.secondary) }
                    ForEach(page.items) { item in
                        Button {
                            if let session = item.session {
                                let origin = device.threadID
                                Task { await device.openLinkedSession(session, from: origin) }
                            } else { selected = item }
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: item.symbol).foregroundStyle(theme.accent)
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(verbatim: item.title)
                                    Text(verbatim: [item.kind.capitalized, item.label, item.time].compactMap { $0 }.joined(separator: " · "))
                                        .font(.caption).foregroundStyle(theme.secondary)
                                }
                                Spacer()
                                Image(systemName: "chevron.right").font(.caption)
                            }.padding(12).background(theme.surface, in: RoundedRectangle(cornerRadius: 12))
                        }.buttonStyle(.plain).disabled(device.navigating)
                    }
                    WorkPaging(offset: offset, more: page.more)
                }.padding(.vertical, 8)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .sheet(item: $selected) { item in
            WorkSheet(device: device) { WorkDetail(device: device, item: item) }
        }
    }
}

func mobileOrbitURL(_ href: String) -> URL? {
    guard href.utf8.count <= 160, href.hasPrefix("orbit://"),
          href.dropFirst(8).allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "-_/".contains($0)) })
    else { return nil }
    return URL(string: href)
}

struct OrbitLinkHandler: ViewModifier {
    private struct Target: Identifiable { let id: String }
    private struct Resolution: Decodable { let item: WorkPreview }
    let device: Device
    @Environment(\.openURL) private var openURL
    @State private var target: Target?

    func body(content: Content) -> some View {
        content.environment(\.openURL, OpenURLAction { url in
            guard url.scheme == "orbit" else { openURL(url); return .handled }
            guard device.mode == .home, device.online, mobileOrbitURL(url.absoluteString) != nil else { return .discarded }
            target = Target(id: url.absoluteString)
            return .handled
        })
        .environment(\.orbitResultDisplayed, target == nil ? resultDisplayed : nil)
        .sheet(item: $target) { link in
            WorkSheet(device: device) {
                WorkRead(device: device, section: "resolve", target: link.id) { (value: Resolution, _: Binding<Int>) in
                    WorkDetail(device: device, item: value.item)
                }
            }
        }
    }

    @Environment(\.orbitResultDisplayed) private var resultDisplayed
}
#endif
