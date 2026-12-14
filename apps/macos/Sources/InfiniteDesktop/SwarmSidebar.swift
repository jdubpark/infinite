import SwiftUI
import InfiniteCore

extension TeamRun {
    var swarmDecisions: [JSON] { finished ? [] : openDecisions }
}

struct SwarmIndex {
    struct Row: Identifiable {
        let team: TeamRun
        let requests: Int
        let active: Int
        var id: String { team.id }
        var status: String {
            if requests > 0 { return requests == 1 ? "1 agent needs input" : "\(requests) agents need input" }
            let count = team.swarmDecisions.count
            if count > 0 { return count == 1 ? "1 decision" : "\(count) decisions" }
            return team.statusLabel
        }
    }

    private(set) var attention: [Row] = []
    private(set) var ongoing: [Row] = []
    private(set) var review: [Row] = []
    private(set) var recent: [Row] = []
    var firstID: String? { attention.first?.id ?? ongoing.first?.id ?? review.first?.id ?? recent.first?.id }

    init(teams: [TeamRun], sessions: [String: AgentSession]) {
        for team in teams {
            var active = 0, requests = 0
            for member in team.members where member["revision"].int == team.revision {
                let session = sessions[member["sessionId"].string]
                if team.finished && session?.running != true { continue }
                let state = SwarmAgent.state(for: member, in: team, session: session)
                if state.needsInput { requests += 1 }
                if state.needsInput || [.working, .waiting, .inReview, .queued].contains(state) { active += 1 }
            }
            let row = Row(team: team, requests: requests, active: active)
            if requests > 0 || team.needsYou || !team.swarmDecisions.isEmpty || team.typedStatus == .blocked {
                attention.append(row)
            } else if team.typedStatus == .readyForReview {
                review.append(row)
            } else if team.finished {
                recent.append(row)
            } else {
                ongoing.append(row)
            }
        }
        attention.sort { $0.requests > 0 && $1.requests == 0 }
        recent.sort { $0.team.lastActivityAt > $1.team.lastActivityAt }
    }
}

struct SwarmSidebar: View {
    @ObservedObject var app: AppModel
    let query: String
    @State private var showRecent = false

    var body: some View {
        let index = SwarmIndex(teams: app.teams.filter(matches), sessions: app.sessionsByID)
        if index.firstID == nil {
            if !query.isEmpty {
                Text("No matching runs").foregroundStyle(.secondary)
            }
        } else {
            section("Needs attention", index.attention)
            section("In progress", index.ongoing)
            section("Ready for review", index.review, showsStatus: false)
            if !index.recent.isEmpty {
                if query.isEmpty {
                    Section(isExpanded: $showRecent) {
                        rows(index.recent)
                    } header: { Text("Ended") }
                    .onChange(of: index.recent.contains { $0.id == app.selectedTeamID }, initial: true) { _, selected in
                        if selected { showRecent = true }
                    }
                } else {
                    section("Ended", index.recent)
                }
            }
        }
    }

    private func matches(_ team: TeamRun) -> Bool {
        if query.isEmpty { return true }
        let fields = [team.title, app.projectName(team.projectID), team.branch, team.linearIssue, team.statusLabel]
        if fields.contains(where: { $0.localizedCaseInsensitiveContains(query) }) { return true }
        if team.tasks.contains(where: { $0["title"].string.localizedCaseInsensitiveContains(query) }) { return true }
        return team.members.contains { member in
            guard member["revision"].int == team.revision else { return false }
            return [member["title"].string, TeamRun.roleName(member["role"].string), member["modelProfile"]["label"].string,
                    providerName(member["provider"].string)].contains { $0.localizedCaseInsensitiveContains(query) }
        }
    }

    @ViewBuilder private func section(_ title: String, _ runs: [SwarmIndex.Row], showsStatus: Bool = true) -> some View {
        if !runs.isEmpty {
            Section(title) { rows(runs, showsStatus: showsStatus) }
        }
    }

    private func rows(_ runs: [SwarmIndex.Row], showsStatus: Bool = true) -> some View {
        ForEach(runs) { row in
            let team = row.team
            let selected = app.selectedTeamID == row.id
            let project = app.projectName(team.projectID)
            let age = shortAge(team.lastActivityAt)
            let status = row.requests == 1 ? "Needs input" : row.status
            let hasMetadata = !project.isEmpty || (showsStatus && !status.isEmpty)
            let active = row.active == 1 ? "1 active agent" : "\(row.active) active agents"
            let details = [team.title, project, row.status, swarmUpdateLabel(age), active]
                .filter { !$0.isEmpty }

            HStack(alignment: .top, spacing: 8) {
                statusGlyph(row)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(team.title).font(.system(size: 13, weight: .medium)).lineLimit(1)
                            .foregroundStyle(selected ? Palette.selectedText : Palette.text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if !age.isEmpty {
                            Text(age).font(.caption).monospacedDigit().foregroundStyle(Palette.secondary)
                                .fixedSize()
                        }
                    }
                    if hasMetadata {
                        HStack(spacing: 8) {
                            Text(project).foregroundStyle(Palette.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if showsStatus && !status.isEmpty {
                                Text(status).foregroundStyle(statusColor(row)).layoutPriority(1)
                            }
                        }
                        .font(.caption).lineLimit(1)
                    }
                }
            }
            .frame(minHeight: hasMetadata ? 48 : 32)
            .listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
            .listRowBackground(selected ? Palette.selection : Color.clear)
            .help((details + [team.branch, team.summaryLine].filter { !$0.isEmpty }).joined(separator: " · "))
            .accessibilityElement(children: .combine)
            .accessibilityLabel(details.joined(separator: ", "))
            .tag("swarm:" + row.id)
        }
    }

    @ViewBuilder private func statusGlyph(_ row: SwarmIndex.Row) -> some View {
        if row.requests > 0 || row.team.needsYou || !row.team.swarmDecisions.isEmpty {
            SwarmStatusSymbol(name: "exclamationmark.bubble", color: Palette.attention)
        } else {
            switch row.team.typedStatus {
            case .readyForReview:
                SwarmStatusSymbol(name: "magnifyingglass", color: Palette.review)
            case .merged:
                SwarmStatusSymbol(name: "text.bubble", color: Palette.secondary)
            case .unknown:
                SwarmStatusSymbol(name: "questionmark.circle", color: Palette.secondary)
            default:
                StatusGlyph(team: row.team, size: 12).frame(width: 16, height: 16)
            }
        }
    }

    private func statusColor(_ row: SwarmIndex.Row) -> Color {
        if row.requests > 0 || row.team.needsYou || !row.team.swarmDecisions.isEmpty { return Palette.attention }
        switch row.team.typedStatus {
        case .blocked: return Palette.error
        case .readyForReview: return Palette.review
        default: return Palette.secondary
        }
    }
}
