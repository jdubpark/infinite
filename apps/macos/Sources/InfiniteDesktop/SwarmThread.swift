import SwiftUI
import InfiniteCore

struct SwarmThread: View {
    @ObservedObject var app: AppModel
    let team: TeamRun
    let agents: [SwarmAgent]
    let plan: SwarmPlan
    let showsActivity: Bool
    let inspect: (String) -> Void
    @State private var showRequest = false
    @State private var expandedPlan: Bool?
    @State private var eventLimit = 4

    private var planVisible: Bool { expandedPlan ?? (team.tasks.count <= 6) }

    var body: some View {
        request
        interruptions
        taskPlan
        if showsActivity { working }
        evidence
        history
    }

    @ViewBuilder private var request: some View {
        if !team.objective.isEmpty {
            let long = team.objective.count > 180 || team.objective.split(separator: "\n", omittingEmptySubsequences: false).count > 3
            HStack {
                Spacer(minLength: 40)
                VStack(alignment: .trailing, spacing: 4) {
                    Text(team.objective).lineLimit(long && !showRequest ? 3 : nil)
                        .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12))
                    if long {
                        Button(showRequest ? "Show less" : "Full request") { showRequest.toggle() }
                            .buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    @ViewBuilder private var interruptions: some View {
        ForEach(agents.filter { $0.state.needsInput }) { agent in
            if let session = agent.session {
                let hasSummary = !agent.activity.isEmpty && agent.activity != agent.title
                let message = hasSummary ? agent.activity : "This agent needs your input."
                action(agent.title, message, "Open session") {
                    app.openSession(session.id)
                }
            }
        }
        let decisions = team.swarmDecisions
        if let first = decisions.first {
            let label = decisions.count == 1 ? "Decision needed" : "\(decisions.count) decisions needed"
            action(label, first["question"].string, team.managedByMission ? "Open mission" : "Review") {
                if team.managedByMission { app.openMission(team.missionID) } else { app.openTeam(team.id) }
            }
        }
        if !team.reason.isEmpty {
            Text(team.reason).foregroundStyle(Palette.attention).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        let waits = team.value["waitReasons"].array.filter { wait in
            if wait["kind"].string == "owner-decision" { return false }
            if wait["kind"].string == "provider-prompt" && agents.contains(where: {
                $0.id == wait["memberId"].string && $0.state == .prompt
            }) { return false }
            return !wait["summary"].string.isEmpty && wait["summary"].string != team.reason
        }
        if let first = waits.first {
            VStack(alignment: .leading, spacing: 8) {
                Label(first["summary"].string, systemImage: "clock").textSelection(.enabled)
                if waits.count > 1 {
                    DisclosureGroup("\(waits.count - 1) more reasons") {
                        ForEach(Array(waits.dropFirst().enumerated()), id: \.offset) { _, wait in
                            Text(wait["summary"].string).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                        }
                    }
                }
            }.font(.callout).foregroundStyle(.secondary)
        }
    }

    private func action(_ label: String, _ message: String, _ title: String, perform: @escaping () -> Void) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(label).font(.callout.weight(.medium)).foregroundStyle(Palette.attention)
                    .lineLimit(2).help(label).accessibilityLabel("Needs input, \(label)")
                Text(message).lineLimit(3).textSelection(.enabled).help(message)
            }
            Spacer(minLength: 0)
            Button(title, action: perform).controlSize(.small).fixedSize()
        }
        .padding(16)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Palette.attention.opacity(0.32)))
    }

    @ViewBuilder private var working: some View {
        let visibleOwners = planVisible ? Set(plan.nodes.compactMap { $0.owner?.id }) : []
        let busy = agents.filter { $0.state == .working && !$0.activity.isEmpty && !visibleOwners.contains($0.id) }
        if !busy.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text("Working").font(.callout.weight(.medium)).foregroundStyle(.secondary)
                ForEach(busy) { agent in
                    Button { inspect(agent.id) } label: {
                        HStack(spacing: 8) {
                            SwarmAgentGlyph(state: agent.state)
                            Text(agent.title).fontWeight(.medium).lineLimit(1)
                            Text(agent.activity).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                            Spacer(minLength: 0)
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain).help(agent.activity)
                }
            }
        }
    }

    @ViewBuilder private var taskPlan: some View {
        if !team.tasks.isEmpty {
            let progress = team.progress
            VStack(alignment: .leading, spacing: 12) {
                Button { expandedPlan = !planVisible } label: {
                    HStack(spacing: 8) {
                        Text("Plan").font(.headline)
                        if !planVisible {
                            Text("\(progress.integrated) of \(progress.total) integrated")
                                .foregroundStyle(.secondary).monospacedDigit()
                        }
                        Image(systemName: planVisible ? "chevron.down" : "chevron.right")
                            .font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 20).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(planVisible ? "Expanded" : "Collapsed")
                if planVisible {
                    SwarmPlanView(plan: plan, showsActivity: showsActivity, inspect: inspect)
                }
            }
        }
    }

    @ViewBuilder private var evidence: some View {
        let checks = team.currentChecks
        if !checks.isEmpty || team.currentVerdict != nil {
            VStack(alignment: .leading, spacing: 8) {
                if !checks.isEmpty {
                    let passed = checks.filter { $0["status"].string == "passed" }.count
                    let failed = checks.contains { ["failed", "interrupted"].contains($0["status"].string) }
                    DisclosureGroup {
                        ForEach(Array(checks.enumerated()), id: \.offset) { _, check in
                            HStack {
                                Text(TeamRun.commandLine(check["command"])).font(.system(.caption, design: .monospaced))
                                    .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                                Spacer()
                                Text(check["status"].string.capitalizedFirst).font(.caption)
                            }.padding(.top, 6)
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Text("Host checks").fontWeight(.medium)
                            Text("\(passed) of \(checks.count) passed").monospacedDigit().foregroundStyle(.secondary)
                            if failed { Text("Failed or interrupted").foregroundStyle(Palette.error) }
                        }
                    }
                }
                if let verdict = team.currentVerdict {
                    HStack(spacing: 8) {
                        Text("Reviewer report").fontWeight(.medium)
                        Text(verdict.replacingOccurrences(of: "-", with: " ").capitalizedFirst).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    @ViewBuilder private var history: some View {
        let events = team.events
        if !events.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("History").font(.headline).padding(.bottom, 8)
                ForEach(Array(events.indices.suffix(eventLimit).reversed()), id: \.self) { index in
                    let event = events[index]
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(event["text"].string).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        Text(shortAge(event["at"].string)).monospacedDigit().font(.caption).foregroundStyle(.secondary)
                            .fixedSize().help(teamDate(event["at"].string))
                    }
                    .padding(.leading, 24).padding(.vertical, 6).frame(minHeight: 32, alignment: .leading)
                    .background(alignment: .topLeading) {
                        VStack(spacing: 0) {
                            Rectangle().fill(index == events.count - 1 ? Color.clear : Palette.line).frame(width: 1, height: 13)
                            Circle().fill(Palette.secondary).frame(width: 6, height: 6)
                            Rectangle().fill(index > max(0, events.count - eventLimit) ? Palette.line : Color.clear).frame(width: 1)
                        }.frame(width: 16).accessibilityHidden(true)
                    }
                }
                if events.count > eventLimit {
                    Button("Earlier events") { eventLimit += 20 }.buttonStyle(.link).font(.callout)
                        .padding(.leading, 24).padding(.top, 4)
                }
            }
        }
    }
}
