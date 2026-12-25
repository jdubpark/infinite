import Foundation
import InfiniteCore
import XCTest
@testable import InfiniteDesktop

@MainActor final class CitySnapshotTests: XCTestCase {
    func testCityAndMainWindowShareObservationUntilTheLastSurfaceCloses() async throws {
        let profile = HostProfile(label: "Work", origin: "https://host.example.com")
        var deps = AppModelDependencies.live
        deps.loadProfiles = { ([profile], profile.id) }
        deps.saveProfiles = { _, _ in }
        let app = AppModel(deps: deps)
        var dependencies = SessionModelDependencies.live
        dependencies.readDraft = { _ in DraftRecord() }
        dependencies.saveDraft = { _, _ in }
        dependencies.closeTerminal = { _, _ in }
        dependencies.sendRequest = { _, _, _, _ in .object([:]) }
        let row = AgentSession(value: .object(["id": .string("chat"), "status": .string("running")]))
        let model = SessionModel(session: row, client: RemoteClient(profile: profile, token: UUID().uuidString),
                                 profileID: profile.id, role: "owner", supportsStream: false, deps: dependencies)
        model.setDisplayVisible(false)
        app.terminals[row.id] = model
        app.selectedID = row.id
        app.present(model, in: .pane)
        app.present(model, in: .city)
        await model.attach()
        model.attached = true
        model.lease = .object(["id": .string("lease"), "expiresAt": .number(Date().addingTimeInterval(60).timeIntervalSince1970 * 1000)])
        XCTAssertTrue(model.hasControl)
        for next in ["a", "b", "c", "d"] { app.selectedID = next }
        XCTAssertFalse(app.mounted.contains(row.id))
        app.leave(model, in: .pane)
        for _ in 0..<100 where model.hasControl { await Task.yield() }
        XCTAssertFalse(model.hasControl)
        XCTAssertTrue(model.observing)
        XCTAssertTrue(app.terminals[row.id] === model)
        app.selectedID = row.id
        app.present(model, in: .pane)
        app.showHome()
        XCTAssertTrue(app.visibleIDs.contains(row.id))
        XCTAssertFalse(app.renderedSessionIDs.contains(row.id))
        model.lease = .object(["id": .string("city-lease"), "expiresAt": .number(Date().addingTimeInterval(60).timeIntervalSince1970 * 1000)])
        XCTAssertTrue(model.hasControl)
        app.leave(model, in: .city)
        for _ in 0..<100 where model.hasControl { await Task.yield() }
        XCTAssertFalse(model.hasControl)
        XCTAssertTrue(model.observing)
        app.leave(model, in: .pane)
        for _ in 0..<100 where model.observing { await Task.yield() }
        XCTAssertFalse(model.observing)
    }

    func testDirectoryRefreshReplacesTheAccessibleProjectsAndIsolatesPendingWork() async throws {
        let machine = UUID().uuidString.lowercased()
        let profile = HostProfile(label: "Work", origin: "https://host.example.com", pinnedMachineID: machine)
        let identity = JSON.object([
            "role": .string("owner"), "machine": .object(["id": .string(machine)]),
            "projects": .array([.object(["id": .string("app"), "path": .string("/workspace/app")])])
        ])
        let credential = UUID().uuidString
        var deps = AppModelDependencies.live
        deps.loadProfiles = { ([profile], profile.id) }
        deps.saveProfiles = { _, _ in }
        deps.readToken = { _ in credential }
        deps.fetchIdentity = { _ in identity }
        deps.readDraft = { _ in DraftRecord() }
        deps.saveDraft = { _, _ in XCTFail("The pending request must not be replaced.") }
        deps.sendRequest = { _, _, _ in XCTFail("The pending request must block a new team."); return .null }
        let app = AppModel(deps: deps)
        await app.connect()
        var previous = identity.object
        previous["projects"] = .array([.object(["id": .string("removed")]),
                                        .object(["id": .string("app"), "path": .string("/workspace/old")])])
        app.me = .object(previous)
        app.route = .sessions
        let before = CityAccess(app: app, generation: app.connectionGeneration, projectID: "app")
        XCTAssertTrue(before.current)
        await app.refreshProjects()
        XCTAssertFalse(before.current)
        XCTAssertEqual(before.generation, app.connectionGeneration)
        XCTAssertEqual(app.route, .sessions)
        let current = CityAccess(app: app, generation: app.connectionGeneration, projectID: "app")
        XCTAssertTrue(current.current)
        XCTAssertFalse(current.version.isEmpty)
        await app.refreshProjects()
        XCTAssertTrue(current.current)
        let scope = try XCTUnwrap(CityLibraryScope.current(app: app, projectID: "app"))
        let submitted = CitySubmission(scope: scope)
        app.pendingCreation = DraftRecord(text: scope.identity, pending: PendingSend(id: submitted.requestID, text: "{}"))
        let snapshot = CitySnapshot.make(.current(app))
        XCTAssertEqual(snapshot["projects"].array.map { $0["id"].string }, ["app"])
        XCTAssertEqual(snapshot["pending"], .string("session"))
        XCTAssertFalse(String(decoding: try snapshot.data(), as: UTF8.self).contains(submitted.requestID))
        do {
            _ = try await app.startTeam(projectID: "app", provider: "codex", useLineup: false, title: "Work",
                                        objective: "Check the project.", city: CitySubmission(scope: scope))
            XCTFail("A second start should fail.")
        } catch {
            XCTAssertEqual(error.localizedDescription, "A request is already in progress.")
        }
        XCTAssertEqual(app.pendingCreation.pendingID, submitted.requestID)
        XCTAssertNil(app.pendingTeamCreation.pending)
        app.activeID = "different"
        XCTAssertEqual(CitySnapshot.make(.current(app))["pending"], .string(""))
    }

