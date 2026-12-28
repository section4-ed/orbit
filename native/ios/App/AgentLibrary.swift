import SwiftUI

struct AgentTemplateList: View {
    @Environment(\.orbitTheme) private var theme
    @State private var query = ""
    let device: Device
    let templates: [WorkTemplate]

    var body: some View {
        Text("Orbit Managed Agent Templates").font(.title3.bold())
        TextField("Search templates", text: $query)
            .textFieldStyle(.roundedBorder).submitLabel(.search)
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = templates.filter {
            search.isEmpty || [$0.name, $0.category, $0.summary, $0.scope].joined(separator: " ").localizedCaseInsensitiveContains(search)
        }
        if matches.isEmpty {
            ContentUnavailableView.search(text: search)
        }
        let groups = Dictionary(grouping: matches, by: \.category)
        let categories = templates.reduce(into: [String]()) { keys, template in
            if !keys.contains(template.category), groups[template.category] != nil { keys.append(template.category) }
        }
        ForEach(categories, id: \.self) { category in
            Text(category).font(.headline).foregroundStyle(theme.accent)
                .padding(.top, 8).accessibilityAddTraits(.isHeader)
            ForEach(groups[category] ?? []) { template in
                VStack(alignment: .leading, spacing: 6) {
                    Text(template.name).font(.headline)
                    Text(template.summary).font(.subheadline).foregroundStyle(theme.secondary)
                    if let draft = device.tabDraft, draft.tab == .agents {
                        Button {
                            guard !draft.message.hasContent else { return }
                            draft.message.text = template.prompt
                            draft.notice = "Review your request before starting the interview."
                        } label: {
                            Label("Customize in chat", systemImage: "square.and.pencil").frame(minHeight: 44)
                        }.disabled(!draft.choices.interviews || device.navigating || device.pendingStart != nil ||
                                   draft.message.hasContent || draft.message.loading || draft.message.isDictating)
                    }
                }
                .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(theme.surface, in: RoundedRectangle(cornerRadius: 16))
            }
        }
    }
}

struct AgentScorecard: View {
    @Environment(\.orbitTheme) private var theme
    let week: WorkWeek

    var body: some View {
        Text("Orbit Managed").font(.title3.bold())
        let totals = week.totals
        Text("Since Monday · \(totals.count) of \(week.rows.count) agents included")
            .font(.subheadline).foregroundStyle(theme.secondary)
        Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 14) {
            GridRow {
                metric("Estimated ROI", percent(totals.roi))
                metric("Net value", dollars(totals.net))
            }
            GridRow {
                metric("Time saved", hours(totals.saved))
                metric("Est. API cost", dollars(totals.cost))
            }
        }
        .padding(16).background(theme.surface, in: RoundedRectangle(cornerRadius: 16))
        Text(totals.count == 0 ? "Mark useful results and set minutes saved on your Mac to estimate ROI for priced runs." :
                "\(totals.useful) useful outcomes. Costs use API list prices.")
            .font(.footnote).foregroundStyle(theme.secondary)
        ForEach(week.rows) { row in
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(row.title).font(.headline)
                    Spacer()
                    if let roi = row.roi { Text(percent(roi)).bold() }
                }
                Text(row.reason ?? "\(row.useful ?? 0) useful outcomes")
                    .font(.footnote).foregroundStyle(theme.secondary)
                if let runs = row.runs { LabeledContent("Runs", value: String(runs)) }
                if row.runtime != nil { LabeledContent("Agent hours", value: hours(row.runtime)) }
                if row.cost != nil { LabeledContent("Est. API cost", value: dollars(row.cost)) }
                if row.saved != nil { LabeledContent("Time saved", value: hours(row.saved)) }
                if row.net != nil { LabeledContent("Net value", value: dollars(row.net)) }
            }
            .font(.subheadline).monospacedDigit().padding(16)
            .background(theme.surface, in: RoundedRectangle(cornerRadius: 16))
        }
    }

    private func metric(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.footnote).foregroundStyle(theme.secondary)
            Text(value).font(.title3.bold()).monospacedDigit()
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func hours(_ ms: Double?) -> String {
        guard let ms else { return "—" }
        return Duration.milliseconds(ms).formatted(.units(allowed: [.hours, .minutes], width: .narrow))
    }

    private func dollars(_ value: Double?) -> String { value?.formatted(.currency(code: "USD")) ?? "—" }
    private func percent(_ value: Double?) -> String { value?.formatted(.percent.precision(.fractionLength(0...1))) ?? "—" }
}
