import SwiftUI
import InfiniteCore

struct ChatView: View {
    @ObservedObject var model: SessionModel
    @State private var lastVisible = true
    private static let clock: DateFormatter = { let f = DateFormatter(); f.dateStyle = .none; f.timeStyle = .short; return f }()
    var body: some View {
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
            }.padding(12).background(Palette.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        } else if model.unread > 0 {
            HStack(spacing: 10) {
                Text("\(model.unread) new since you last looked").font(.caption).foregroundStyle(.secondary)
                if model.summaryModel != nil {
                    Button(model.summaryBusy ? "Summarizing…" : "Summarize what's new") { Task { await model.catchUp() } }.controlSize(.small).disabled(model.summaryBusy)
                }
                if !model.summaryError.isEmpty { Text(model.summaryError).font(.caption).foregroundStyle(Palette.attention).lineLimit(2) }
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
                        .padding(.horizontal, 12).padding(.vertical, 8).background(Palette.surface, in: RoundedRectangle(cornerRadius: 10))
                    if let ts = message.ts { Text(Self.clock.string(from: ts)).font(.system(size: 10)).foregroundStyle(.tertiary) }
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
                if let ts = message.ts { Text(Self.clock.string(from: ts)).font(.system(size: 10)).foregroundStyle(.tertiary) }
            }.padding(.trailing, 60)
        }
    }
}

struct PromptCard: View {
    private struct Answer {
        let session: ObjectIdentifier
        let prompt: JSON
        let option: Int?
        let text: String?
    }

    @ObservedObject var model: SessionModel
    let prompt: JSON
    @State private var reply = ""
    @State private var showsAll = false
    @State private var pendingAnswer: Answer?
    @State private var confirmationStatus = SessionModelDependencies.AuditStatus.clear
    private var options: [JSON] { prompt["options"].array }
    private var longDetail: Bool { let text = prompt["detail"].string; return text.count > 320 || text.split(separator: "\n", omittingEmptySubsequences: false).count > 8 }
    private var screenOnly: Bool { prompt["multiSelect"].bool || prompt["hash"].string.isEmpty || options.isEmpty }
    private var acceptsText: Bool { prompt["acceptsText"].bool && prompt["kind"].string != "yes-no" }
    private var canAnswer: Bool { model.canAnswerPrompt }
    private func submit(option: Int? = nil, text: String? = nil) {
        send(Answer(session: ObjectIdentifier(model), prompt: prompt, option: option, text: text))
    }

    private func readyToSend(_ answer: Answer, confirmed: SessionModelDependencies.AuditStatus) -> Bool {
        guard answer.session == ObjectIdentifier(model), model.prompt == answer.prompt, canAnswer else { return false }
        let status = model.deps.auditStatus()
        guard status != .stale else { return false }
        if status != .clear, status != confirmed, answer.prompt["kind"].string == "permission" {
            confirmationStatus = status
            pendingAnswer = answer
            return false
        }
        return true
    }

    private func send(_ answer: Answer, confirmed: SessionModelDependencies.AuditStatus = .clear) {
        Task { @MainActor in
            guard readyToSend(answer, confirmed: confirmed) else { return }
            if answer.prompt["kind"].string == "permission", !model.managed, !model.hasControl {
                guard await model.ensureControl(), readyToSend(answer, confirmed: confirmed) else { return }
            }
            let revision: String?
            if case .string(let seen) = answer.prompt["revision"] { revision = seen } else { revision = nil }
            if let text = answer.text, reply == text { reply = "" }
            let delivered = await model.answer(
                promptID: answer.prompt["id"].int, revision: revision, option: answer.option, text: answer.text
            )
            if !delivered, let text = answer.text, reply.isEmpty { reply = text }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised").foregroundStyle(Palette.attention)
                Text(prompt["title"].string.isEmpty ? "The agent needs you" : prompt["title"].string).font(.system(size: 13, weight: .semibold))
                Spacer()
                Button("Open screen") { model.showScreen() }.controlSize(.small)
            }
            if !prompt["detail"].string.isEmpty {
                let detail = Text(prompt["detail"].string).font(.system(size: 11, design: .monospaced)).textSelection(.enabled)
                if longDetail && showsAll {
                    ScrollView { detail.frame(maxWidth: .infinity, alignment: .leading) }.frame(maxHeight: 280)
                } else {
                    detail.lineLimit(longDetail ? 8 : nil).fixedSize(horizontal: false, vertical: true)
                }
                if longDetail {
                    Button(showsAll ? "Show less" : "Shortened. Show the full request") { showsAll.toggle() }.controlSize(.small)
                }
            }
            if prompt["destructive"] != .null {
                Text("Destructive command: \(prompt["destructive"]["pattern"].string.replacingOccurrences(of: "-", with: " "))").font(.caption).foregroundStyle(Palette.error)
            }
            if screenOnly {
                Text("Answer this dialog on the screen view.").font(.caption).foregroundStyle(.secondary)
            } else {
                HStack(spacing: 8) {
                    ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                        Button(option["label"].string) { submit(option: option["index"].int) }
                            .controlSize(.regular).disabled(!canAnswer)
                    }
                }
                if acceptsText {
                    HStack {
                        TextField("Reply instead…", text: $reply).textFieldStyle(.roundedBorder).disabled(!canAnswer)
                        Button("Send reply") { submit(text: reply) }
                            .disabled(!canAnswer || reply.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
            }
            if model.role == "viewer" { Text("View only: this device cannot answer.").font(.caption).foregroundStyle(.secondary) }
        }.padding(12).background(Palette.attention.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
        .alert(confirmationStatus == .checking ? "Verifying host audit history" : "Host audit alarm active", isPresented: Binding(
            get: { pendingAnswer != nil },
            set: { if !$0 { pendingAnswer = nil } }
        ), presenting: pendingAnswer) { answer in
            Button("Cancel", role: .cancel) {}
            Button("Send answer", role: .destructive) { send(answer, confirmed: confirmationStatus) }
        } message: { _ in
            if confirmationStatus == .checking {
                Text("Infinite is still checking this host's audit history. Send your permission answer now?")
            } else {
                Text("Infinite could not verify this host's audit history. Send your permission answer anyway?")
            }
        }
    }
}
