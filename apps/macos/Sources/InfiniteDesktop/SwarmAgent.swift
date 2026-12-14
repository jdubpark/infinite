import InfiniteCore

struct SwarmAgent: Identifiable, Equatable {
    enum State: String {
        case prompt = "Prompt open"
        case input = "Input requested"
        case inReview = "In review"
        case working = "Working"
        case waiting = "Waiting"
        case queued = "Queued"
        case reported = "Reported"
        case stopped = "Stopped"
        case fault = "Unavailable"
        case unknown = "Unknown"

        var needsInput: Bool { self == .prompt || self == .input }
    }

    let id: String
    let role: String
    let title: String
    let model: String
    let location: String?
    let state: State
    let activity: String
    let lastActivityAt: String
    let session: AgentSession?
    let assignment: JSON?
}

extension SwarmAgent {
    static func roster(for team: TeamRun, sessions: [String: AgentSession]) -> [SwarmAgent] {
        team.members.filter { $0["revision"].int == team.revision }.map { member in
            let session = sessions[member["sessionId"].string]
            let attention = session?.value["attention"] ?? .null
            let role = member["role"].string
            let task = assignment(for: member, in: team)
            let title = firstText(
                task?["title"].string,
                member["title"].string, session?.title, TeamRun.roleName(role)
            )
            let provider = firstText(session?.provider, member["provider"].string, team.provider)
            let model = firstText(
                member["modelProfile"]["label"].string, session?.value["teamModelProfile"]["label"].string,
                session?.value["model"].string, providerName(provider)
            )
            let executionLocation = session?.value["executionLocation"].string
            let location = executionLocation == "cloud" || executionLocation == "laptop" ? executionLocation : nil
            let state = Self.state(for: member, in: team, session: session)
            let activity: String
            switch state {
            case .prompt, .input:
                activity = firstText(attention["prompt"]["title"].string, session?.now)
            case .working:
                activity = firstText(session?.now, attention["lastTool"]["tool"].string)
            case .inReview:
                activity = "Delegated provider permission"
            case .waiting where session?.attention == "turn-finished":
                activity = "Turn finished"
            case .stopped:
                activity = member["stoppedReason"].string
            default:
                activity = ""
            }
            let lastActivityAt = [
                attention["lastActivityAt"].string, member["lastActivityAt"].string,
                member["reportedAt"].string, member["startedAt"].string
            ].max() ?? ""
            return SwarmAgent(
                id: member["memberId"].string, role: role, title: title, model: model, location: location,
                state: state, activity: activity, lastActivityAt: lastActivityAt, session: session, assignment: task
            )
        }
    }

    private static func assignment(for member: JSON, in team: TeamRun) -> JSON? {
        let id = member["taskId"].string
        guard !id.isEmpty else { return nil }
        guard member["role"].string == "scout" else { return team.task(id) }
        let discovery = team.value["discovery"]
        guard discovery["revision"].int == team.revision else { return nil }
        return discovery["tasks"].array.first { $0["id"].string == id && $0["memberId"] == member["memberId"] }
    }

    static func state(for member: JSON, in team: TeamRun, session: AgentSession?) -> State {
        let status = member["status"].string
        switch status {
        case "queued": return .queued
        case "reported": return .reported
        case "stopped": return .stopped
        case "unavailable": return .fault
        case "running", "waiting": break
        default: return .unknown
        }

        let unobserved: State = status == "waiting" ? .waiting : .unknown
        guard let session else { return unobserved }
        if session.recordingError || session.status == "unavailable" || session.attention == "unavailable" { return .fault }
        if session.status == "exited" || session.attention == "exited" { return .stopped }
        if session.needsYou {
            guard session.value["attention"]["prompt"]["id"].number != nil else { return .input }
            return reviewingPrompt(in: team, session: session) ? .inReview : .prompt
        }
        if status == "waiting" { return .waiting }
        if session.status == "starting" { return .queued }
        guard session.running else { return .unknown }
        switch session.attention {
        case "working": return .working
        case "idle", "turn-finished": return .waiting
        default: return .unknown
        }
    }

    private static func reviewingPrompt(in team: TeamRun, session: AgentSession) -> Bool {
        let prompt = session.value["attention"]["prompt"]
        guard let promptID = prompt["id"].number else { return false }
        let decisions = team.value["permissionDecisions"].array
        guard let latest = decisions.last(where: {
            $0["targetSessionId"].string == session.id && $0["promptId"].number == promptID &&
                ($0["revision"] == .null || $0["revision"].int == team.revision) &&
                ($0["promptHash"] == .null || prompt["hash"] == .null || $0["promptHash"] == prompt["hash"])
        }) else { return false }
        return latest["promptClosedAt"] == .null &&
            ["pending", "reviewing", "approved", "answering"].contains(latest["status"].string)
    }

    private static func firstText(_ values: String?...) -> String {
        values.compactMap { $0 }.first { !$0.isEmpty } ?? ""
    }
}
