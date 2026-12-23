import Foundation
import InfiniteCore

enum CitySnapshot {
    struct Feeds: Equatable {
        var host = ""
        var connected = false
        var owner = false
        var pending = ""
        var projectsStale = false
        var sessionsFresh = false
        var teamsEnabled = false
        var teamsFresh = false
        var boardFresh = false
        var projects: [JSON] = []
        var projectVersions: [String: String] = [:]
        var sessions: [AgentSession] = []
        var teams: [TeamRun] = []
        var board = Board.empty
        var projectGroups = ProjectGroupList.empty
        var halt = HaltView.clear
    }

    static func make(_ feeds: Feeds) -> JSON {
        let sessionsFresh = feeds.connected && feeds.sessionsFresh
        let teamsFresh = feeds.connected && feeds.teamsFresh
        let boardFresh = feeds.connected && feeds.boardFresh
        var partial = false

        var groups: [String: String] = [:]
        for group in feeds.projectGroups.groups where identifier(group.id) {
            for id in group.projectIDs where groups[id] == nil { groups[id] = group.id }
        }
        var projectIDs = Set<String>()
        var projects: [JSON] = []
        for project in feeds.projects {
            let id = project["id"].string
            guard !id.isEmpty, !projectIDs.contains(id) else { continue }
            guard id.utf8.count <= 512 else { partial = true; continue }
            guard validProjectID(id) else { continue }
            projectIDs.insert(id)
            projects.append(.object([
                "id": .string(id), "name": .string(label(project["name"].string, fallback: id)),
                "version": .string(feeds.projectVersions[id] ?? ""),
                "groupId": .string(groups[id] ?? ""),
                "teamReady": .bool(!project["team"]["checks"].array.isEmpty),
                "halted": .bool(feeds.halt.holdsHost || !feeds.halt.projects(covering: [id]).isEmpty)
            ]))
        }

        let sessions = Dictionary(feeds.sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var agents: [JSON] = []
        var agentIDs = Set<String>()
        var teams: [JSON] = []
        var teamIDs = Set<String>()
        var memberSessions = Set<String>()
        for team in feeds.teams {
            for member in team.members { memberSessions.insert(member["sessionId"].string) }
            guard projectIDs.contains(team.projectID), identifier(team.id),
                  teamIDs.insert(team.id).inserted else { continue }
            guard teams.count < 256 else { partial = true; continue }
            let needsInput = team.needsYou || !team.swarmDecisions.isEmpty
            let current = team.members.filter { $0["revision"].int == team.revision }
            for (member, agent) in zip(current, SwarmAgent.roster(for: team, sessions: sessions)) {
                let session = agent.session
                if team.finished && session?.running != true { continue }
                if let session {
                    guard session.project == team.projectID, belongs(session, to: team, member: agent.id) else { continue }
                }
                let sessionID = member["sessionId"].string
                let id = sessionID.isEmpty ? "member:\(team.id):\(agent.id)" : sessionID
                guard identifier(agent.id), sessionID.isEmpty || identifier(sessionID),
                      agentIDs.insert(id).inserted else { continue }
                let fresh = sessionsFresh && teamsFresh
                guard agents.count < 512 else { partial = true; continue }
                agents.append(agentRow(
                    id: id, projectID: team.projectID, session: session, teamID: team.id,
                    title: agent.title, role: agent.roleLabel, model: agent.model,
                    state: agent.state, updatedAt: agent.lastActivityAt, fresh: fresh
                ))
            }
            let checks: [JSON] = team.currentChecks.prefix(32).enumerated().map { index, check in
                let executable = check["command"]["command"].string
                let name = identifier(executable) ? label(executable, fallback: "Check") : "Check"
                return .object([
                    "name": .string("\(name) \(index + 1)"), "status": .string(label(check["status"].string))
                ])
            }
            let paths = changedPaths(team)
            teams.append(.object([
                "id": .string(team.id), "projectId": .string(team.projectID),
                "title": .string(label(team.title)), "status": .string(label(team.status)),
                "label": .string(label(team.statusLabel)), "needsInput": .bool(teamsFresh && needsInput),
                "working": .bool(teamsFresh && team.working), "branch": .string(label(team.branch)),
                "updatedAt": .string(label(team.updatedAt)), "checks": .array(checks),
                "revision": .number(Double(team.revision)), "verdict": .string(label(team.currentVerdict ?? "")),
                "changes": paths, "stages": .array(team.stages.map { step in
                    .object(["name": .string(step.name), "state": .string(String(describing: step.state))])
                })
            ]))
        }
        var ended: [AgentSession] = []
        for session in feeds.sessions {
            guard session.value["archivedAt"] == .null, session.value["managedBy"] == .null,
                  session.value["team"] == .null, !memberSessions.contains(session.id),
                  projectIDs.contains(session.project), identifier(session.id), agentIDs.insert(session.id).inserted
            else { continue }
            if session.running {
                guard agents.count < 512 else { partial = true; continue }
                agents.append(soloRow(session, fresh: sessionsFresh))
            } else if [.stopped, .fault].contains(soloState(session)) {
                ended.append(session)
            }
        }
        let recent = ended.sorted { lastActivity($0) > lastActivity($1) }.prefix(64).map { soloRow($0, fresh: false) }

        let groupIDs = Set(projectIDs.compactMap { groups[$0] })
        var missions: [JSON] = []
        var missionIDs = Set<String>()
        for row in feeds.board.items {
            guard row.kind == .mission, groupIDs.contains(row.groupID),
                  identifier(row.id), missionIDs.insert(row.id).inserted else { continue }
            if missions.count == 256 { partial = true; break }
            missions.append(.object([
                "id": .string(row.id), "groupId": .string(row.groupID), "title": .string(label(row.title)),
                "status": .string(label(row.status)), "label": .string(label(row.statusLabel)),
                "detail": .string(row.subtaskLabel ?? "")
            ]))
        }

        return .object([
            "connected": .bool(feeds.connected), "owner": .bool(feeds.owner),
            "pending": .string(feeds.owner ? feeds.pending : ""),
            "projectsStale": .bool(feeds.projectsStale),
            "host": .string(label(feeds.host)),
            "sessionsFresh": .bool(sessionsFresh), "teamsFresh": .bool(teamsFresh),
            "teamsEnabled": .bool(feeds.teamsEnabled), "boardFresh": .bool(boardFresh),
            "projects": .array(projects), "agents": .array(agents), "recent": .array(recent),
            "partial": .bool(partial),
            "teams": .array(teams), "missions": .array(missions)
        ])
    }

    private static func changedPaths(_ team: TeamRun) -> JSON {
        var unique = Set<String>()
        var paths: [JSON] = []
        var partial = team.tasks.count > 64
        for task in team.tasks.prefix(64) {
            let changes = task["changedPaths"]
            if changes["truncated"].bool || changes["paths"].array.count > 20 { partial = true }
            for row in changes["paths"].array.prefix(20) {
                let path = row.string
                guard relativePath(path, area: false) else { partial = true; continue }
                guard unique.insert(path).inserted else { continue }
                if paths.count == 32 { partial = true; break }
                paths.append(.string(path))
            }
        }
        return .object(["paths": .array(paths), "truncated": .bool(partial)])
    }

    private static func belongs(_ session: AgentSession, to team: TeamRun, member: String) -> Bool {
        let assignment = session.value["team"]
        if assignment != .null && (assignment["runId"].string != team.id ||
            assignment["memberId"].string != member || assignment["revision"].int != team.revision) { return false }
        let managed = session.value["managedBy"]
        return managed == .null || (managed["teamId"].string == team.id && managed["missionId"].string == team.missionID)
    }

    private static func lastActivity(_ session: AgentSession) -> String {
        let activity = session.value["attention"]["lastActivityAt"].string
        return activity.isEmpty ? session.value["createdAt"].string : activity
    }

    private static func soloRow(_ session: AgentSession, fresh: Bool) -> JSON {
        let model = session.value["model"].string
        return agentRow(
            id: session.id, projectID: session.project, session: session, teamID: "",
            title: session.title, role: "Solo", model: model.isEmpty ? providerName(session.provider) : model,
            state: soloState(session), updatedAt: lastActivity(session), fresh: fresh
        )
    }

    private static func soloState(_ session: AgentSession) -> SwarmAgent.State {
        if session.recordingError || session.status == "unavailable" || session.attention == "unavailable" { return .fault }
        if session.status == "exited" || session.attention == "exited" { return .stopped }
        if session.needsYou {
            return session.value["attention"]["prompt"]["id"].number == nil ? .input : .prompt
        }
        if session.status == "starting" { return .queued }
        switch session.attention {
        case "working": return .working
        case "idle", "turn-finished": return .waiting
        default: return .unknown
        }
    }

    private static func agentRow(
        id: String, projectID: String, session: AgentSession?, teamID: String, title: String, role: String,
        model: String, state: SwarmAgent.State, updatedAt: String, fresh: Bool
    ) -> JSON {
        let live = state.needsInput || [.working, .waiting, .inReview, .queued].contains(state)
        let activity: String
        switch state {
        case .inReview: activity = "Delegated provider permission"
        case .waiting where session?.attention == "turn-finished": activity = "Turn finished"
        case .working:
            let tool = session?.value["attention"]["lastTool"]["tool"].string ?? ""
            activity = identifier(tool) ? label(tool) : ""
        default: activity = ""
        }
        return .object([
            "id": .string(id), "projectId": .string(projectID),
            "sessionId": .string(session?.id ?? ""), "teamId": .string(teamID),
            "title": .string(label(title)), "role": .string(label(role)), "model": .string(label(model)),
            "state": .string(state.rawValue), "active": .bool(fresh && live),
            "needsInput": .bool(fresh && state.needsInput), "activity": .string(activity),
            "updatedAt": .string(label(updatedAt))
        ])
    }

    static func validProjectID(_ id: String) -> Bool {
        !id.isEmpty && id.allSatisfy { $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-") }
    }

    private static func identifier(_ id: String) -> Bool {
        (1...128).contains(id.utf8.count) && id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || "-_.".contains($0)) }
    }

