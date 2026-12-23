import SwiftUI
import WebKit
import InfiniteCore

private enum CityPanel: Identifiable {
    case review(CityReview)
    case chat(SessionModel)
    case source(CitySource)

    var id: ObjectIdentifier {
        switch self {
        case .review(let review): return ObjectIdentifier(review)
        case .chat(let model): return ObjectIdentifier(model)
        case .source(let link): return ObjectIdentifier(link)
        }
    }
}

struct CityWindow: View {
    @ObservedObject var app: AppModel
    @Environment(\.openWindow) private var openWindow
    @State private var panel: CityPanel?
    @State private var failed = false

    var body: some View {
        Group {
            if failed {
                ContentUnavailableView {
                    Label("City couldn’t open", systemImage: "building.2")
                } description: {
                    Text("The local map couldn’t load. Reopen it to reconnect to your projects.")
                } actions: {
                    Button("Try again") { failed = false }
                }
            } else {
                CitySurface(app: app, panel: $panel, failed: $failed) { openWindow(id: "main") }
            }
        }
        .sheet(item: $panel) { item in
            switch item {
            case .review(let review):
                CityReviewSheet(app: app, review: review).ayuDark()
            case .chat(let model):
                CityConversation(app: app, model: model).ayuDark()
            case .source(let link):
                CitySourceSheet(app: app, link: link).ayuDark()
            }
        }
        .task(id: app.connected && app.displayVisible) {
            while app.connected && app.displayVisible && !Task.isCancelled {
                await app.refreshProjects()
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
            }
        }
        .onDisappear {
            if case .review(let order) = panel { order.finish() }
            panel = nil
        }
        .onChange(of: failed) { _, unavailable in
            if unavailable {
                if case .review(let order) = panel { order.finish() }
                panel = nil
            }
        }
    }
}

private struct CityConversation: View {
    @ObservedObject var app: AppModel
    @ObservedObject var model: SessionModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openWindow) private var openWindow
    private var session: AgentSession { model.session }
    private var available: Bool {
        app.connected && app.connectedProfileID == app.activeID && !app.sessionsDisplayStale && app.terminals[session.id] === model &&
            app.projects.contains { $0["id"].string == session.project } &&
            app.sessions.contains { $0.id == session.id && $0.project == session.project }
    }
    private var allowSend: Bool {
        available && app.isOwner && !session.managed && !session.needsYou &&
            !app.halt.holdsHost && app.halt.projects(covering: [session.project]).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(session.title).font(.headline).lineLimit(1)
                    Text(available ? session.displayState : "Session unavailable").foregroundStyle(.secondary)
                }
                Spacer()
                Button("Open session") {
                    app.openSession(session.id)
                    openWindow(id: "main")
                    dismiss()
                }.disabled(!available)
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).disabled(model.sending || model.answering)
            }
            Divider()
            ChatView(model: model)
                .frame(minHeight: 160, maxHeight: .infinity)
            if available, session.needsYou, let prompt = model.prompt {
                PromptCard(model: model, prompt: prompt, openScreen: {
                    guard available else { return }
                    model.showScreen()
                    app.openSession(session.id)
                    openWindow(id: "main")
                    dismiss()
                }).id(prompt["id"].int)
            } else if session.managed {
                Text("Use the mission to direct this agent.").foregroundStyle(.secondary)
            } else if session.needsYou {
                Text("Open the session to respond to the current request.").foregroundStyle(Palette.attention)
            } else if allowSend, session.running {
                PromptEditor(text: Binding(get: { model.draft.text }, set: model.setDraft),
                             placeholder: "Message \(providerName(session.provider))…", enabled: canSend,
                             editable: model.draftLoaded && !model.busy && model.draft.pending == nil,
                             submit: send)
                    .frame(height: 80).overlay(RoundedRectangle(cornerRadius: 8).stroke(Palette.outline))
                HStack {
                    if model.draft.pending != nil {
                        Text("Check the unconfirmed message in the session.").foregroundStyle(Palette.attention)
                    } else if let holder = model.otherHolder {
                        Text("Sending takes control from \(holder).").foregroundStyle(Palette.attention)
                    } else if let error = model.draftLoadError {
                        Text(error).foregroundStyle(Palette.error)
                        Button("Retry") { Task { await model.retryInitialDraftLoad() } }
                    }
                    Spacer()
                    Button("Send", action: send).buttonStyle(.borderedProminent).disabled(!canSend)
                }
            }
            if !model.notice.isEmpty { Text(model.notice).font(.caption).textSelection(.enabled) }
        }.padding(20).frame(width: 640, height: 496)
            .interactiveDismissDisabled(model.sending || model.answering)
            .onAppear { app.present(model, in: .city) }
            .onChange(of: app.projects.contains { $0["id"].string == session.project }) { _, present in
                if !present { dismiss() }
            }
            .onChange(of: app.projectVersions[session.project]) { _, _ in dismiss() }
            .task { if available { await model.attach() } }
            .onDisappear { app.leave(model, in: .city) }
    }

    private var canSend: Bool { allowSend && model.canSend }
    private func send() { Task { if canSend { await model.send() } } }
}

