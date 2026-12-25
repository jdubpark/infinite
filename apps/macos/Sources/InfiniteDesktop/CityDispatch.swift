import SwiftUI
import InfiniteCore

struct CitySubmission {
    let scope: CityLibraryScope
    let requestID = UUID().uuidString.lowercased()
}

extension AppModel {
    var pendingCityKind: String? {
        if pendingCreation.isCityRequest { return "session" }
        if pendingTeamCreation.isCityRequest { return "team" }
        return nil
    }
}

@MainActor struct CityAccess {
    let app: AppModel
    let generation: UUID
    let projectID: String
    let version: String

    init(app: AppModel, generation: UUID, projectID: String) {
        self.app = app
        self.generation = generation
        self.projectID = projectID
        version = app.projectVersions[projectID] ?? ""
    }

    var current: Bool {
        app.connectionGeneration == generation && app.connected && app.activeID == app.connectedProfileID
            && version == (app.projectVersions[projectID] ?? "")
            && app.projects.contains { $0["id"].string == projectID }
    }

    func session(_ id: String) throws -> AgentSession {
        guard current, app.sessionsLoaded, !app.sessionsDisplayStale, !id.isEmpty,
              let session = app.sessions.first(where: { $0.id == id && $0.project == projectID }) else {
            throw DesktopError("This session is no longer available in this project.")
        }
        return session
    }

    func scope() async throws -> CityLibraryScope {
        guard current, let client = app.client, let scope = CityLibraryScope.current(app: app, projectID: projectID) else {
            throw DesktopError("Connect as the project owner to use the library and start work.")
        }
        let identity = try await app.fetchIdentity(client)
        guard scope.matches(identity), matches(scope) else {
            throw DesktopError("The project or owner changed. Reconnect before continuing.")
        }
        return scope
    }

    func matches(_ scope: CityLibraryScope) -> Bool {
        current && scope == CityLibraryScope.current(app: app, projectID: projectID)
    }

    func prepare(_ request: JSON) async throws -> (CityOrder, CityLibraryScope) {
        let binding = try await scope()
        let library: JSON = request["briefs"].array.isEmpty ? .null : try await CityLibrary.shared.load(binding)
        guard matches(binding), request["projectId"].string == projectID else { throw DesktopError("The project changed.") }
        return (try CityOrder.prepare(request, library: library), binding)
    }

    func available(team: Bool) -> Bool {
        guard current, app.isOwner, app.sessionsLoaded, !app.sessionsDisplayStale,
              !app.halt.holdsHost, app.halt.projects(covering: [projectID]).isEmpty else { return false }
        return !team || (app.teamsEnabled && app.teamsFresh && app.teamWorkspaceReady(projectID))
    }

    func canStart(team: Bool) -> Bool {
        guard available(team: team), app.pendingCityKind == nil else { return false }
        if team { return app.pendingTeamCreation.pending == nil && !app.showingCreateTeam }
        return app.pendingCreation.pending == nil && !app.showingCreate
    }
}

extension DraftRecord {
    var isCityRequest: Bool { pending != nil && text.hasPrefix("city-library-v1/") }
}

struct CityPendingRequest: View {
    private struct Verification: Equatable {
        let requestID: String?
        let generation: UUID
        let connected: Bool
        let projects: [JSON]
    }
    @ObservedObject var app: AppModel
    let record: DraftRecord
    @Binding var verifiedID: String?
    @State private var saved: JSON?
    @State private var verifiedAccess: CityAccess?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let saved, verifiedID == record.pendingID, verifiedAccess?.current == true, app.isOwner {
                Text(saved["title"].string).font(.headline)
                Text(app.projectName(saved["projectId"].string) + " · " + providerName(saved["provider"].string))
                ScrollView {
                    Text(verbatim: saved["prompt"].string.isEmpty ? saved["objective"].string : saved["prompt"].string)
                        .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                }.frame(maxHeight: 150)
            } else {
                Text("Reconnect as the original owner to review this City request.").foregroundStyle(Palette.attention)
            }
        }
        .task(id: Verification(requestID: record.pendingID, generation: app.connectionGeneration,
                              connected: app.connected, projects: app.projects)) {
            saved = nil
            verifiedAccess = nil
            verifiedID = nil
            guard let body = record.pendingText, let value = try? JSON.parse(Data(body.utf8)) else { return }
            let access = CityAccess(app: app, generation: app.connectionGeneration, projectID: value["projectId"].string)
            if let verified = try? await access.scope(), !Task.isCancelled, verified.identity == record.text {
                saved = value
                verifiedAccess = access
                verifiedID = record.pendingID
            }
        }
    }
}

@MainActor final class CityReview: Identifiable {
    let id = UUID()
    let order: CityOrder
    let access: CityAccess
    let binding: CityLibraryScope
    private var reply: ((JSON) -> Void)?

    init(_ order: CityOrder, access: CityAccess, binding: CityLibraryScope, reply: @escaping (JSON) -> Void) {
        self.order = order
        self.access = access
        self.binding = binding
        self.reply = reply
    }

