import InfiniteCore
import SwiftUI

func swarmUpdateLabel(_ age: String) -> String {
    guard !age.isEmpty else { return "" }
    return age == "now" ? "Updated just now" : "Updated \(age) ago"
}

extension SwarmAgent {
    var roleLabel: String { TeamRun.roleName(role).replacingOccurrences(of: "-", with: " ") }
}

struct SwarmRoster: View {
    let agents: [SwarmAgent]
    let selectedID: String?
    let select: (String) -> Void
    let openSession: (String) -> Void

    var body: some View {
        let requests = agents.filter { $0.state.needsInput }
        let others = agents.filter { !$0.state.needsInput }
        let ordered = requests + others.filter(isCoordinator) + others.filter { !isCoordinator($0) }
        let nonQueued = agents.filter { $0.state != .queued }
        let allCloud = !nonQueued.isEmpty && nonQueued.allSatisfy { $0.location == "cloud" }

        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text("Agents")
                Text("\(agents.count)").monospacedDigit()
                Spacer(minLength: 4)
                if allCloud {
                    Image(systemName: "cloud")
                        .font(.system(size: 12, weight: .medium))
                        .frame(width: 16, height: 16)
                        .help("Cloud execution for all non-queued agents")
                        .accessibilityLabel("Cloud execution for all non-queued agents")
                }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 8)
            .padding(.bottom, 6)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)

            if agents.isEmpty {
                Text("No agents to show").font(.caption).foregroundStyle(.secondary)
                    .padding(.horizontal, 8)
            }

            ForEach(ordered) { agent in
                let location = allCloud && agent.location == "cloud" ? nil : agent.location?.capitalized
                SwarmRosterRow(agent: agent, selected: selectedID == agent.id, location: location,
                               select: { select(agent.id) }, openSession: openSession)
            }
        }
    }

    private func isCoordinator(_ agent: SwarmAgent) -> Bool {
        agent.role == "coordinator" || agent.role == "project-manager"
    }
}

private struct SwarmRosterRow: View {
    let agent: SwarmAgent
    let selected: Bool
    let location: String?
    let select: () -> Void
    let openSession: (String) -> Void
    @State private var hovering = false

    var body: some View {
        let age = shortAge(agent.lastActivityAt)
        let visibleAge = agent.state == .working || agent.state.needsInput ? age : ""
        let activity = agent.state == .working ? agent.activity : ""
        let details = [agent.title, agent.state.rawValue, agent.activity, swarmUpdateLabel(age),
                       agent.roleLabel, agent.model, agent.location?.capitalized ?? ""].filter { !$0.isEmpty }

        HStack(spacing: 8) {
            Button(action: select) {
                HStack(alignment: .top, spacing: 8) {
                    SwarmAgentGlyph(state: agent.state)
                    if agent.state.needsInput || !activity.isEmpty {
                        stackedLabels(age: visibleAge, activity: activity)
                    } else {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                title.fixedSize()
                                Spacer(minLength: 0)
                                status
                                ageLabel(visibleAge)
                            }
                            stackedLabels(age: visibleAge, activity: activity)
                        }
                    }
                }
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(details.joined(separator: " · "))
            .accessibilityLabel(details.joined(separator: ", "))
            .accessibilityAddTraits(selected ? .isSelected : [])

            if agent.state.needsInput, let sessionID = agent.session?.id, !sessionID.isEmpty {
                Button { openSession(sessionID) } label: {
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Palette.secondary)
                        .frame(width: 28, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .help("Open session")
                .accessibilityLabel("Open session for \(agent.title)")
            }
        }
        .padding(.horizontal, 8)
        .background(selected ? Palette.selection : hovering ? Palette.hover : Color.clear,
                    in: RoundedRectangle(cornerRadius: 5))
        .onHover { hovering = $0 }
    }

    private var title: some View {
        Text(agent.title).font(.system(size: 13, weight: .medium))
            .foregroundStyle(selected ? Palette.selectedText : Palette.text)
    }

    private var status: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            SwarmAgentStatus(state: agent.state)
            if let location {
                Text(location).font(.caption).foregroundStyle(Palette.secondary).fixedSize()
            }
        }
    }

    private func stackedLabels(age: String, activity: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                title.lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ageLabel(age)
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                status
                if !activity.isEmpty {
                    Text(activity).font(.caption).foregroundStyle(Palette.secondary).lineLimit(1)
                }
            }
        }
    }

    @ViewBuilder private func ageLabel(_ age: String) -> some View {
        if !age.isEmpty {
            Text(age).font(.caption).monospacedDigit().foregroundStyle(Palette.secondary).fixedSize()
        }
    }
}

struct SwarmStatusSymbol: View {
    let name: String
    let color: Color

    var body: some View {
        Image(systemName: name)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(color)
            .frame(width: 16, height: 16)
            .accessibilityHidden(true)
    }
}

struct SwarmAgentGlyph: View {
    let state: SwarmAgent.State

    var body: some View {
        let name = switch state {
        case .prompt, .input: "exclamationmark.bubble"
        case .inReview: "magnifyingglass"
        case .working: "circle.dotted"
        case .waiting: "pause.circle"
        case .queued: "clock"
        case .reported: "text.bubble"
        case .stopped: "stop.circle"
        case .fault: "exclamationmark.triangle"
        case .unknown: "questionmark.circle"
        }
        SwarmStatusSymbol(name: name, color: state.swarmStatusColor)
    }
}

struct SwarmAgentStatus: View {
    let state: SwarmAgent.State

    var body: some View {
        Text(state.rawValue).font(.caption.weight(.medium)).foregroundStyle(state.swarmStatusColor)
            .fixedSize(horizontal: true, vertical: false)
    }
}

private extension SwarmAgent.State {
    var swarmStatusColor: Color {
        switch self {
        case .prompt, .input: Palette.attention
        case .fault: Palette.error
        default: Palette.secondary
        }
    }
}
