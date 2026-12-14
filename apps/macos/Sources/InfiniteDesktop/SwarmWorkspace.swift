import SwiftUI
import InfiniteCore

extension View {
    func swarmColumn() -> some View {
        frame(maxWidth: 680, alignment: .leading)
            .padding(.horizontal, 24)
            .frame(maxWidth: .infinity)
    }
}

struct SwarmEmptyView: View {
    @ObservedObject var app: AppModel

    var body: some View {
        if !app.connected || app.teamsDisplayStale {
            ContentUnavailableView {
                Label("Runs unavailable", systemImage: "wifi.exclamationmark")
            } actions: {
                Button("Retry") { Task { await app.refresh() } }
            }
        } else if !app.teamsLoaded {
            ProgressView("Loading runs…")
        } else {
            ContentUnavailableView {
                Label("No runs yet", systemImage: "person.3")
            } actions: {
                if app.isOwner {
                    Button("New team") { app.showingCreateTeam = true }.buttonStyle(.borderedProminent)
                }
            }
        }
    }
}

struct SwarmWorkspace<Controls: View>: View {
    @ObservedObject var app: AppModel
    @ObservedObject var model: TeamModel
    let team: TeamRun
    let controls: Controls
    @State private var selectedID: String?
    @State private var showAgents = true
    @State private var showPopover = false

    var body: some View {
        let agents = SwarmAgent.roster(for: team, sessions: app.sessionsByID)
        let selected = agents.first { $0.id == selectedID }
        let plan = SwarmPlan(team: team, agents: agents)
        GeometryReader { area in
            let wide = area.size.width >= 780
            let spacing: CGFloat = area.size.height < 680 ? 16 : 24
            VStack(spacing: 0) {
                header(agents, wide: wide)
                Divider().overlay(Palette.line)
                freshness
                HStack(spacing: 0) {
                    VStack(spacing: 0) {
                        ScrollView {
                            VStack(alignment: .leading, spacing: spacing) {
                                if let selected {
                                    SwarmAgentDetail(app: app, team: team, agent: selected, plan: plan) {
                                        selectedID = $0
                                    }
                                } else {
                                    SwarmThread(app: app, team: team, agents: agents, plan: plan, showsActivity: !wide || !showAgents) {
                                        selectedID = $0
                                    }
                                }
                            }
                            .swarmColumn()
                            .padding(.vertical, spacing)
                        }
                        .id(selected?.id)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        controls.disabled(!app.connected || model.behind || !app.teamsFresh)
                    }
                    if wide && showAgents {
                        Divider().overlay(Palette.line)
                        roster(agents)
                            .frame(width: 288)
                            .background(Palette.sidebar)
                    }
                }
            }
        }
        .onChange(of: team.revision) { _, _ in selectedID = nil }
    }

    private func header(_ agents: [SwarmAgent], wide: Bool) -> some View {
        let visible = wide ? showAgents : showPopover
        let requests = agents.filter { $0.state.needsInput }.count
        return HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(team.title).font(.system(size: 15, weight: .semibold)).lineLimit(1).help(team.title)
                    Text(team.statusLabel).font(.callout).foregroundStyle(teamColor(team)).lineLimit(1).help(team.statusLabel)
                }
                HStack(spacing: 6) {
                    Text(app.projectName(team.projectID))
                    if let mission = app.board.items.first(where: { $0.kind == .mission && $0.id == team.missionID }) {
                        Button(mission.title) { app.openMission(mission.id) }.buttonStyle(.link)
                    }
                    if !team.linearIssue.isEmpty { Text("/"); Text(team.linearIssue) }
                    if !team.branch.isEmpty {
                        Image(systemName: "arrow.triangle.branch")
                        Text(team.branch).truncationMode(.middle)
                    }
                }.font(.caption).lineLimit(1).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Button { app.openTeam(team.id) } label: {
                Image(systemName: "info.circle").frame(width: 32, height: 32).contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Run details")
            .help("Run details, decisions and controls")
            Button {
                if wide { showAgents.toggle() } else { showPopover.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "sidebar.right")
                    if !wide || !showAgents {
                        Text("Agents \(agents.count)").monospacedDigit()
                        if requests > 0 { Image(systemName: "exclamationmark.bubble").foregroundStyle(Palette.attention) }
                    }
                }
                .frame(minWidth: 32, minHeight: 32)
                .fixedSize()
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(visible ? "Hide agents" : "Show agents")
            .accessibilityValue("\(agents.count) agents, \(requests) waiting for input")
            .help(visible ? "Hide agents" : "Show agents")
            .keyboardShortcut("i", modifiers: [.command, .option])
            .popover(isPresented: $showPopover, arrowEdge: .bottom) {
                roster(agents).frame(width: 280, height: 360).ayuDark()
            }
        }
        .padding(.horizontal, 24).padding(.vertical, 12)
    }

    private func roster(_ agents: [SwarmAgent]) -> some View {
        ScrollView {
            SwarmRoster(agents: agents, selectedID: selectedID, select: { id in
                selectedID = id == selectedID ? nil : id
                showPopover = false
            }, openSession: { id in
                showPopover = false
                app.openSession(id)
            })
            .padding(.horizontal, 12).padding(.vertical, 20)
        }
    }

    @ViewBuilder private var freshness: some View {
        if !app.connected || app.sessionsDisplayStale || app.teamsDisplayStale || model.displayStale || model.loadError != nil {
            HStack(spacing: 8) {
                Label("Updates paused. Showing the last known state.", systemImage: "wifi.exclamationmark")
                    .font(.caption).foregroundStyle(Palette.attention)
                Spacer()
                Button("Retry") {
                    Task {
                        await app.refresh()
                        if app.selectedTeamID == model.id { await model.retryLoad() }
                    }
                }.controlSize(.small).disabled(model.isRetrying)
            }.padding(.horizontal, 20).padding(.vertical, 8)
        } else if !model.isLoaded || model.behind {
            ProgressView("Refreshing run…").controlSize(.small).padding(8)
        }
    }
}

