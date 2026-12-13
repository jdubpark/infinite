import SwiftUI
import InfiniteCore

private enum WaveP2SheetMode: String, Identifiable {
    case checkpoints
    case side
    case compose
    case prWatch
    var id: String { rawValue }
}

struct ChatView: View {
    @ObservedObject var model: SessionModel
    @State private var lastVisible = true
    @State private var activeSheet: WaveP2SheetMode?
    @State private var chips: [ComposerQuoteChip] = []
    @State private var expandedChipID: String?
    @State private var sendingChips = false
    @State private var chipStatus = ""
    @State private var pins = WaveP2RequestPins()
    @State private var autoRotate: Bool?
    @State private var autoRotateBusy = false
    @State private var autoRotateError = ""
    private static let clock: DateFormatter = { let f = DateFormatter(); f.dateStyle = .none; f.timeStyle = .short; return f }()

    private var isSoloInfinite: Bool {
        !model.session.managed && model.session.backend != "cmux"
    }

    private var effectiveThreadID: String {
        model.session.threadId ?? model.session.id
    }

    private var canAct: Bool {
        model.role != "viewer"
    }

    var body: some View {
        VStack(spacing: 0) {
            if isSoloInfinite {
                waveP2Toolbar
            }
            if model.prompt == nil && !model.pendingRequests.isEmpty {
                pendingRequestsBanner
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        catchUp
                        if model.messageSource == "recording" && !model.messages.isEmpty {
                            Text("This session predates chat transcripts: only prompts sent through Infinite appear here. Open Screen for the agent's output.")
                                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                        ForEach(model.messages) { message in
                            row(message).id(message.id)
                                .onAppear { if message.id == model.messages.last?.id { lastVisible = true } }
                                .onDisappear { if message.id == model.messages.last?.id { lastVisible = false } }
                        }
                        if !model.chatNote.isEmpty { Text(model.chatNote).font(.callout).foregroundStyle(.secondary).padding(.top, 8) }
                    }.padding(.horizontal, 18).padding(.vertical, 16).frame(maxWidth: 860, alignment: .leading)
                }
                .frame(maxWidth: .infinity)
                .onChange(of: model.messages.last?.id) { _, id in if lastVisible, let id { proxy.scrollTo(id, anchor: .bottom) } }
                .onAppear { if let id = model.messages.last?.id { proxy.scrollTo(id, anchor: .bottom) } }
            }
            if let turn = model.activeTurn, turn.working || turn.lastTool != nil {
                activeTurnStrip(turn)
            }
            if isSoloInfinite && (!chips.isEmpty || !chipStatus.isEmpty) {
                chipTray
            }
        }
        .onChange(of: model.session.id) { _, _ in
            chips = []
            expandedChipID = nil
            chipStatus = ""
            activeSheet = nil
            pins = WaveP2RequestPins()
        }
        .onChange(of: model.draft.text) { previous, next in
            guard isSoloInfinite, let split = WaveP2Composer.splitAutoFoldedChange(previous: previous, next: next) else { return }
            let byteCount = WaveP2Composer.utf8ByteCount(split.folded)
            let index = chips.filter { $0.kind == .foldedPaste }.count + 1
            chips.append(ComposerQuoteChip(
                kind: .foldedPaste,
                label: "Pasted text #\(index)",
                content: split.folded,
                byteLength: byteCount
            ))
            chipStatus = "Auto-folded \(WaveP2Composer.formatBytes(byteCount)) paste into chip."
            model.setDraft(split.remaining)
        }
        .sheet(item: $activeSheet) { mode in
            switch mode {
            case .checkpoints:
                WaveP2CheckpointsSheet(
                    client: model.client,
                    threadId: effectiveThreadID,
                    canAct: canAct,
                    pins: $pins,
                    onQuoteChip: { chip in
                        chips.append(chip)
                        chipStatus = "Quoted \(chip.label)."
                    },
                    onRewound: {
                        Task { await model.loadMessages() }
                    }
                )
            case .side:
                WaveP2SideSheet(
                    client: model.client,
                    threadId: effectiveThreadID,
                    canAct: canAct,
                    pins: $pins,
                    onPromoted: {
                        Task { await model.loadMessages() }
                    }
                )
            case .compose:
                WaveP2ComposeSheet(
                    canAct: canAct,
                    pins: $pins,
                    chips: $chips,
                    deliver: { text, requestId in try await deliverChipInput(text, requestId: requestId) },
                    onInsertDraft: { rendered in
                        model.setDraft(rendered)
                        chipStatus = "Copied composed prompt into draft."
                    },
                    onSent: {
                        chipStatus = "Sent prompt with chips."
                        Task { await model.loadMessages() }
                    }
                )
            case .prWatch:
                WaveP2PrWatchSheet(
                    client: model.client,
                    projectId: model.session.project,
                    threadId: model.session.threadId,
                    canAct: canAct,
                    pins: $pins
                )
            }
        }
    }

    private var waveP2Toolbar: some View {
        HStack(spacing: 8) {
            Button { activeSheet = .checkpoints } label: {
                Label("Checkpoints", systemImage: "clock.arrow.circlepath")
            }.controlSize(.small)
            Button { activeSheet = .side } label: {
                Label("/side", systemImage: "text.bubble")
            }.controlSize(.small)
            Button { activeSheet = .compose } label: {
                Label(chips.isEmpty ? "Compose" : "Compose (\(chips.count))", systemImage: "paperclip")
            }.controlSize(.small)
            Button { activeSheet = .prWatch } label: {
                Label("PR Watch", systemImage: "eye")
            }.controlSize(.small)
            if model.role == "owner" {
                Toggle("Auto-rotate", isOn: Binding(get: { autoRotate ?? false }, set: { next in Task { await setAutoRotate(next) } }))
                    .toggleStyle(.switch).controlSize(.mini)
                    .disabled(autoRotate == nil || autoRotateBusy)
                    .help(autoRotateError.isEmpty ? "Rotate this thread into a fresh session when its context fills." : autoRotateError)
            }
            Spacer()
            Text("Pastes >= 32 KiB auto-fold").font(.caption2).foregroundStyle(.secondary)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.primary.opacity(0.03))
        .overlay(alignment: .bottom) { Divider() }
        .task(id: effectiveThreadID) { await loadThreadPolicy() }
    }

    private func loadThreadPolicy() async {
        guard model.role == "owner" else { return }
        do {
            autoRotate = try await model.client.getThread(threadId: effectiveThreadID)["autoRotateEnabled"].bool
            autoRotateError = ""
        } catch {
            autoRotateError = error.localizedDescription
        }
    }

    private func setAutoRotate(_ enabled: Bool) async {
        guard model.role == "owner", !autoRotateBusy else { return }
        autoRotateBusy = true
        defer { autoRotateBusy = false }
        do {
            let thread = try await model.client.updateThreadPolicy(threadId: effectiveThreadID, autoRotateEnabled: enabled)
            autoRotate = thread["autoRotateEnabled"].bool
            autoRotateError = ""
        } catch {
            autoRotateError = error.localizedDescription
            chipStatus = "Auto-rotate was not changed: \(error.localizedDescription)"
        }
    }

    private var chipTray: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !chips.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(chips) { chip in
                            HStack(spacing: 5) {
                                Button(chip.displayTitle) {
                                    expandedChipID = expandedChipID == chip.id ? nil : chip.id
                                }.buttonStyle(.plain).font(.caption)
                                Button {
                                    chips.removeAll { $0.id == chip.id }
                                    if expandedChipID == chip.id { expandedChipID = nil }
                                } label: {
                                    Image(systemName: "xmark.circle.fill").font(.caption2).foregroundStyle(.secondary)
                                }.buttonStyle(.plain)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Color.accentColor.opacity(0.12), in: Capsule())
                        }
                    }
                }
            }
            if let expandedChipID, let activeChip = chips.first(where: { $0.id == expandedChipID }) {
                ScrollView {
                    Text(activeChip.content)
                        .font(.system(size: 11, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 110)
                .padding(8)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
            }
            HStack(spacing: 8) {
                if !chipStatus.isEmpty {
                    Text(chipStatus).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if !chips.isEmpty {
                    Button("Clear") {
                        chips.removeAll()
                        expandedChipID = nil
                    }.controlSize(.small).disabled(sendingChips)
                    Button(sendingChips ? "Sending…" : "Send with chips") {
                        Task { await sendDraftWithChips() }
                    }.buttonStyle(.borderedProminent).controlSize(.small).disabled(!canAct || sendingChips)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.primary.opacity(0.04))
        .overlay(alignment: .top) { Divider() }
    }

    private func deliverChipInput(_ text: String, requestId: String) async throws -> Bool {
        let requiresControl = model.session.value["capabilities"]["inputControl"].int == 1
        let leaseID = model.hasControl ? model.lease["id"].string : ""
        if requiresControl && leaseID.isEmpty {
            throw DesktopError("Take control before sending input.", code: "control-lost", status: 409)
        }
        let body: JSON = .object(["requestId": .string(requestId), "text": .string(text), "submit": .bool(true)])
        let receipt = try await model.deps.sendRequest(model.client, RemoteClient.sessionInputPath(sessionId: model.session.id), body, requiresControl ? leaseID : nil)
        return receipt["state"].string == "delivered" || receipt["receipt"]["state"].string == "delivered"
    }

    private func sendDraftWithChips() async {
        let rendered = WaveP2Composer.renderPrompt(model.draft.text, chips: chips).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rendered.isEmpty, canAct, !sendingChips else { return }
        let requestId = pins.requestId("chip-send", payload: rendered)
        sendingChips = true
        defer { sendingChips = false }
        do {
            guard try await deliverChipInput(rendered, requestId: requestId) else {
                chipStatus = "Delivery is uncertain. Check Screen before retrying."
                return
            }
            pins.settle("chip-send", payload: rendered)
            chips.removeAll()
            expandedChipID = nil
            model.setDraft("")
            chipStatus = "Delivered prompt with attachments."
            await model.loadMessages()
        } catch {
            pins.settle("chip-send", payload: rendered, error: error)
            chipStatus = error.localizedDescription
        }
    }

    private func citeAssistantMessage(_ message: ChatMessage) {
        let trimmed = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let firstLine = trimmed.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? "Agent response"
        let snippetTitle = firstLine.count > 44 ? String(firstLine.prefix(44)) + "…" : firstLine
        chips.append(ComposerQuoteChip(
            kind: .assistantCite,
            label: "Agent: \(snippetTitle)",
            messageId: message.id,
            content: trimmed
        ))
        chipStatus = "Added assistant Cite chip."
        activeSheet = .compose
    }

    private func pendingRequestKindLabel(_ request: PendingConversationRequest) -> String {
        if request.destructive == true { return "Destructive request" }
        switch request.kind {
        case "permission": return "Approval needed"
        case "question": return "Question"
        case "elicitation": return "Input needed"
        case "yes-no": return "Confirmation"
        default: return "Decision needed"
        }
    }

    private var pendingRequestsBanner: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(model.pendingRequests) { req in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Image(systemName: "hand.raised.fill").font(.caption).foregroundStyle(Palette.attention)
                        Text(pendingRequestKindLabel(req) + (req.tool.map { " · \($0)" } ?? ""))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(req.destructive == true ? Palette.error : Palette.attention)
                        Spacer()
                        if let date = WaveP0Date.parse(req.since) {
                            Text(Self.clock.string(from: date)).font(.caption2).foregroundStyle(.secondary).monospacedDigit()
                        }
                        Button("Open screen") { model.showScreen() }.controlSize(.mini)
                    }
                    Text(req.title).font(.system(size: 12, weight: .semibold)).fixedSize(horizontal: false, vertical: true)
                    if let detail = req.detail, !detail.isEmpty {
                        Text(detail).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                            .lineLimit(3).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    }
                    if !req.options.isEmpty {
                        Text("Options: \(req.options.map(\.label).joined(separator: " · "))")
                            .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                    if req.acceptsText {
                        Text("Accepts text reply").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.attention.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .padding(.horizontal, 18)
        .padding(.top, 10)
        .padding(.bottom, 4)
        .frame(maxWidth: 896, alignment: .leading)
    }

    private func activeTurnStrip(_ turn: ActiveConversationTurn) -> some View {
        HStack(spacing: 8) {
            if turn.working {
                ProgressView().controlSize(.mini)
            } else {
                Image(systemName: "wrench").font(.system(size: 11)).foregroundStyle(.secondary)
            }
            Text(turn.now.isEmpty ? (turn.working ? "Working…" : turn.state.replacingOccurrences(of: "-", with: " ").capitalizedFirst) : turn.now)
                .font(.caption.weight(.medium))
                .foregroundStyle(turn.working ? .primary : .secondary)
                .lineLimit(1)
            if let tool = turn.lastTool, !tool.tool.isEmpty {
                Text("·").font(.caption).foregroundStyle(.tertiary)
                Text(tool.summary.isEmpty ? tool.tool : "\(tool.tool): \(tool.summary)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Spacer(minLength: 8)
            if let output = model.commandOutputSummary, output.frameCount > 0 {
                Text("\(output.frameCount) frame\(output.frameCount == 1 ? "" : "s")\(output.truncated ? " (trimmed)" : "")")
                    .font(.caption2).foregroundStyle(.secondary)
            }
            if !turn.lastActivityAt.isEmpty {
                let age = shortAge(turn.lastActivityAt)
                if !age.isEmpty {
                    Text(age).font(.caption2).foregroundStyle(.tertiary).monospacedDigit()
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 7))
        .padding(.horizontal, 18)
        .padding(.vertical, 6)
        .frame(maxWidth: 896, alignment: .leading)
    }

    @ViewBuilder private var catchUp: some View {
        if let summary = model.summary {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label("Summary by \(summary.model)", systemImage: "text.alignleft").font(.caption.weight(.semibold))
                    Text("· \(summary.messages) messages · not the agent's words").font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    Button("Dismiss") { model.dismissSummary() }.controlSize(.small)
                }
                Text(summary.text.isEmpty ? "Nothing new since you last looked." : summary.text).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }.padding(12).background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        } else if model.unread > 0 {
            HStack(spacing: 10) {
                Text("\(model.unread) new since you last looked").font(.caption).foregroundStyle(.secondary)
                if model.summaryModel != nil {
                    Button(model.summaryBusy ? "Summarizing…" : "Summarize what's new") { Task { await model.catchUp() } }.controlSize(.small).disabled(model.summaryBusy)
                }
                if !model.summaryError.isEmpty { Text(model.summaryError).font(.caption).foregroundStyle(.orange).lineLimit(2) }
                Spacer()
            }.padding(.vertical, 2)
        }
    }

    @ViewBuilder private func row(_ message: ChatMessage) -> some View {
        switch message.role {
        case "user":
            HStack { Spacer(minLength: 60)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(message.text).font(.system(size: 13)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 12).padding(.vertical, 8).background(Color.accentColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
                    if let ts = message.tsDate { Text(Self.clock.string(from: ts)).font(.system(size: 10)).foregroundStyle(.tertiary) }
                }
            }
        case "tool":
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: "wrench").font(.system(size: 10)).foregroundStyle(.tertiary)
                Text(message.toolName ?? "tool").font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
                Text(message.text.split(separator: "\n").first.map(String.init) ?? message.text).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            }.padding(.leading, 2)
        default:
            VStack(alignment: .leading, spacing: 3) {
                Text(message.text).font(.system(size: 13)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    if let ts = message.tsDate { Text(Self.clock.string(from: ts)).font(.system(size: 10)).foregroundStyle(.tertiary) }
                    if isSoloInfinite && !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button("Cite") { citeAssistantMessage(message) }.buttonStyle(.link).font(.caption2)
                    }
                }
            }.padding(.trailing, 60)
        }
    }
}

struct PromptCard: View {
    @ObservedObject var model: SessionModel
    let prompt: JSON
    @State private var reply = ""
    private var options: [JSON] { prompt["options"].array }
    private var screenOnly: Bool { prompt["multiSelect"].bool || prompt["hash"].string.isEmpty || options.isEmpty }
    private var acceptsText: Bool { prompt["acceptsText"].bool && prompt["kind"].string != "yes-no" }
    private var canAnswer: Bool { model.canAnswerPrompt }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised").foregroundStyle(.orange)
                Text(prompt["title"].string.isEmpty ? "The agent needs you" : prompt["title"].string).font(.system(size: 13, weight: .semibold))
                Spacer()
                Button("Open screen") { model.showScreen() }.controlSize(.small)
            }
            if !prompt["detail"].string.isEmpty {
                Text(prompt["detail"].string).font(.system(size: 11, design: .monospaced)).textSelection(.enabled).lineLimit(8).fixedSize(horizontal: false, vertical: true)
            }
            if prompt["destructive"] != .null {
                Text("Destructive command: \(prompt["destructive"]["pattern"].string.replacingOccurrences(of: "-", with: " "))").font(.caption).foregroundStyle(.red)
            }
            if screenOnly {
                Text("Answer this dialog on the screen view.").font(.caption).foregroundStyle(.secondary)
            } else {
                HStack(spacing: 8) {
                    ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                        Button(option["label"].string) { Task { await model.answer(option: option["index"].int) } }
                            .controlSize(.regular).disabled(!canAnswer)
                    }
                }
                if acceptsText {
                    HStack {
                        TextField("Reply instead…", text: $reply).textFieldStyle(.roundedBorder).disabled(!canAnswer)
                        Button("Send reply") { let text = reply; reply = ""; Task { await model.answer(text: text) } }.disabled(!canAnswer || reply.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
            if model.role == "viewer" { Text("View only: this device cannot answer.").font(.caption).foregroundStyle(.secondary) }
        }.padding(12).background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
    }
}

private struct WaveP2CheckpointsSheet: View {
    let client: RemoteClient
    let threadId: String
    let canAct: Bool
    @Binding var pins: WaveP2RequestPins
    let onQuoteChip: (ComposerQuoteChip) -> Void
    let onRewound: () -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var data: ThreadCheckpointsResponse?
    @State private var busy = false
    @State private var error = ""
    @State private var selectedDiff: TurnDiffResult?
    @State private var selectedFile: String?
    @State private var lineAnchor: Int?
    @State private var lineFocus: Int?
    @State private var rewindTurn: Int?
    @State private var rewindMode: ThreadRewindMode = .conversationOnly
    @State private var rewindReceipt: ThreadRewindReceipt?
    @State private var status = ""
    private var rewindOperation: String { "rewind:\(threadId)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Checkpoints & Edit from here").font(.headline)
                Spacer()
                Button(busy ? "Refreshing…" : "Refresh") { Task { await load() } }.disabled(busy)
                Button("Close") { dismiss() }
            }
            if !error.isEmpty { Text(error).foregroundStyle(.red).font(.caption) }
            if !status.isEmpty { Text(status).foregroundStyle(.secondary).font(.caption) }
            if let rewindReceipt {
                Text("[host receipt] \(rewindReceipt.summary)").font(.caption).padding(8).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.green.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
            }
            if let staleCount = data?.staleCheckReceiptIds.count, staleCount > 0 {
                Text("[host receipt] \(staleCount) check receipt(s) invalidated by rewind. Rerun checks.")
                    .font(.caption).foregroundStyle(.orange).padding(8).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if let checkpoints = data?.checkpoints, checkpoints.isEmpty, !busy {
                        Text("No turn checkpoints recorded yet.").font(.callout).foregroundStyle(.secondary)
                    }
                    ForEach(data?.checkpoints ?? []) { cp in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text("Turn #\(cp.turnIndex) · \(String(cp.baselineCommit.prefix(8)))").font(.subheadline.weight(.semibold))
                                if cp.stale == true {
                                    Text("Stale").font(.caption2.weight(.semibold)).foregroundStyle(.orange)
                                        .padding(.horizontal, 6).padding(.vertical, 2).background(Color.orange.opacity(0.14), in: Capsule())
                                }
                                Spacer()
                                Button("View diff") { Task { await openDiff(cp.turnIndex) } }.controlSize(.small)
                                if canAct {
                                    Button("Edit from here") {
                                        rewindTurn = rewindTurn == cp.turnIndex ? nil : cp.turnIndex
                                    }.controlSize(.small)
                                }
                            }
                            Text("\(cp.turnFiles.count) changed file(s)" + (cp.excludedExternalPaths.isEmpty ? "" : " · \(cp.excludedExternalPaths.count) external excluded"))
                                .font(.caption).foregroundStyle(.secondary)
                            if rewindTurn == cp.turnIndex && canAct {
                                HStack(spacing: 8) {
                                    Picker("Rewind mode", selection: $rewindMode) {
                                        ForEach(ThreadRewindMode.allCases, id: \.self) { mode in
                                            Text(mode.label).tag(mode)
                                        }
                                    }.labelsHidden()
                                    Button("Confirm rewind") { Task { await executeRewind(turnIndex: cp.turnIndex) } }
                                        .buttonStyle(.borderedProminent).controlSize(.small).disabled(busy)
                                }
                            }
                        }.padding(10).background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
                    }

                    if let diff = selectedDiff {
                        Divider()
                        HStack {
                            Text("Turn #\(diff.turnIndex) diff · \(String(diff.baselineCommit.prefix(8)))..\(String(diff.postTurnCommit.prefix(8)))")
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                            Button("Close diff") { selectedDiff = nil }.controlSize(.small)
                        }
                        if !diff.excludedExternalPaths.isEmpty {
                            Text("Excluded external pull/merge/rebase paths: \(diff.excludedExternalPaths.joined(separator: ", "))")
                                .font(.caption).foregroundStyle(.orange)
                        }
                        ForEach(diff.files) { file in
                            let parsed = WaveP2Composer.parseDiffLines(file.patch)
                            let range: (Int, Int)? = selectedFile == file.path && lineAnchor != nil && lineFocus != nil
                                ? (min(lineAnchor!, lineFocus!), max(lineAnchor!, lineFocus!))
                                : nil
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    Text(file.previousPath.map { "\($0) -> \(file.path)" } ?? file.path).font(.system(size: 12, design: .monospaced))
                                    Spacer()
                                    if let range {
                                        Button("Quote diff lines") {
                                            quoteRange(filePath: file.path, parsed: parsed, lo: range.0, hi: range.1, turnIndex: diff.turnIndex)
                                        }.buttonStyle(.borderedProminent).controlSize(.small)
                                    }
                                    if !parsed.isEmpty {
                                        Button("Quote file") {
                                            quoteRange(filePath: file.path, parsed: parsed, lo: 0, hi: parsed.count - 1, turnIndex: diff.turnIndex)
                                        }.controlSize(.small)
                                    }
                                }
                                VStack(alignment: .leading, spacing: 1) {
                                    ForEach(parsed) { line in
                                        let isSelected = range.map { line.id >= $0.0 && line.id <= $0.1 } ?? false
                                        HStack(spacing: 6) {
                                            Text("\(line.lineNumber)").font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary).frame(width: 28, alignment: .trailing)
                                            Text(line.raw.isEmpty ? " " : line.raw).font(.system(size: 11, design: .monospaced)).frame(maxWidth: .infinity, alignment: .leading)
                                        }
                                        .padding(.horizontal, 4)
                                        .background(isSelected ? Color.accentColor.opacity(0.24) : Color.clear)
                                        .contentShape(Rectangle())
                                        .onTapGesture { selectDiffLine(file.path, line) }
                                    }
                                }.padding(6).background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
                            }
                        }
                    }
                }
            }
        }.padding(18).frame(width: 680, height: 520).task { await load() }
    }

    private func selectDiffLine(_ filePath: String, _ line: ParsedDiffLine) {
        guard line.selectable else { return }
        if selectedFile != filePath { selectedFile = filePath; lineAnchor = line.id; lineFocus = line.id }
        else if lineAnchor == lineFocus && lineAnchor == line.id { lineAnchor = nil; lineFocus = nil }
        else if lineAnchor == lineFocus { lineFocus = line.id }
        else { lineAnchor = line.id; lineFocus = line.id }
    }

    private func load() async {
        busy = true; error = ""; defer { busy = false }
        do { data = try await client.listThreadCheckpoints(threadId: threadId) }
        catch { self.error = error.localizedDescription }
    }

    private func openDiff(_ turnIndex: Int) async {
        busy = true; error = ""; defer { busy = false }
        do {
            selectedDiff = try await client.getTurnDiff(threadId: threadId, turnIndex: turnIndex)
            selectedFile = nil; lineAnchor = nil; lineFocus = nil
        } catch { self.error = error.localizedDescription }
    }

    private func executeRewind(turnIndex: Int) async {
        let payload = "\(turnIndex):\(rewindMode.rawValue)"
        let requestId = pins.requestId(rewindOperation, payload: payload)
        busy = true; error = ""; defer { busy = false }
        do {
            rewindReceipt = try await client.rewindThread(threadId: threadId, requestId: requestId, turnIndex: turnIndex, mode: rewindMode)
            pins.settle(rewindOperation, payload: payload); rewindTurn = nil; selectedDiff = nil
            onRewound()
            data = try await client.listThreadCheckpoints(threadId: threadId)
        } catch {
            pins.settle(rewindOperation, payload: payload, error: error)
            self.error = error.localizedDescription
        }
    }

    private func quoteRange(filePath: String, parsed: [ParsedDiffLine], lo: Int, hi: Int, turnIndex: Int) {
        let slice = parsed.filter { $0.id >= lo && $0.id <= hi }
        let content = slice.map(\.raw).joined(separator: "\n")
        guard !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let startLine = max(1, slice.first?.lineNumber ?? 1)
        let endLine = max(startLine, slice.last?.lineNumber ?? startLine)
        onQuoteChip(ComposerQuoteChip(
            kind: .diffQuote,
            label: filePath,
            filePath: filePath,
            startLine: startLine,
            endLine: endLine,
            turnIndex: turnIndex,
            content: content
        ))
        status = "Added diff quote chip (\(filePath):\(startLine)-\(endLine))."
    }
}