    var open: Bool { reply != nil }

    func finish(_ value: JSON = .object(["cancelled": .bool(true)])) {
        let done = reply
        reply = nil
        done?(value)
    }
}

struct CityReviewSheet: View {
    @ObservedObject var app: AppModel
    let review: CityReview
    @Environment(\.dismiss) private var dismiss
    @State private var provider = ""
    @State private var team = false
    @State private var sending = false
    @State private var failure = ""
    private var order: CityOrder { review.order }
    private var providers: [String] { app.me["providers"].array.map(\.string).filter { !$0.isEmpty && $0 != "demo" } }
    private var canTeam: Bool { !order.proposal && app.teamsEnabled && app.teamWorkspaceReady(order.projectID) }
    private var pending: Bool { app.pendingCityKind != nil || (team ? app.pendingTeamCreation.pending != nil : app.pendingCreation.pending != nil) }
    private var ready: Bool { review.open && providers.contains(provider) && review.access.canStart(team: team) && (!team || canTeam) }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(order.proposal ? "Request a brief review" : "Review blueprint").font(.title2.weight(.semibold))
            Text(order.title).font(.headline).textSelection(.enabled)
            LabeledContent("Project", value: app.projectName(order.projectID))
            if let project = app.projects.first(where: { $0["id"].string == order.projectID }) {
                Text(project["path"].string).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
            }
            HStack {
                if canTeam {
                    Picker("Run", selection: $team) {
                        Text("One agent").tag(false)
                        Text("Team").tag(true)
                    }.pickerStyle(.segmented).frame(maxWidth: 244)
                }
                Picker("Provider", selection: $provider) {
                    ForEach(providers, id: \.self) { Text(providerName($0)).tag($0) }
                }
            }.disabled(sending)
            Text("Request text").font(.headline)
            ScrollView {
                Text(verbatim: order.objective).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(12)
            }.frame(minHeight: 140, maxHeight: 272).background(Palette.sidebar, in: RoundedRectangle(cornerRadius: 8))
            if order.proposal {
                Text("This asks for a read-only review. The session uses the provider’s existing permissions. You decide whether to save its suggestion.")
                    .font(.callout).foregroundStyle(.secondary)
            } else if team {
                Text("The host will start a team in isolated workspaces and run the configured checks.").font(.callout).foregroundStyle(.secondary)
            } else {
                Text("The agent will work in this checkout with the provider’s existing permissions.").font(.callout).foregroundStyle(.secondary)
            }
            if providers.isEmpty {
                Text("This server has no coding provider available.").foregroundStyle(Palette.attention)
            } else if pending {
                Text("A request is unconfirmed. Check it in the main window before starting another.").foregroundStyle(Palette.attention)
            } else if !ready {
                Text("Check the connection, provider, project holds and open creation forms.").foregroundStyle(Palette.attention)
            }
            if !failure.isEmpty { Text(failure).foregroundStyle(Palette.error).textSelection(.enabled) }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(sending)
                Button(sending ? "Starting…" : (team ? "Start team" : "Start agent")) {
                    guard !sending, ready else { return }
                    sending = true
                    Task { await dispatch() }
                }.buttonStyle(.borderedProminent).disabled(!ready || sending)
            }
        }.padding(24).frame(width: 556)
            .interactiveDismissDisabled(sending)
            .onAppear { provider = providers.first ?? "" }
            .onChange(of: review.access.current && app.isOwner) { _, valid in if !valid && !sending { dismiss() } }
            .onDisappear { review.finish() }
    }

    @MainActor private func dispatch() async {
        defer {
            sending = false
            if !review.access.current || !app.isOwner { dismiss() }
        }
        let submission = CitySubmission(scope: review.binding)
        do {
            let (confirmed, binding) = try await review.access.prepare(order.source)
            guard confirmed == order, binding == review.binding, confirmed.objective.utf8.elementsEqual(order.objective.utf8),
                  ready else { throw DesktopError("The request changed. Review the blueprint again.") }
            let created: String?
            if team {
                created = try await app.startTeam(projectID: order.projectID, provider: provider, useLineup: false,
                                                  title: order.title, objective: order.objective, city: submission)
            } else {
                created = try await app.startSession(provider: provider, project: order.projectID,
                                                      title: order.title, prompt: order.objective, city: submission)
            }
            guard let id = created, !id.isEmpty else {
                throw DesktopError("The host did not return a work ID. Check the session or team list before retrying.")
            }
            review.finish(.object(["id": .string(id), "kind": .string(team ? "team" : "session")]))
            dismiss()
        } catch {
            let pending = team ? app.pendingTeamCreation : app.pendingCreation
            if pending.pendingID == submission.requestID {
                review.finish(.object(["pending": .bool(true), "kind": .string(team ? "team" : "session")]))
                dismiss()
            } else {
                failure = error.localizedDescription
            }
        }
    }
}
