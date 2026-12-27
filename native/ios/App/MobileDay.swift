#if os(iOS)
import SwiftUI

// A read belongs to the destination and foreground that requested it.
@MainActor private struct WorkRead<Value: Decodable & Sendable, Content: View>: View {
    let device: Device
    let section: String
    var target: String?
    var targetExpiresAt: Date?
    var startOver: (() -> Void)?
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
        let current = offset.wrappedValue
        previous = current > 0 ? { offset.wrappedValue = max(0, current - 16) } : nil
        next = more ? { offset.wrappedValue = current + 16 } : nil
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

struct MobilePlanView<Settings: View>: View {
    let device: Device
    let select: (HomeTab) -> Void
    let settings: Settings

    var body: some View {
        if let detail = device.planDetail {
            MobileWorkView(device: device, section: .constant(detail), filter: .constant(nil), expanded: .constant([]),
                           select: select, settings: settings)
        } else {
            VStack(spacing: 8) {
                HStack(spacing: 6) {
                    Text("Plan").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button { device.showDestination(.plan, planDetail: .tasks) } label: {
                        Image(systemName: "checklist").frame(width: 44, height: 44)
                    }.accessibilityLabel("Tasks").accessibilityIdentifier("plan.tasks")
                    Button { device.showDestination(.plan, planDetail: .reminders) } label: {
                        Image(systemName: "bell").frame(width: 44, height: 44)
                    }.accessibilityLabel("Reminders").accessibilityIdentifier("plan.reminders")
                    Button { device.work.revision += 1 } label: {
                        Image(systemName: "arrow.clockwise").frame(width: 44, height: 44)
                    }.accessibilityLabel("Refresh Plan").accessibilityIdentifier("work.refresh")
                    settings
                }.font(.title3).padding(.horizontal, 18).disabled(device.session.busy)
                WorkRecovery(device: device)
                PlanDay(device: device)
                HomeNavigation(tab: .plan, select: select, search: device.openSearch).disabled(device.session.busy)
            }
        }
    }
}

private struct PlanDay: View {
    let device: Device
    @Environment(\.orbitTheme) private var theme
    @Environment(\.scenePhase) private var phase
    @Environment(\.isEnabled) private var enabled
    @State private var selected: WorkPreview?
    @State private var agenda = ExploreRead<PlanAgenda>()
    @State private var offset = 0
    @State private var earlier = false
    @State private var displayed: Scope?
    @State private var boundary: Int?

    private struct Scope: Equatable {
        let revision, offset: Int
        let boundary: Int?
    }

    private var scope: Scope? {
        guard enabled, phase == .active, device.online, !device.recovering, selected == nil,
              device.destination == .plan, device.threadID == nil, device.searchID == nil else { return nil }
        return Scope(revision: device.work.revision, offset: offset, boundary: boundary)
    }