    private static let sensitive = try? NSRegularExpression(
        pattern: #"(?i)(?:^|[\s="'(<:])(?:/|~[/\\])|\\|\b(?:bearer\s+|(?:api[_-]?key|password|secret|token)\s*[:=]|sk-[a-z0-9_-]{12,}|gh[pousr]_|github_pat_|xox[baprs]-)"#
    )

    static func label(_ text: String, fallback: String = "") -> String {
        guard let sensitive, !text.isEmpty, text.utf8.count <= 512, text.rangeOfCharacter(from: .controlCharacters) == nil,
              sensitive.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) == nil else { return fallback }
        return text
    }
}

extension CitySnapshot {
    static func codeMap(_ map: JSON) throws -> JSON {
        switch map["state"].string {
        case "disabled":
            return .object(["state": .string("disabled")])
        case "unavailable" where ["none-built", "too-large"].contains(map["reason"].string):
            return .object(["state": .string("unavailable"), "reason": map["reason"]])
        case "ready": break
        default: throw DesktopError("The host returned an unreadable code map.")
        }
        let head = map["head"].string
        let truncated = map["truncated"]
        guard map["lane"] == .string("shared"), (40...64).contains(head.utf8.count),
              head.allSatisfy({ $0.isASCII && $0.isHexDigit }), timestamp(map["builtAt"]),
              case .array(let rawAreas) = map["areas"], case .array(let rawLinks) = map["links"],
              case .bool(let fewerAreas) = truncated["areas"], case .bool(let fewerLinks) = truncated["links"]
        else { throw DesktopError("The host returned an unreadable code map.") }

        var ids = Set<String>()
        let areas = rawAreas.prefix(120).compactMap { area -> JSON? in
            let id = area["id"].string
            guard relativePath(id, area: true), count(area["files"]), count(area["symbols"]),
                  ids.insert(id).inserted else { return nil }
            return .object(["id": .string(id), "files": area["files"], "symbols": area["symbols"]])
        }
        let links = rawLinks.prefix(400).compactMap { link -> JSON? in
            guard ids.contains(link["source"].string), ids.contains(link["target"].string),
                  count(link["weight"]) else { return nil }
            return .object(["source": link["source"], "target": link["target"], "weight": link["weight"]])
        }
        return .object([
            "state": .string("ready"), "lane": .string("shared"), "head": .string(head), "builtAt": map["builtAt"],
            "areas": .array(areas), "links": .array(links),
            "truncated": .object([
                "areas": .bool(fewerAreas || areas.count != rawAreas.count),
                "links": .bool(fewerLinks || links.count != rawLinks.count)
            ])
        ])
    }