    func testCityExposesOnlyCurrentProjectMembershipAndClearsImmediatelyOnHostChange() async throws {
        let profile = HostProfile(id: "first", label: "Work", origin: "https://host.example.com")
        let rows = try JSON.parse(Data("""
        {
          "me": { "role": "owner", "teams": { "enabled": true }, "projects": [
            { "id": "app", "name": "App", "path": "/private/restricted", "team": { "checks": [{}] } },
            { "id": "lib", "name": "Library" }
          ] },
          "sessions": [
            { "id": "worker", "projectId": "app", "status": "running", "provider": "codex",
              "team": { "runId": "run", "memberId": "m1", "revision": 2, "role": "reviewer" },
              "managedBy": { "kind": "mission", "teamId": "run", "missionId": "mission" },
              "attention": { "state": "needs-you", "prompt": { "id": 1, "title": "restricted" } } },
            { "id": "old", "projectId": "app", "status": "running" },
            { "id": "wrong", "projectId": "lib", "status": "running", "title": "restricted" },
            { "id": "other", "projectId": "outside", "status": "running" },
            { "id": "archived", "projectId": "lib", "status": "exited", "archivedAt": "2026-01-02T00:00:00Z" },
            { "id": "offline", "projectId": "lib", "status": "unavailable", "createdAt": "2026-01-01T00:00:00Z" },
            { "id": "draft", "projectId": "lib", "status": "exited",
              "attention": { "state": "exited", "lastActivityAt": "2026-01-03T00:00:00Z" } },
            { "id": "solo", "projectId": "lib", "status": "running", "title": "Inspect /private/restricted",
              "attention": { "state": "working", "now": "restricted", "lastTool": { "tool": "Read", "input": "restricted" } } }
          ],
          "teams": [
            { "id": "run", "projectId": "app", "missionId": "mission", "revision": 2, "status": "implementing",
              "members": [
                { "memberId": "m1", "sessionId": "worker", "role": "reviewer", "revision": 2, "status": "running" },
                { "memberId": "m2", "sessionId": "old", "revision": 1, "status": "running" },
                { "memberId": "m3", "sessionId": "wrong", "revision": 2, "status": "running" }
              ],
              "checks": [{ "command": { "command": "test", "args": ["restricted"] }, "revision": 2, "status": "running" }],
              "review": { "revision": 1, "verdict": "approved" },
              "tasks": [{ "changedPaths": { "paths": ["src/main.swift", "/private/restricted", "src/main.swift"], "truncated": false } }]
            },
            { "id": "hidden", "projectId": "outside" }
          ]
        }
        """.utf8))
        var deps = AppModelDependencies.live
        deps.loadProfiles = { ([profile], profile.id) }
        deps.saveProfiles = { _, _ in }
        deps.readToken = { _ in "restricted" }
        deps.fetchIdentity = { _ in rows["me"] }
        deps.readDraft = { _ in DraftRecord() }
        let app = AppModel(deps: deps)
        await app.connect()
        app.sessions = rows["sessions"].array.map(AgentSession.init)
        app.teams = rows["teams"].array.map(TeamRun.init)

        let snapshot = CitySnapshot.make(.current(app))
        XCTAssertEqual(snapshot["projects"].array.map { $0["id"].string }, ["app", "lib"])
        XCTAssertEqual(snapshot["teams"].array.map { $0["id"].string }, ["run"])
        let team = try XCTUnwrap(snapshot["teams"].array.first)
        XCTAssertEqual(team["verdict"], .string(""))
        XCTAssertEqual(team["changes"]["paths"], .array([.string("src/main.swift")]))
        XCTAssertTrue(team["changes"]["truncated"].bool)
        XCTAssertEqual(team["stages"].array.first { $0["name"] == .string("Checks") }?["state"], .string("active"))
        let agents = snapshot["agents"].array
        XCTAssertEqual(Set(agents.map { $0["sessionId"].string }), ["worker", "solo"])
        XCTAssertEqual(agents.first { $0["sessionId"].string == "worker" }?["state"], .string("Prompt open"))
        XCTAssertEqual(agents.first { $0["sessionId"].string == "solo" }?["activity"], .string("Read"))
        XCTAssertFalse(snapshot["sessionsFresh"].bool)
        XCTAssertFalse(agents.contains { $0["active"].bool || $0["needsInput"].bool })
        XCTAssertEqual(snapshot["recent"].array.map { $0["id"].string }, ["draft", "offline"])
        XCTAssertEqual(snapshot["recent"].array.map { $0["state"].string }, ["Stopped", "Unavailable"])
        XCTAssertFalse(snapshot["recent"].array.contains { $0["active"].bool })
        XCTAssertFalse(snapshot["partial"].bool)
        XCTAssertFalse(String(decoding: try snapshot.data(), as: UTF8.self).contains("restricted"))

        app.sessions = (0..<512).map { index in
            AgentSession(value: .object(["id": .string("live-\(index)"), "projectId": .string("lib"), "status": .string("running")]))
        }
        app.teams = []
        XCTAssertFalse(CitySnapshot.make(.current(app))["partial"].bool)
        app.sessions.append(AgentSession(value: .object(["id": .string("last"), "projectId": .string("app"), "status": .string("starting")])))
        XCTAssertTrue(CitySnapshot.make(.current(app))["partial"].bool)

        app.activeID = "second"
        let switched = CitySnapshot.make(.current(app))
        XCTAssertFalse(switched["connected"].bool)
        XCTAssertFalse(switched["owner"].bool)
        XCTAssertTrue(switched["host"].string.isEmpty)
        for key in ["projects", "teams", "agents", "recent", "missions"] { XCTAssertEqual(switched[key], .array([])) }
    }