    private var calendarEnabled: Bool { scope != nil && displayed == scope }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if scope != nil {
                    TimelineView(.everyMinute) { clock in schedule(at: clock.date) }
                } else {
                    schedule(at: .now)
                }
                PlanAttention(device: device, revision: scope?.revision)
                if case .ready(let day) = agenda.state { sites(day).disabled(!calendarEnabled) }
            }.padding(.horizontal, 18).padding(.bottom, 14)
        }
        .refreshable { device.work.revision += 1 }
        .task(id: scope) {
            guard let shown = scope else { return }
            if displayed?.offset != shown.offset { agenda.invalidate() }
            displayed = nil
            let request = Request(action: "work", offset: shown.offset == 0 ? nil : shown.offset,
                                  workSection: "today", includeCopilot: true)
            await agenda.load(current: { scope == shown }) {
                try await device.mobileRead(request, current: { scope == shown })
            }
            if !Task.isCancelled, scope == shown { displayed = shown }
        }
        .sheet(item: $selected) { meeting in
            WorkSheet(device: device) { WorkDetail(device: device, item: meeting, canPlan: true) }
        }
    }

    private func schedule(at now: Date) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if case .ready(let day) = agenda.state {
                dateHeader(day.dateLabel, at: now)
                    .onChange(of: day.refreshMinute(at: .now), initial: true) { _, minute in
                        guard let minute, scope != nil, boundary != minute else { return }
                        offset = 0
                        boundary = minute
                    }
                if day.zone != TimeZone.current.identifier {
                    note("Plan day in \(day.zone). Times in \(TimeZone.current.identifier).")
                }
                if day.coverage != "complete" {
                    note(day.coverage == "partial" ? "Some calendars are missing. Check Plan on your Mac." :
                         "Open Plan on your Mac to refresh today’s calendar.")
                }
                timeline(day.timeline(at: now)).disabled(!calendarEnabled)
                WorkPaging(offset: $offset, more: day.more).disabled(!calendarEnabled)
            } else {
                dateHeader(now.formatted(.dateTime.weekday(.wide).month(.abbreviated).day()), at: now)
                switch agenda.state {
                case .loading: ProgressView("Loading schedule…")
                case .locked:
                    DisclosureGroup {
                        note(MobileWorkState.controlsInstructions + " Then refresh Plan.")
                    } label: {
                        Label("Show your Mac calendar", systemImage: "calendar.badge.plus").frame(minHeight: 44)
                    }
                    .accessibilityIdentifier("plan.calendarAccess")
                case .legacy: note("Update Orbit on your Mac to see your schedule.")
                default:
                    Button("Retry schedule", systemImage: "arrow.clockwise") { device.work.revision += 1 }
                        .frame(minHeight: 44)
                }
            }
        }
    }

    private func dateHeader(_ title: String, at date: Date) -> some View {
        let day = Text(verbatim: title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
        let clock = Text(date, format: .dateTime.hour().minute().timeZone()).foregroundStyle(theme.secondary)
        return ViewThatFits(in: .horizontal) {
            HStack { day; Spacer(); clock }
            VStack(alignment: .leading) { day; clock }
        }
    }

    @ViewBuilder private func timeline(_ day: PlanAgenda.Timeline) -> some View {
        if !day.earlier.isEmpty {
            DisclosureGroup("Earlier today (\(day.earlier.count))", isExpanded: $earlier) {
                ForEach(day.earlier) { entry($0, marker: nil) }
            }.font(.subheadline).padding(.vertical, 6)
        } else if day.remaining.isEmpty {
            note("No scheduled items to show.")
        }
        ForEach(day.remaining) { item in
            entry(item, marker: item.id == day.current ? "Now" : item.id == day.next ? "Next" : nil)
        }
    }

    @ViewBuilder private func entry(_ item: WorkPreview, marker: String?) -> some View {
        let active = marker == "Now"
        let row = HStack(spacing: 12) {
            Capsule().fill(active ? theme.accent : theme.border).frame(width: 3)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    if let marker { Text(verbatim: marker).bold().foregroundStyle(theme.accent) }
                    Text(verbatim: item.time ?? "").monospacedDigit().foregroundStyle(theme.secondary)
                }.font(.subheadline)
                Text(verbatim: item.title).font(active ? .title3.bold() : .headline).foregroundStyle(theme.primary)
            }
            Spacer(minLength: 0)
            if item.address != nil {
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(theme.secondary)
            }
        }.padding(.vertical, 8).padding(.horizontal, 12)
            .background(active ? theme.surface : Color.clear, in: RoundedRectangle(cornerRadius: 14))
            .contentShape(Rectangle())
        if item.address != nil {
            Button { selected = item } label: { row }.buttonStyle(.plain)
        } else {
            row.accessibilityElement(children: .combine)
        }
    }

    private func note(_ text: String) -> some View {
        Text(verbatim: text).font(.subheadline).foregroundStyle(theme.secondary)
    }

    @ViewBuilder private func sites(_ agenda: PlanAgenda) -> some View {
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
    }
}

private struct PlanAttention: View {
    let device: Device
    let revision: Int?
    @Environment(\.orbitTheme) private var theme
    @State private var page: HomePage?
    @State private var failed = false
    @State private var expanded = Set<String>()
    @State private var sideFilters: [Data: SideFilter] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let page {
                let stacks = page.stacks()
                ForEach(["Needs you", "Working", "Recent · Idle"], id: \.self) { lane in
                    let families = stacks.filter { $0.section == lane }
                    if !families.isEmpty {
                        let style = homeLaneStyle(lane, theme: theme)
                        Label(lane, systemImage: style.symbol).font(.headline).foregroundStyle(style.tint)
                            .accessibilityAddTraits(.isHeader).padding(.top, 6)
                        ForEach(families.prefix(expanded.contains(lane) ? families.count : 3), id: \.location) { stack in
                            HomeDraftBadges(device: device, stack: stack) { badges in
                                HomeFamilyCard(stack: stack, theme: theme,
                                               selection: stack.primary == nil ? .constant(.all) : $sideFilters[stack.id],
                                               showToggle: true, openDisabled: device.navigating || device.pendingStart != nil,
                                               draftStatus: { badges[$0.id] }, open: { card in
                                    Task { await device.openThread(card.session, fromWork: true) }
                                }, compact: true)
                            }
                        }
                        if families.count > 3 {
                            Button(expanded.contains(lane) ? "Show fewer" : "Show \(families.count - 3) more") {
                                if expanded.contains(lane) { expanded.remove(lane) } else { expanded.insert(lane) }
                            }.frame(minHeight: 44)
                        }
                    }
                }
                if stacks.allSatisfy({ $0.section == "Previous work" }) {
                    Text("No active or recent sessions").foregroundStyle(theme.secondary)
                }
                if page.nextOffset != nil {
                    Button("See more on Home") {
                        Task {
                            let pinned = device.home?.pinnedOnly == true
                            if await device.showPinned(false) {
                                device.showDestination(.home, homeRefreshed: pinned)
                            } else { device.work.notice = "Couldn’t load Home. Try again." }
                        }
                    }.frame(minHeight: 44).disabled(device.navigating)
                }
            } else if failed {
                Button("Retry sessions", systemImage: "arrow.clockwise") { device.work.revision += 1 }
            } else {
                ProgressView("Loading sessions…")
            }
        }
        .task(id: revision) {
            guard let revision else { return }
            do {
                let latest = try await device.planSessions()
                guard !Task.isCancelled, self.revision == revision else { return }
                if page != latest { page = latest }
                failed = false
            } catch {
                guard !Task.isCancelled else { return }
                page = nil
                failed = true
            }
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
