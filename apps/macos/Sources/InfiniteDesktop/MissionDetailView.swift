import SwiftUI
import InfiniteCore

struct MissionDetailView: View {
    @ObservedObject var app: AppModel
    @ObservedObject var model: MissionModel
    @State private var confirmCancel = false
    @State private var confirmDiscard = false
    private func repoName(_ id: String) -> String { app.projectGroups.repoName(id) ?? app.projectName(id) }

    var body: some View {
        VStack(spacing: 0) {
            header.padding(.horizontal, 14).padding(.vertical, 10)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    switch model.loadState {
                    case .loading(_, let error):
                        loadingContent(error: error)
                    case .loaded(let mission):
                        if !mission.reason.isEmpty { note(mission.reason, color: mission.status == "blocked" ? Palette.error : Palette.attention) }
                        decisions(mission)
                        result(mission)
                        subtasks(mission)
                        request(mission)
                        history(mission)
                    }
                }.padding(20).frame(maxWidth: 900, alignment: .leading)
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            Divider()
            composer.padding(12)
        }
        .background(Palette.background)
        .onAppear { model.startPolling() }
        .onDisappear { model.stopPolling() }
        .alert("Cancel this mission?", isPresented: $confirmCancel) {
            Button("Keep running", role: .cancel) {}
            Button("Cancel mission", role: .destructive) { Task { await model.perform("cancel") } }
        } message: { Text("This stops the coordinator and every active subteam. Recorded work stays available.") }
        .alert("Have you checked the mission?", isPresented: $confirmDiscard) {
            Button("Keep pending request", role: .cancel) {}
            Button("Clear after review") { model.discardPending() }
        } message: { Text("The host may already have applied this request. Clearing it does not undo anything.") }
    }

    @ViewBuilder private func loadingContent(error: String?) -> some View {
        if let error {
            VStack(alignment: .leading, spacing: 10) {
                note("Could not load mission details: \(error)", color: Palette.attention)
                Button("Retry") { Task { await model.retryLoad() } }.controlSize(.small).disabled(model.isRetrying)
            }
        } else {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Loading mission details…").font(.callout).foregroundStyle(.secondary)
            }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            StatusGlyph(missionLoadState: model.loadState, size: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.title.isEmpty ? model.id : model.title).font(.system(size: 14, weight: .semibold)).lineLimit(1)
                Text(headerLine).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 8)
            switch model.loadState {
            case .loading(_, let error):
                if error == nil {
                    ProgressView().controlSize(.small)
                } else {
                    Text("Updates unavailable").font(.caption).foregroundStyle(Palette.attention)
                }
            case .loaded:
                if !model.fresh { Text("Updates unavailable").font(.caption).foregroundStyle(Palette.attention) }
            }
            if !model.statusLabel.isEmpty {
                Text(model.statusLabel).font(.caption.weight(.medium)).padding(.horizontal, 9).padding(.vertical, 4)
                    .glassSurface(in: Capsule(), tint: statusColor)
            }
            if let mission = model.mission, model.role == "owner" && mission.canCancel {
                Menu {
                    if mission.canResume { Button("Resume mission") { Task { await model.perform("resume") } }.disabled(!model.canAct) }
                    if mission.canPause { Button("Pause mission") { Task { await model.perform("pause") } }.disabled(!model.canAct) }
                    Button("Cancel mission…", role: .destructive) { confirmCancel = true }.disabled(!model.canAct)
                } label: { Image(systemName: "ellipsis.circle") }.menuStyle(.borderlessButton).fixedSize().help("Mission actions")
            }
        }
    }
    private var headerLine: String {
        switch model.loadState {
        case .loading(let seed, _):
            return seed.groupName
        case .loaded(let mission):
            let repos = mission.repoProjectIDs
            var parts = [mission.groupName]
            if repos.count > 1 { parts.append("\(repos.count) repos") }
            if mission.revision > 0 { parts.append("Revision \(mission.revision)") }
            if !mission.coordinatorStatus.isEmpty { parts.append("Coordinator \(mission.coordinatorStatus)") }
            return parts.filter { !$0.isEmpty }.joined(separator: " · ")
        }
    }
    private var statusColor: Color {
        switch model.status {
        case "": return Palette.muted
        case "needs-input": return Palette.attention
        case "blocked": return Palette.error
        case "ready-for-review": return Palette.review
        case "paused": return Palette.paused
        case "cancelled": return Palette.muted
        default: return Palette.running
        }
    }

    @ViewBuilder private func decisions(_ mission: Mission) -> some View {
        let open = mission.ended ? [] : mission.openDecisions
        if !open.isEmpty {
            section("Decisions for you", count: open.count) {
                let revision = mission.revision
                ForEach(open) { decision in
                    DecisionCard(decision: decision.value, caption: caption(decision, in: mission), disabled: !model.canAct || !mission.canAnswer) { text in
                        Task { await model.answer(decisionID: decision.id, revision: revision, text: text) }
                    }
                    .id(decision.id)
                }
            }
        }
    }
    private func caption(_ decision: MissionDecision, in mission: Mission) -> String {
        let asker = mission.origin(of: decision).map { "Coordinator, for \($0.title) in \(repoName($0.repoProjectID))" } ?? "Coordinator"
        return "\(asker) · \(teamDate(decision.value["createdAt"].string))"
    }

    @ViewBuilder private func result(_ mission: Mission) -> some View {
        if mission.result != .null {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.seal.fill").foregroundStyle(Palette.review)
                    Text(mission.status == "ready-for-review" ? "Ready for your review" : "Coordinator result").font(.headline)
                    Spacer()
                    Text("Each repository delivers under its own policy").font(.caption).foregroundStyle(.secondary)
                }
                Text(mission.result["summary"].string).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                Text("Coordinator report · revision \(mission.result["revision"].int). Open each subtask to review its changes.").font(.caption).foregroundStyle(.secondary)
            }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.review.opacity(0.07), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Palette.review.opacity(0.25)))
        }
    }

    @ViewBuilder private func subtasks(_ mission: Mission) -> some View {
        let (done, total) = mission.progress
        section("Subtasks", count: total) {
            if total > 0 { Text("\(done) of \(total) done").font(.caption).foregroundStyle(.secondary) }
            if !mission.dispatchSummary.isEmpty {
                FoldingText(text: mission.dispatchSummary, lines: 4, secondary: true)
            }
            if mission.subtasks.isEmpty { Text("The coordinator has not dispatched any subtasks yet.").font(.callout).foregroundStyle(.secondary) }
            ForEach(mission.subtasks) { subtask in SubtaskRow(subtask: subtask, repo: repoName(subtask.repoProjectID), after: subtask.dependsOn.map { mission.subtask($0)?.title ?? $0 }) {
                if let team = subtask.teamID { app.openTeam(team, from: mission.id) }
            } }
        }
    }

    private func request(_ mission: Mission) -> some View {
        section("Your request") {
            FoldingText(text: mission.objective, lines: 3)
        }
    }

    @ViewBuilder private func history(_ mission: Mission) -> some View {
        let answered = mission.answeredDecisions
        if !mission.steering.isEmpty || !answered.isEmpty {
            section("Directions and decisions") {
                ForEach(Array(mission.steering.enumerated()), id: \.offset) { _, entry in
                    VStack(alignment: .leading, spacing: 3) {
                        Text("\(directionSourceLabel(entry["source"])) · direction · revision \(entry["revision"].int) · \(teamDate(entry["at"].string))").font(.caption).foregroundStyle(.secondary)
                        Text(entry["text"].string).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                }
                ForEach(Array(answered.enumerated()), id: \.offset) { _, decision in
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Decision · answered by \(decision["answeredBy"].string == "connector" ? (decision["source"]["name"].string.isEmpty ? "Connector" : decision["source"]["name"].string) : decision["answeredBy"].string == "coordinator" ? "the coordinator" : "you")").font(.caption).foregroundStyle(.secondary)
                        Text(decision["question"].string).font(.callout).fixedSize(horizontal: false, vertical: true)
                        Text("Answer: \(decision["answer"].string)").font(.callout.weight(.medium)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        if let note = DecisionRecommendation(decision["recommendation"])?.comparisonNote { Text(note).font(.caption).foregroundStyle(.secondary) }
                    }
                }
            }
        }
        if !mission.events.isEmpty {
            DisclosureGroup("Mission history (\(mission.events.count))") {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(mission.events.enumerated()), id: \.offset) { _, event in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(teamDate(event["at"].string)).font(.caption).foregroundStyle(.tertiary).frame(width: 120, alignment: .leading)
                            Text(event["text"].string).font(.caption).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }.padding(.top, 6)
            }.font(.subheadline.weight(.semibold))
        }
    }

    private var composer: some View {
        VStack(spacing: 8) {
            if let pending = model.pending {
                HStack {
                    Text("Unconfirmed request: \(pending.label.lowercased()) · revision \(pending.body["revision"].int)").font(.caption).foregroundStyle(Palette.attention)
                    Spacer()
                    Button("Retry same request") { Task { await model.retry() } }.disabled(model.busy || !model.fresh)
                    Button("Clear…") { confirmDiscard = true }.disabled(model.busy)
                }
            }
            if model.role != "owner" { Text("This device can view the mission. An owner device answers decisions and steers it.").font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
            else if let mission = model.mission, mission.ended { Text("This mission is cancelled. Its subtasks and history remain available above.").font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
            else {
                let statusNotice = !model.notice.isEmpty ? model.notice : (model.loadError ?? (!model.isLoaded ? "Loading mission details…" : "Directions go to the coordinator, which passes them to the subteams it affects."))
                let noticeError = model.noticeIsError || (model.notice.isEmpty && model.loadError != nil)
                PromptEditor(text: Binding(get: { model.direction }, set: { model.direction = $0 }), placeholder: "Steer the coordinator: a change, a priority, or a constraint…",
                             enabled: model.canSteer, transparent: true, submit: { Task { await model.steer() } })
                    .frame(height: 64).glassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                HStack(spacing: 12) {
                    Text(statusNotice)
                        .font(.system(size: 11)).foregroundStyle(noticeError ? Palette.attention : Palette.secondary).lineLimit(2).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button { Task { await model.steer() } } label: { Label(model.busy ? "Sending…" : "Send direction", systemImage: "arrow.up") }
                        .buttonStyle(.borderedProminent).disabled(!model.canSteer || model.direction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    private func section<Content: View>(_ title: String, count: Int? = nil, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) { Text(title).font(.subheadline.weight(.semibold)); if let count { Text("\(count)").font(.caption).foregroundStyle(.secondary) } }
            content()
        }
    }
    private func note(_ text: String, color: Color) -> some View {
        Text(text).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).padding(12).frame(maxWidth: .infinity, alignment: .leading).background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
    }
}

struct SubtaskRow: View {
    let subtask: MissionSubtask
    let repo: String
    let after: [String]
    let open: () -> Void
    @State private var hovering = false
    private var icon: (name: String, color: Color) {
        switch subtask.status {
        case "done": return ("checkmark.circle.fill", Palette.done)
        case "running": return ("circle.dotted.circle", Palette.running)
        case "blocked": return ("exclamationmark.triangle.fill", Palette.error)
        case "cancelled": return ("xmark.circle", Palette.muted)
        default: return ("circle", Palette.muted)
        }
    }
    var body: some View {
        Button(action: open) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: icon.name).foregroundStyle(icon.color).padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(subtask.title).font(.callout.weight(.medium)).lineLimit(1)
                    Text(([repo, subtask.sizeLabel] + (after.isEmpty ? [] : ["after " + after.joined(separator: ", ")])).joined(separator: " · "))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                Text(subtask.statusLabel).font(.caption).foregroundStyle(subtask.status == "blocked" ? Palette.error : Palette.secondary).lineLimit(1)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary).opacity(subtask.teamID == nil ? 0 : 1)
            }
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .background(hovering && subtask.teamID != nil ? Palette.hover : Palette.text.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(subtask.teamID == nil)
        .onHover { hovering = $0 }
        .help(subtask.teamID == nil ? "Its subteam has not started yet." : "Open this subtask's team")
        .accessibilityLabel("\(subtask.title), \(repo), \(subtask.sizeLabel), \(subtask.statusLabel)")
    }
}

struct FoldingText: View {
    let text: String
    let lines: Int
    var secondary = false
    @State private var expanded = false
    @State private var clipped = false
    private struct Clipped: PreferenceKey {
        static let defaultValue = false
        static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(text).font(.callout).foregroundStyle(secondary ? AnyShapeStyle(.secondary) : AnyShapeStyle(.primary)).textSelection(.enabled)
                .lineLimit(expanded ? nil : lines).fixedSize(horizontal: false, vertical: true)
                .background(GeometryReader { shown in
                    Text(text).font(.callout).fixedSize(horizontal: false, vertical: true)
                        .frame(width: shown.size.width, alignment: .leading).hidden()
                        .background(GeometryReader { full in Color.clear.preference(key: Clipped.self, value: full.size.height > shown.size.height + 1) })
                })
                .onPreferenceChange(Clipped.self) { clipped = $0 }
            if clipped || expanded { Button(expanded ? "Show less" : "Show all") { expanded.toggle() }.buttonStyle(.link).font(.caption) }
        }
    }
}