private struct SwarmAgentDetail: View {
    @ObservedObject var app: AppModel
    let team: TeamRun
    let agent: SwarmAgent
    let plan: SwarmPlan
    let inspect: (String?) -> Void

    var body: some View {
        let member = team.member(agent.id) ?? .null
        VStack(alignment: .leading, spacing: 24) {
            Button { inspect(nil) } label: { Label("Back to run", systemImage: "chevron.left") }
                .buttonStyle(.borderless).keyboardShortcut(.escape, modifiers: [])
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 12) {
                    Text(agent.title).font(.title3.weight(.semibold)).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let session = agent.session {
                        Button("Open session") { app.openSession(session.id) }
                            .glassButton(prominent: agent.state.needsInput).fixedSize()
                    } else {
                        Text(agent.state == .queued ? "No session yet" : "Session unavailable")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 16) { metadata }
                    VStack(alignment: .leading, spacing: 6) { metadata }
                }
                .font(.callout).foregroundStyle(.secondary)
                HStack(spacing: 8) {
                    SwarmAgentGlyph(state: agent.state)
                    SwarmAgentStatus(state: agent.state)
                    Spacer()
                    Text(shortAge(agent.lastActivityAt)).monospacedDigit().font(.caption)
                        .foregroundStyle(.secondary).help(teamDate(agent.lastActivityAt))
                }
                if !agent.activity.isEmpty { Text(agent.activity).textSelection(.enabled) }
            }
            if let task = agent.assignment {
                let instructions = task["instructions"].string
                if !instructions.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Assignment").font(.headline)
                        Text(instructions).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
                if let node = plan.nodes.first(where: { $0.owner?.id == agent.id }) {
                    links("Depends on", plan.prerequisites(for: node))
                    links("Required by", plan.dependents(of: node))
                }
                let paths = task["paths"].array.map(\.string)
                if !paths.isEmpty {
                    DisclosureGroup("Assigned paths (\(paths.count))") {
                        Text(paths.joined(separator: "\n")).font(.system(.caption, design: .monospaced))
                            .frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                    }
                }
            }
            let summary = member["report"]["summary"].string
            if !summary.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Agent report").font(.headline)
                    Text(summary).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var metadata: some View {
        Label(agent.roleLabel, systemImage: "person")
        if !agent.model.isEmpty { Label(agent.model, systemImage: "cpu") }
        if let location = agent.location {
            Label(location.capitalized, systemImage: location == "cloud" ? "cloud" : "laptopcomputer")
        }
    }

    @ViewBuilder private func links(_ title: String, _ nodes: [SwarmPlan.Node]) -> some View {
        if !nodes.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                ForEach(nodes) { node in
                    let row = HStack(spacing: 8) {
                        SwarmTaskGlyph(node: node)
                        Text(node.title).lineLimit(2).help(node.title)
                        Spacer(minLength: 0)
                        Text(node.status.capitalizedFirst).font(.callout).foregroundStyle(.secondary)
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                            .frame(width: 12).opacity(node.owner == nil ? 0 : 1).accessibilityHidden(true)
                    }
                    .frame(minHeight: 32).contentShape(Rectangle())
                    if let owner = node.owner {
                        Button { inspect(owner.id) } label: { row }
                            .buttonStyle(.plain).help("Inspect \(owner.title)")
                    } else { row }
                }
            }
        }
    }
}