private struct WaveP2SideSheet: View {
    let client: RemoteClient
    let threadId: String
    let canAct: Bool
    @Binding var pins: WaveP2RequestPins
    let onPromoted: () -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var sideChat: SideChatRecord?
    @State private var question = ""
    @State private var promoteMode: SideChatPromoteMode = .queue
    @State private var busy = false
    @State private var error = ""
    @State private var status = ""
    private var askOperation: String { "side-ask:\(threadId)" }
    private var promoteOperation: String { "side-promote:\(threadId)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Read-only /side").font(.headline)
                Text(sideChat?.readOnlyVerified == true ? "Read-only verified" : "Read-only side thread")
                    .font(.caption2).padding(.horizontal, 7).padding(.vertical, 2).background(Color.primary.opacity(0.08), in: Capsule())
                if let commit = sideChat?.pinnedBaseCommit, !commit.isEmpty {
                    Text("base \(String(commit.prefix(8)))").font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                }
                Spacer()
                Picker("Add mode", selection: $promoteMode) {
                    ForEach(SideChatPromoteMode.allCases, id: \.self) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
                .frame(width: 120)
                Button("Refresh") { Task { await load() } }.disabled(busy)
                Button("Close") { dismiss() }
            }
            if !error.isEmpty { Text(error).foregroundStyle(.red).font(.caption) }
            if !status.isEmpty { Text(status).foregroundStyle(.secondary).font(.caption) }
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    if (sideChat?.turns ?? []).isEmpty {
                        Text("Ask an ephemeral read-only question without touching files or the main conversation.")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                    ForEach(sideChat?.turns ?? []) { turn in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(turn.role == "user" ? "You (/side)" : "Side answer").font(.caption.weight(.semibold))
                                if turn.promotedAt != nil {
                                    Text("Added to chat").font(.caption2).padding(.horizontal, 6).padding(.vertical, 2)
                                        .background(Color.green.opacity(0.14), in: Capsule())
                                }
                                Spacer()
                                if canAct && turn.role != "user" {
                                    Button("Add to chat") { Task { await promote(turn.id) } }.controlSize(.small).disabled(busy)
                                }
                            }
                            Text(turn.text).font(.callout).textSelection(.enabled)
                        }.padding(10).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.primary.opacity(turn.role == "user" ? 0.08 : 0.04), in: RoundedRectangle(cornerRadius: 8))
                    }
                }
            }
            if canAct {
                HStack {
                    TextField("Ask a read-only /side question…", text: $question).textFieldStyle(.roundedBorder)
                    Button(busy ? "Asking…" : "Ask /side") { Task { await ask() } }
                        .buttonStyle(.borderedProminent).disabled(busy || question.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }.padding(18).frame(width: 600, height: 460).task { await load() }
    }

    private func load() async {
        busy = true; error = ""; defer { busy = false }
        do { sideChat = try await client.getSideChat(threadId: threadId).sideChat }
        catch { self.error = error.localizedDescription }
    }

    private func ask() async {
        let q = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, canAct, !busy else { return }
        let requestId = pins.requestId(askOperation, payload: q)
        busy = true; error = ""; status = ""; defer { busy = false }
        do {
            let res = try await client.askSideChat(threadId: threadId, requestId: requestId, question: q)
            pins.settle(askOperation, payload: q); sideChat = res.sideChat; question = ""
        } catch {
            pins.settle(askOperation, payload: q, error: error)
            self.error = error.localizedDescription
        }
    }

    private func promote(_ sideTurnId: String) async {
        let payload = "\(sideTurnId):\(promoteMode.rawValue)"
        let requestId = pins.requestId(promoteOperation, payload: payload)
        busy = true; error = ""; status = ""; defer { busy = false }
        do {
            let res = try await client.promoteSideTurn(threadId: threadId, requestId: requestId, sideTurnId: sideTurnId, mode: promoteMode)
            pins.settle(promoteOperation, payload: payload); sideChat = res.sideChat
            status = "Added to chat (\(res.promoted.mode))."
            onPromoted()
        } catch {
            pins.settle(promoteOperation, payload: payload, error: error)
            self.error = error.localizedDescription
        }
    }
}