    static func touches(_ context: JSON, sessionID: String) throws -> JSON {
        guard context["sessionId"] == .string(sessionID),
              case .bool(let observable) = context["observable"], case .bool = context["complete"],
              case .bool(let truncated) = context["truncated"], count(context["graphQueries"]),
              case .array(let rawFiles) = context["files"]
        else { throw DesktopError("The host returned unreadable session activity.") }

        let files = rawFiles.prefix(300).compactMap { file -> JSON? in
            guard observable, relativePath(file["path"].string, area: false),
                  count(file["reads"]), count(file["edits"]), timestamp(file["lastAt"]) else { return nil }
            return .object([
                "path": file["path"], "reads": file["reads"], "edits": file["edits"], "lastAt": file["lastAt"]
            ])
        }
        return .object([
            "sessionId": .string(sessionID), "observable": .bool(observable), "complete": context["complete"],
            "graphQueries": observable ? context["graphQueries"] : .number(0), "files": .array(files),
            "truncated": .bool(truncated || files.count != rawFiles.count)
        ])
    }

    static func relativePath(_ path: String, area: Bool) -> Bool {
        if area && path == "." { return true }
        guard !label(path).isEmpty, !area || path.utf16.count <= 300, !path.hasPrefix("~"), !path.contains(":")
        else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
            !$0.isEmpty && $0 != ".." && $0 != "." && $0 != ".git"
        }
    }

    private static func count(_ value: JSON) -> Bool {
        guard let number = value.number else { return false }
        return (0...9_007_199_254_740_991).contains(number) && number.rounded() == number
    }

    private static func timestamp(_ value: JSON) -> Bool {
        let text = value.string
        return (20...35).contains(text.utf8.count) &&
            text.allSatisfy { $0.isASCII && ($0.isNumber || "-T:.+Z".contains($0)) }
    }
}