    func testFolderFallbackUsesOnlyTopLevelNamesAndNoGraphCounts() {
        let entries = ["App", "src", "src", "../hidden", "src/nested", ".git"].map {
            FileEntry(path: $0, name: $0, kind: "directory", size: 0)
        } + [FileEntry(path: "index.md", name: "index.md", kind: "file", size: 123)]
        let folders = CitySnapshot.folders(entries, more: true, graph: .object(["state": .string("disabled")]))
        XCTAssertEqual(folders["state"], .string("folders"))
        XCTAssertEqual(folders["areas"].array.map { $0["id"].string }, [".", "App", "src"])
        XCTAssertTrue(folders["truncated"]["areas"].bool)
        XCTAssertTrue(folders["areas"].array.allSatisfy { $0["files"] == .null && $0["symbols"] == .null })
    }

    func testObservationsKeepOnlyRelativePathsAndReportDroppedRows() throws {
        let input = try JSON.parse(Data("""
        {
          "state": "ready", "lane": "shared", "head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "builtAt": "2026-01-02T00:00:00.000Z", "truncated": { "areas": false, "links": false },
          "areas": [{ "id": ".", "files": 1, "symbols": 1 }, { "id": "src", "files": 2, "symbols": 4 },
                    { "id": "/private/restricted", "files": 1, "symbols": 2 }],
          "links": [{ "source": ".", "target": "src", "weight": 2 },
                    { "source": "src", "target": "/private/restricted", "weight": 1 }],
          "session": {
            "sessionId": "worker", "observable": true, "complete": false, "truncated": false, "graphQueries": 1,
            "files": [
              { "path": "src/main.swift", "reads": 2, "edits": 1, "lastAt": "2026-01-02T00:00:01Z", "input": "restricted" },
              { "path": "src/../restricted", "reads": 1, "edits": 0, "lastAt": "2026-01-02T00:00:01Z" }
            ]
          }
        }
        """.utf8))
        let map = try CitySnapshot.codeMap(input)
        XCTAssertEqual(map["areas"].array.map { $0["id"].string }, [".", "src"])
        XCTAssertEqual(map["links"].array.count, 1)
        XCTAssertTrue(map["truncated"]["areas"].bool && map["truncated"]["links"].bool)
        XCTAssertEqual(map["session"], .null)

        XCTAssertThrowsError(try CitySnapshot.touches(input["session"], sessionID: "different"))
        let activity = try CitySnapshot.touches(input["session"], sessionID: "worker")
        XCTAssertEqual(activity["files"].array.map { $0["path"].string }, ["src/main.swift"])
        XCTAssertEqual(activity["files"].array.first?["input"], .null)
        XCTAssertFalse(activity["complete"].bool)
        XCTAssertTrue(activity["truncated"].bool)
    }
}