private struct WaveP2ComposeSheet: View {
    let canAct: Bool
    @Binding var pins: WaveP2RequestPins
    @Binding var chips: [ComposerQuoteChip]
    let deliver: @MainActor (String, String) async throws -> Bool
    let onInsertDraft: (String) -> Void
    let onSent: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var prompt = ""
    @State private var busy = false
    @State private var error = ""
    private var rendered: String { WaveP2Composer.renderPrompt(prompt, chips: chips) }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Composer & Attachments").font(.headline)
                Spacer()
                Text("\(WaveP2Composer.formatBytes(WaveP2Composer.utf8ByteCount(rendered))) · pastes >= 32 KiB auto-fold").font(.caption).foregroundStyle(.secondary)
                Button("Close") { dismiss() }
            }
            if !chips.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(chips) { chip in
                            HStack(spacing: 4) {
                                Text(chip.displayTitle).font(.caption)
                                Button { chips.removeAll { $0.id == chip.id } } label: { Image(systemName: "xmark.circle.fill").font(.caption2) }.buttonStyle(.plain)
                            }.padding(.horizontal, 8).padding(.vertical, 4).background(Color.accentColor.opacity(0.12), in: Capsule())
                        }
                    }
                }
            }
            TextEditor(text: $prompt).font(.system(size: 13)).frame(minHeight: 160)
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.14)))
                .onChange(of: prompt) { previous, next in
                    guard let split = WaveP2Composer.splitAutoFoldedChange(previous: previous, next: next) else { return }
                    let byteCount = WaveP2Composer.utf8ByteCount(split.folded)
                    let idx = chips.filter { $0.kind == .foldedPaste }.count + 1
                    chips.append(ComposerQuoteChip(kind: .foldedPaste, label: "Pasted text #\(idx)", content: split.folded, byteLength: byteCount))
                    prompt = split.remaining
                }
            if !error.isEmpty { Text(error).foregroundStyle(.red).font(.caption) }
            HStack {
                Button("Copy to draft") {
                    onInsertDraft(rendered); prompt = ""; chips.removeAll(); dismiss()
                }.disabled(rendered.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Spacer()
                Button(busy ? "Sending…" : "Send with chips") { Task { await send() } }
                    .buttonStyle(.borderedProminent).disabled(!canAct || busy || rendered.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }.padding(18).frame(width: 580, height: 380)
    }

    private func send() async {
        let text = rendered.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, canAct, !busy else { return }
        let requestId = pins.requestId("compose-send", payload: text)
        busy = true; error = ""; defer { busy = false }
        do {
            guard try await deliver(text, requestId) else { error = "Delivery is uncertain. Check Screen before retrying."; return }
            pins.settle("compose-send", payload: text); prompt = ""; chips.removeAll(); onSent(); dismiss()
        } catch {
            pins.settle("compose-send", payload: text, error: error)
            self.error = error.localizedDescription
        }
    }
}

