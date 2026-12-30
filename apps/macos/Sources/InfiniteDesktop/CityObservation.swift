import Foundation
import InfiniteCore

extension CitySnapshot.Feeds {
    @MainActor static func current(_ app: AppModel) -> Self {
        guard !app.activeID.isEmpty, app.activeID == app.connectedProfileID else { return Self() }
        return Self(host: app.active?.label ?? "", connected: app.connected, owner: app.isOwner,
                    pending: app.pendingCityKind ?? "", projectsStale: app.projectsStale,
                    sessionsFresh: app.sessionsLoaded && !app.sessionsDisplayStale, teamsEnabled: app.teamsEnabled,
                    teamsFresh: app.teamsLoaded && app.teamsFresh && !app.teamsDisplayStale, boardFresh: app.boardFresh,
                    projects: app.projects, projectVersions: app.projectVersions, sessions: app.sessions, teams: app.teams, board: app.board,
                    projectGroups: app.projectGroups, halt: app.halt)
    }
}

@MainActor
extension CitySnapshot {
    static func map(client: RemoteClient, projectID: String) async throws -> JSON {
        guard projectID.utf8.count <= 80, validProjectID(projectID) else { throw DesktopError("Invalid project ID.") }
        let id = try segment(projectID)
        try Task.checkCancellation()
        let map: JSON
        do { map = try await client.request("/projects/\(id)/graph/map") }
        catch let error as DesktopError where error.status == 404 {
            map = .object(["state": .string("unavailable"), "reason": .string("none-built")])
        }
        try Task.checkCancellation()
        let graph = try codeMap(map)
        guard graph["state"] != .string("ready") else { return graph }
        let files = FileTransfer(client: client, projectID: projectID)
        guard let page = try? await files.list(path: "") else { return graph }
        try Task.checkCancellation()
        return folders(page.entries, more: page.nextCursor != nil || page.total > page.entries.count, graph: graph)
    }

    static func folders(_ entries: [FileEntry], more: Bool, graph: JSON) -> JSON {
        var seen = Set<String>()
        let ids = entries.prefix(200).compactMap { entry -> String? in
            let path = entry.path
            guard entry.isDirectory, entry.name == path, !path.hasPrefix("."), !path.contains("/"),
                  relativePath(path, area: true), seen.insert(path).inserted else { return nil }
            return path
        }
        let areas = (["."] + ids.prefix(119)).map { JSON.object(["id": .string($0)]) }
        return .object([
            "state": .string("folders"), "graph": graph, "areas": .array(areas), "links": .array([]),
            "truncated": .object(["areas": .bool(more || entries.count > 200 || ids.count > 119)])
        ])
    }

    static func context(client: RemoteClient, sessionID: String) async throws -> JSON {
        guard UUID(uuidString: sessionID) != nil else { throw DesktopError("Invalid session ID.") }
        let id = try segment(sessionID)
        try Task.checkCancellation()
        let context = try await client.request("/sessions/\(id)/context")
        try Task.checkCancellation()
        return try touches(context, sessionID: sessionID)
    }

    private static func segment(_ value: String) throws -> String {
        guard let encoded = value.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-")))
        else { throw DesktopError("Invalid request path.") }
        return encoded
    }
}