private struct CitySurface: NSViewRepresentable {
    @ObservedObject var app: AppModel
    @Binding var panel: CityPanel?
    @Binding var failed: Bool
    let openMain: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "city")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        context.coordinator.web = view
        let bundled = Bundle.main.resourceURL?.appendingPathComponent("Terminal/City/index.html")
        let url = bundled.flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil }
            ?? Bundle.module.url(forResource: "index", withExtension: "html", subdirectory: "Resources/City")
        if let url {
            context.coordinator.allowedURL = url.standardizedFileURL
            view.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else {
            Task { @MainActor in failed = true }
        }
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.publish()
    }

    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.disposed = true
        coordinator.publication?.cancel()
        view.configuration.userContentController.removeScriptMessageHandler(forName: "city", contentWorld: .page)
        view.navigationDelegate = nil
        view.stopLoading()
    }

    @MainActor final class Coordinator: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
        var parent: CitySurface
        weak var web: WKWebView?
        var allowedURL: URL?
        var disposed = false
        private let generation: UUID
        private var ready = false
        private var previous: CitySnapshot.Feeds?
        private var pending: JSON?
        var publication: Task<Void, Never>?
        private var inFlight = 0
        private var reviewing = false
        private var app: AppModel { parent.app }
        private var current: Bool { !disposed && app.connectionGeneration == generation }

        init(_ parent: CitySurface) {
            self.parent = parent
            generation = parent.app.connectionGeneration
        }

        func publish() {
            guard ready, current, let web else { return }
            let feeds = CitySnapshot.Feeds.current(app)
            guard previous != feeds else { return }
            previous = feeds
            pending = CitySnapshot.make(feeds)
            guard publication == nil else { return }
            publication = Task { @MainActor [weak self, weak web] in
                guard let self, let web else { return }
                defer { publication = nil }
                while let next = pending, current, !Task.isCancelled {
                    pending = nil
                    do {
                        let data = try JSONSerialization.jsonObject(with: next.data())
                        _ = try await web.callAsyncJavaScript("window.City.receive(snapshot)", arguments: ["snapshot": data], in: nil, contentWorld: .page)
                    } catch { fail(); return }
                }
            }
        }

        private func fail() {
            if current { parent.failed = true }
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            guard current, let url = action.request.url, url.isFileURL,
                  url.standardizedFileURL == allowedURL, action.targetFrame?.isMainFrame == true else {
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail() }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail() }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard current, webView.url?.standardizedFileURL == allowedURL else { return }
            previous = nil
            ready = true
            publish()
        }

        func userContentController(_ userContentController: WKUserContentController,
                                   didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
            guard ready, current, message.webView === web, message.frameInfo.isMainFrame,
                  let url = message.frameInfo.request.url, url.isFileURL, url.standardizedFileURL == allowedURL,
                  let body = message.body as? [String: Any], inFlight < 8,
                  let data = try? JSONSerialization.data(withJSONObject: body), data.count <= 131_072,
                  let request = try? JSON.parse(data) else {
                replyHandler(nil, "This command is unavailable. Refresh City and try again.")
                return
            }
            inFlight += 1
            Task { @MainActor in
                defer { inFlight -= 1 }
                let reply: (JSON) -> Void = { result in
                    do { replyHandler(try JSONSerialization.jsonObject(with: result.data()), nil) }
                    catch { replyHandler(nil, "City could not read the response.") }
                }
                do {
                    guard current else { throw DesktopError("The connection changed.") }
                    let action = request["action"].string
                    if action == "connect" {
                        parent.openMain()
                        if app.active == nil { app.showingPair = true }
                        else if !app.connected && !app.connecting { await app.connect() }
                        reply(.object([:]))
                        return
                    }
                    if action == "refresh" {
                        await app.refreshProjects()
                        guard current, app.connected, !app.projectsStale else { throw DesktopError("Couldn’t refresh projects.") }
                        reply(.object([:]))
                        return
                    }
                    if action == "pending" {
                        guard app.connected, app.activeID == app.connectedProfileID, app.isOwner,
                              let kind = app.pendingCityKind, request["id"].string == kind else {
                            throw DesktopError("The pending request changed.")
                        }
                        parent.openMain()
                        if kind == "team" { app.showingCreateTeam = true } else { app.showingCreate = true }
                        reply(.object([:]))
                        return
                    }
                    let access = CityAccess(app: app, generation: generation, projectID: request["projectId"].string)
                    guard access.current, request["version"].string == access.version, let client = app.client else {
                        throw DesktopError("Reopen this project.")
                    }
                    if action == "review" {
                        guard parent.panel == nil, !reviewing else { throw DesktopError("Finish the current review first.") }
                        reviewing = true
                        defer { reviewing = false }
                        let (order, binding) = try await access.prepare(request)
                        guard current, parent.panel == nil else { throw DesktopError("Reopen the blueprint.") }
                        parent.panel = .review(CityReview(order, access: access, binding: binding, reply: reply))
                        return
                    }
                    let result = try await perform(action, request, access, client)
                    guard current, access.current else { throw DesktopError("The project changed.") }
                    reply(result)
                } catch let error as DesktopError {
                    replyHandler(nil, error.message)
                } catch {
                    replyHandler(nil, "City could not complete the request. Check the connection and try again.")
                }
            }
        }

        private func perform(_ action: String, _ request: JSON, _ access: CityAccess, _ client: RemoteClient) async throws -> JSON {
            let id = request["id"].string
            switch action {
            case "map":
                return try await CitySnapshot.map(client: client, projectID: access.projectID)
            case "context":
                _ = try access.session(id)
                let result = try await CitySnapshot.context(client: client, sessionID: id)
                _ = try access.session(id)
                return result
            case "source":
                let binding = try await access.scope()
                let library = try await CityLibrary.shared.load(binding)
                guard current, parent.panel == nil, access.matches(binding),
                      let brief = library["briefs"].array.first(where: { $0["id"].string == id && $0["revision"] == request["revision"] })
                else { throw DesktopError("Reopen the current version of this brief.") }
                parent.panel = .source(try CitySource(access: access, binding: binding, brief: brief))
                return .object([:])
            case "library", "change", "proposals":
                let binding = try await access.scope()
                guard current else { throw DesktopError("City closed.") }
                let response: JSON
                if action == "library" {
                    response = try await CityLibrary.shared.load(binding)
                } else if action == "proposals" {
                    response = try await proposals(id, access, client)
                } else {
                    let command = request["command"]
                    if command["sessionId"] != .null {
                        let candidate = try await proposals(command["sessionId"].string, access, client)
                        let library = try await CityLibrary.shared.load(binding)
                        guard CityProposals.matches(candidate, messageID: request["messageId"], command: command, library: library)
                        else { throw DesktopError("The proposal changed. Check the latest reply before saving.") }
                    }
                    guard current, access.matches(binding) else { throw DesktopError("The owner changed.") }
                    response = try await CityLibrary.shared.change(binding, command: command)
                }
                guard access.matches(binding) else { throw DesktopError("The owner changed.") }
                return response
            case "chat", "session":
                let session = try access.session(id)
                if action == "chat" {
                    guard parent.panel == nil, let model = app.model(for: session.id) else { throw DesktopError("Close the current conversation first.") }
                    parent.panel = .chat(model)
                    return .object([:])
                }
                app.openSession(session.id)
            case "team":
                guard app.teamsFresh, app.teams.contains(where: { $0.id == id && $0.projectID == access.projectID })
                else { throw DesktopError("Refresh the team list first.") }
                app.openTeam(id)
            case "mission", "understand":
                guard app.boardFresh, let group = app.projectGroups.groups.first(where: { $0.projectIDs.contains(access.projectID) })
                else { throw DesktopError("Refresh this workspace first.") }
                if action == "understand" { app.showUnderstanding(workspace: group.id) }
                else {
                    guard app.board.items.contains(where: { $0.kind == .mission && $0.id == id && $0.groupID == group.id })
                    else { throw DesktopError("This mission is no longer available.") }
                    app.openMission(id)
                }
            default: throw DesktopError("Unknown city action.")
            }
            parent.openMain()
            return .object([:])
        }

        private func proposals(_ id: String, _ access: CityAccess, _ client: RemoteClient) async throws -> JSON {
            let session = try access.session(id)
            let path = app.projects.first { $0["id"].string == access.projectID }?["path"].string
            guard session.provider != "demo", !session.managed, session.value["team"] == .null,
                  let path, !path.isEmpty, path.utf8.elementsEqual(session.path.utf8) else {
                throw DesktopError("Only a session in this repository’s checkout can propose changes.")
            }
            let data = try await CityProposals.fetch(sessionID: id, latestSeq: session.value["seq"].int) {
                try await client.request($0)
            }
            guard try access.session(id).path.utf8.elementsEqual(path.utf8) else { throw DesktopError("The checkout changed.") }
            return data
        }
    }
}