private struct WaveP2PrWatchSheet: View {
    let client: RemoteClient
    let projectId: String
    let threadId: String?
    let canAct: Bool
    @Binding var pins: WaveP2RequestPins
    @Environment(\.dismiss) private var dismiss
    @State private var watches: [PrWatchRegistration] = []
    @State private var repoSlug = ""
    @State private var branch = ""
    @State private var prNumber = ""
    @State private var prePushConfirmed = false
    @State private var busy = false
    @State private var error = ""
    private var watchOperation: String { "pr-watch:\(projectId)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Bounded PR Watch").font(.headline)
                Text("min 2m poll · max \(WaveP2Constants.prWatchMaxCommentWakes) wakes").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("Refresh") { Task { await load() } }.disabled(busy)
                Button("Close") { dismiss() }
            }
            if !error.isEmpty { Text(error).foregroundStyle(.red).font(.caption) }
            if canAct && !projectId.isEmpty {
                HStack(spacing: 8) {
                    TextField("owner/repo", text: $repoSlug).textFieldStyle(.roundedBorder)
                    TextField("feat/branch", text: $branch).textFieldStyle(.roundedBorder)
                    TextField("PR #", text: $prNumber).textFieldStyle(.roundedBorder).frame(width: 72)
                    Toggle("Pre-push confirmed", isOn: $prePushConfirmed)
                    Button("Watch PR") { Task { await register() } }
                        .buttonStyle(.borderedProminent).disabled(busy || repoSlug.isEmpty || branch.isEmpty || (Int(prNumber) ?? 0) < 1)
                }
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(watches) { watch in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(watch.repoSlug)#\(watch.prNumber) · \(watch.branch)").font(.subheadline.weight(.medium))
                                Text("Wakes \(watch.commentWakesEmitted)/\(watch.maxCommentWakes) · \(watch.prePushConfirmed ? "Pre-push confirmed" : "Unconfirmed")")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if canAct { Button("Remove") { Task { await remove(watch.id) } }.controlSize(.small).disabled(busy) }
                        }.padding(8).background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
        }.padding(18).frame(width: 640, height: 400).task { await load() }
    }

    private func load() async {
        guard !projectId.isEmpty else { return }
        busy = true; error = ""; defer { busy = false }
        do { watches = try await client.listPrWatches(projectId: projectId).watches }
        catch { self.error = error.localizedDescription }
    }

    private func register() async {
        let trimmedRepo = repoSlug.trimmingCharacters(in: .whitespaces)
        let trimmedBranch = branch.trimmingCharacters(in: .whitespaces)
        guard let num = Int(prNumber.trimmingCharacters(in: .whitespaces)), num >= 1, !trimmedRepo.isEmpty, !trimmedBranch.isEmpty else { return }
        let signature = "\(trimmedRepo):\(trimmedBranch):\(num):\(prePushConfirmed)"
        let requestId = pins.requestId(watchOperation, payload: signature)
        busy = true; error = ""; defer { busy = false }
        do {
            let reg = try await client.registerPrWatch(
                requestId: requestId, projectId: projectId, threadId: threadId, repoSlug: trimmedRepo,
                branch: trimmedBranch, prNumber: num, prePushConfirmed: prePushConfirmed
            )
            pins.settle(watchOperation, payload: signature); watches.insert(reg, at: 0); repoSlug = ""; branch = ""; prNumber = ""; prePushConfirmed = false
        } catch {
            pins.settle(watchOperation, payload: signature, error: error)
            self.error = error.localizedDescription
        }
    }

    private func remove(_ id: String) async {
        busy = true; error = ""; defer { busy = false }
        do { _ = try await client.deletePrWatch(watchId: id); watches.removeAll { $0.id == id } }
        catch { self.error = error.localizedDescription }
    }
}
