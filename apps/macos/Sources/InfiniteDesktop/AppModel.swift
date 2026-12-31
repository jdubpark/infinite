import SwiftUI
import InfiniteCore

struct AgentSession: Identifiable, Equatable {
    let value: JSON
    var id: String { value["id"].string }
    var title: String { value["title"].string }
    var provider: String { value["provider"].string }
    var project: String { value["projectId"].string }
    var path: String { value["cwd"].string }
    var status: String { value["status"].string }
    var outputTailIncomplete: Bool { value["outputTailIncomplete"].bool }
    var attention: String { value["attention"]["state"].string }
    var now: String { value["attention"]["now"].string }
    var backend: String { value["backend"].string }
    var managedBy: SessionManagement? { try? value["managedBy"].decoded() }
    var managed: Bool { managedBy != nil }
    var terminalOpen: Bool { !managed || needsYou }
    private static let ended: Set<String> = ["exited", "unavailable", "recording-error"]
    var running: Bool { (status == "running" || status == "starting") && !Self.ended.contains(attention) }
    var needsYou: Bool { running && attention == "needs-you" }
    var recordingError: Bool { status == "recording-error" || attention == "recording-error" }
    var displayState: String {
        switch running ? attention : (Self.ended.contains(attention) ? attention : status) {
        case "needs-you": return "Needs you"
        case "turn-finished": return "Turn finished"
        case "unavailable": return "Unreachable"
        case "recording-error": return "Recording error"
        case "": return "Running"
        case let value: return value.replacingOccurrences(of: "-", with: " ").capitalizedFirst
        }
    }
}
extension String { var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() } }

struct ChatMessage: Identifiable, Equatable {
    let id: String
    let role: String
    let text: String
    let toolName: String?
    let ts: Date?
    let seq: Int
    init(_ value: JSON) {
        id = value["id"].string; role = value["role"].string; text = value["text"].string; seq = value["seq"].int
        toolName = value["toolName"].string.isEmpty ? nil : value["toolName"].string
        ts = ISO8601DateFormatter.flexible.date(from: value["ts"].string)
    }
}
struct ChatSummary: Equatable {
    let model: String
    let text: String
    let messages: Int
}
enum SessionViewMode: String { case chat, screen }
extension ISO8601DateFormatter {
    static let flexible: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()
}

struct TeamResumeFailure: Equatable {
    let message: String

    static func retainingExisting(_ failures: [String: TeamResumeFailure], teamIDs: Set<String>) -> [String: TeamResumeFailure] {
        Dictionary(uniqueKeysWithValues: failures.filter { teamIDs.contains($0.key) })
    }
}

enum WorkspaceRoute: Equatable {
    case home
    case swarm(String?)
    case understanding
    case cost
    case mission(String)
    case team(id: String, fromMission: String?)
    case sessions

    var teamID: String? {
        switch self {
        case .team(let id, _): return id
        case .swarm(let id): return id
        default: return nil
        }
    }
}

enum HostConnectionState: Equatable {
    case disconnected(error: String = "")
    case connecting(profileID: String)
    case connected
    case offline(error: String)

    var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }

    var isConnecting: Bool {
        if case .connecting = self { return true }
        return false
    }

    var error: String {
        switch self {
        case .disconnected(let error), .offline(let error): return error
        case .connecting, .connected: return ""
        }
    }

    var connectingProfileID: String? {
        if case .connecting(let profileID) = self { return profileID }
        return nil
    }
}

@MainActor final class AppModel: ObservableObject {
    @Published var profiles: [HostProfile] = []
    @Published var pendingEnrollments: [PendingEnrollmentRecord] = []
    @Published var activeID = "" {
        didSet {
            if activeID != oldValue {
                connectionGeneration = UUID()
                if let aborted = takeConnectingClient() {
                    Task { @MainActor [weak self] in await self?.deps.closeClient(aborted) }
                }
                if connectedProfileID != nil { connectedProfileID = nil }
                if connectionState != .disconnected() { connectionState = .disconnected() }
            }
        }
    }
    @Published var me: JSON = .null
    @Published private(set) var auditWitness: DesktopAuditWitnessState?
    func publishAuditWitness(_ state: DesktopAuditWitnessState?) { auditWitness = state }
    let auditQueue = DraftKeyQueue()
    var lastAuditRefreshAt = Date.distantPast
    var auditPollTask: Task<Void, Never>?
    var initialAuditPending = true
    var auditCredentialKey: String?
    @Published var sessions: [AgentSession] = []
    var sessionsByID: [String: AgentSession] {
        Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
    private var sessionList = SessionList()
    @Published var resources: JSON = .null
    @Published var selectedID: String? { didSet { if selectedID != oldValue { mount(selectedID); syncLiveSubscription() } } }
    @Published var secondaryID: String? { didSet { if secondaryID != oldValue { mount(secondaryID); syncLiveSubscription() } } }
    @Published private(set) var mounted: [String] = []
    @Published private(set) var connectionState: HostConnectionState = .disconnected()
    @Published private(set) var displayVisible = false
    @Published private(set) var sessionsDisplayStale = false
    @Published private(set) var sessionsLoaded = false
    @Published var message = ""
    @Published var showingPair = false
    @Published var showingCreate = false
    @Published var pendingCreation = DraftRecord()
    @Published var teams: [TeamRun] = [] {
        didSet {
            if showingSwarm, !teams.contains(where: { $0.id == selectedTeamID }) { showSwarm() }
        }
    }
    private var lastSwarmID: String?
    @Published var route: WorkspaceRoute = .home {
        didSet {
            guard route != oldValue else { return }
            if case .swarm(let id) = route { lastSwarmID = id }
            if let oldTeam = oldValue.teamID { pruneTeamModel(oldTeam) }
            if case .mission(let oldMission) = oldValue { pruneMissionModel(oldMission) }
            syncLiveSubscription()
        }
    }
    @Published var understandingWorkspaceID: String?
    private(set) var cost: CostModel?
    @Published var projectFilter: String?
    @Published private(set) var projectGroups = ProjectGroupList.empty
    @Published private(set) var board = Board.empty
    @Published private(set) var boardFresh = false
    @Published private(set) var boardError = ""
    @Published private(set) var halt = HaltView.clear
    private var haltRetryAt = Date.distantPast
    @Published var pendingMissionCreation = DraftRecord()
    var missionModels: [String: MissionModel] = [:]
    @Published var showingCreateTeam = false
    @Published var pendingTeamCreation = DraftRecord()
    @Published private(set) var teamsFresh = false
    @Published private(set) var teamsDisplayStale = false
    @Published private(set) var teamsLoaded = false
    @Published private(set) var resumingTeams: Set<String> = []
    @Published private(set) var teamResumeFailures: [String: TeamResumeFailure] = [:]
    var teamModels: [String: TeamModel] = [:]
    var resourceWatchers = 0
    private static let keepAlive = 3
    let cmux = CmuxViewModel()
    private(set) var connectedProfileID: String?
    private var connectingClient: (generation: UUID, client: RemoteClient)?
    private func takeConnectingClient(for generation: UUID? = nil) -> RemoteClient? {
        guard let pending = connectingClient, generation == nil || pending.generation == generation else { return nil }
        connectingClient = nil
        return pending.client
    }
    private var creatingKinds = Set<String>()
    private var draftEpochs: [String: Int] = [:]
    private let draftQueue = DraftKeyQueue()
    let deps: AppModelDependencies
    let liveCoordinator = DesktopLiveCoordinator()
    var client: RemoteClient?
    var terminals: [String: SessionModel] = [:]
    private var pollTask: Task<Void, Never>?
    private(set) var connectionGeneration = UUID() { didSet { resetAuditWitness() } }
    private var displayGeneration = UUID()
    private var pollGeneration = UUID()
    private var sessionsSnapshotVersion: UInt64 = 0
    private var teamsSnapshotVersion: UInt64 = 0
    private lazy var sessionFreshness = DisplayFreshness { [weak self] in self?.sessionsDisplayStale = $0 }
    private lazy var teamFreshness = DisplayFreshness { [weak self] in self?.teamsDisplayStale = $0 }

    var connected: Bool { connectionState.isConnected }
    var connecting: Bool { connectionState.isConnecting }
    var connectionError: String { connectionState.error }
    var showingHome: Bool { route == .home }
    var showingCost: Bool { route == .cost }
    var showingUnderstanding: Bool { route == .understanding }
    var selectedTeamID: String? { route.teamID }
    var showingSwarm: Bool { if case .swarm = route { return true }; return false }
    var selectedMissionID: String? { if case .mission(let id) = route { return id }; return nil }
    var teamOpenedFrom: String? { if case .team(_, let mission) = route { return mission }; return nil }

    var active: HostProfile? { profiles.first { $0.id == activeID } }
    var projects: [JSON] { me["projects"].array }
    var isOwner: Bool { me["role"].string == "owner" }
    var summaryModel: String? { let model = me["capabilities"]["summaries"]["model"].string; return model.isEmpty ? nil : model }
    var teamsEnabled: Bool { me["teams"]["enabled"].bool }
    var usageEnabled: Bool { me["usage"]["enabled"].bool }
    func costModel() -> CostModel? {
        if let cost { return cost }
        guard let client else { return nil }
        let model = CostModel(client: client, owner: isOwner)
        model.setDisplayVisible(displayVisible)
        cost = model; return model
    }
    func showCost() { route = .cost }
    func showUnderstanding(workspace: String? = nil) {
        let requested = workspace ?? understandingWorkspaceID ?? projectFilter
        if let requested, projectGroups.group(requested) != nil { understandingWorkspaceID = requested }
        else if understandingWorkspaceID == nil { understandingWorkspaceID = projectGroups.groups.first?.id }
        route = .understanding
    }
    var teamLineup: JSON { me["teams"]["lineup"] }
    func projectName(_ id: String) -> String { projects.first { $0["id"].string == id }?["name"].string ?? id }
    var teamProviders: [String] { let all = me["providers"].array.map(\.string); return all.contains("claude") ? ["claude"] + all.filter { $0 != "claude" } : all }
    func teamWorkspaceReady(_ id: String) -> Bool { !(projects.first { $0["id"].string == id }?["team"]["checks"].array.isEmpty ?? true) }
    var defaultTeamWorkspace: String { (projects.first { !$0["team"]["checks"].array.isEmpty } ?? projects.first)?["id"].string ?? "" }
    private var transportOperationCorrelation: Bool?
    var liveEventsVersion: Int { me["capabilities"]["liveEvents"].int >= 2 ? 2 : 1 }
    var supportsOperationCorrelation: Bool { transportOperationCorrelation ?? (me["capabilities"]["operationCorrelation"].int == 1) }

    private func syncOperationCorrelation(_ supported: Bool) {
        transportOperationCorrelation = supported
        for model in teamModels.values { model.supportsOperationCorrelation = supported }
        for model in missionModels.values { model.supportsOperationCorrelation = supported }
        for terminal in terminals.values { terminal.supportsOperationCorrelation = supported }
    }
    init(deps: AppModelDependencies = .live) {
        self.deps = deps
        (profiles, activeID) = deps.loadProfiles()
        pendingEnrollments = deps.loadPendingEnrollments()
        wireLiveCoordinator()
    }
    func start() { if active != nil { Task { await connect() } } }
    func setDisplayVisible(_ visible: Bool) {
        guard displayVisible != visible else { return }
        displayVisible = visible
        displayGeneration = UUID()
        for terminal in terminals.values { terminal.setDisplayVisible(visible) }
        for model in teamModels.values { model.setDisplayVisible(visible) }
        for model in missionModels.values { model.setDisplayVisible(visible) }
        cost?.setDisplayVisible(visible)
        cmux.setDisplayVisible(visible)
        syncLiveSubscription()
        if visible { startPolling() } else { stopPolling() }
        scheduleAuditRefresh()
    }

    private func wireLiveCoordinator() {
        liveCoordinator.onEvent = { [weak self] topic, data, _ in
            self?.handleLiveEvent(topic: topic, data: data)
        }
        liveCoordinator.onResync = { [weak self] topic, _ in
            self?.handleLiveResync(topic: topic)
        }
        liveCoordinator.onLiveStateChange = { [weak self] in
            self?.handleLiveStateChanged()
        }
    }

    private func handleLiveStateChanged() {
        guard displayVisible, client != nil, me != .null else { return }
        let liveActive = liveCoordinator.isLive(topic: "sessions")
            && (!teamsEnabled || liveCoordinator.isLive(topic: "teams"))
        if !liveActive {
            stopPolling()
            startPolling()
        }
        for model in teamModels.values { model.liveStateChanged() }
        for model in missionModels.values { model.liveStateChanged() }
        for terminal in terminals.values { terminal.liveStateChanged() }
    }

    private func syncLiveSubscription() {
        guard displayVisible, let client, me != .null else {
            liveCoordinator.stop()
            return
        }
        var topics = ["sessions", "teams", "goals", "missions"]
        for id in visibleIDs where UUID(uuidString: id) != nil {
            topics.append("session/\(id.lowercased())")
        }
        if let teamID = selectedTeamID, UUID(uuidString: teamID) != nil {
            topics.append("blackboard/\(teamID.lowercased())")
        }
        if let missionID = selectedMissionID, UUID(uuidString: missionID) != nil {
            topics.append("mission/\(missionID.lowercased())/progress")
        }
        liveCoordinator.configure(
            client: client,
            liveEventsVersion: liveEventsVersion,
            displayVisible: displayVisible,
            topics: topics
        )
    }

    private func handleLiveEvent(topic: String, data: JSON) {
        guard displayVisible else { return }
        if topic == "sessions" {
            let incoming = data["sessions"].array.map(AgentSession.init).sorted {
                if $0.needsYou != $1.needsYou { return $0.needsYou }
                if $0.running != $1.running { return $0.running }
                return $0.value["createdAt"].string > $1.value["createdAt"].string
            }
            if !incoming.isEmpty || data["sessions"] != .null {
                sessionsSnapshotVersion &+= 1
                if incoming != sessions { sessions = incoming }
                sessionsLoaded = true
                sessionFreshness.recovered()
                for session in sessions { terminals[session.id]?.observe(session.value) }
            }
            return
        }
        if topic == "teams" {
            let next = TeamRun.blockedFirst(data["teams"].array.map(TeamRun.init).sorted {
                if $0.needsYou != $1.needsYou { return $0.needsYou }
                if $0.finished != $1.finished { return $1.finished }
                return $0.createdAt > $1.createdAt
            })
            teamsSnapshotVersion &+= 1
            if next != teams { teams = next }
            teamsLoaded = true
            for team in next { teamModels[team.id]?.observeListRow(team) }
            if !teamsFresh { teamsFresh = true }
            teamFreshness.recovered()
            return
        }
        if topic == "missions" {
            for item in data["missions"].array {
                let mission = Mission(item)
                if !mission.id.isEmpty { missionModels[mission.id]?.observe(mission) }
            }
            Task { [weak self] in
                guard let self else { return }
                await self.refreshBoard(self.connectionGeneration, self.displayGeneration)
            }
            return
        }
        if topic == "goals" {
            Task { [weak self] in
                guard let self else { return }
                await self.refreshBoard(self.connectionGeneration, self.displayGeneration)
            }
            return
        }
        if topic.hasPrefix("session/") {
            let id = String(topic.dropFirst("session/".count))
            if data["state"] != .null { terminals[id]?.observe(data["state"]) }
            terminals[id]?.wakeChat()
            return
        }
        if topic.hasPrefix("blackboard/") {
            let id = String(topic.dropFirst("blackboard/".count))
            if let model = teamModels[id] { Task { await model.poll() } }
            return
        }
        if topic.hasPrefix("mission/"), topic.hasSuffix("/progress") {
            let trimmed = String(topic.dropFirst("mission/".count).dropLast("/progress".count))
            if let model = missionModels[trimmed] { Task { await model.poll() } }
            return
        }
        if topic == "refetch" {
            handleLiveResync(topic: data["topic"].string.lowercased())
        }
    }

    private func handleLiveResync(topic: String) {
        guard displayVisible else { return }
        if topic.hasPrefix("blackboard/") {
            let id = String(topic.dropFirst("blackboard/".count))
            if let model = teamModels[id] { Task { await model.poll() } }
            return
        }
        if topic.hasPrefix("mission/"), topic.hasSuffix("/progress") {
            let id = String(topic.dropFirst("mission/".count).dropLast("/progress".count))
            if let model = missionModels[id] { Task { await model.poll() } }
            return
        }
        if topic.hasPrefix("session/") {
            let id = String(topic.dropFirst("session/".count))
            terminals[id]?.wakeChat()
            return
        }
        Task { [weak self] in await self?.refresh(includeResources: false) }
    }

    private func startPolling() {
        guard pollTask == nil, client != nil, me != .null, displayVisible else { return }
        let connection = connectionGeneration
        let run = UUID(); pollGeneration = run
        pollTask = Task { [weak self] in
            var count = 0
            while !Task.isCancelled {
                guard let self, self.pollGeneration == run, self.connectionGeneration == connection, self.displayVisible else { break }
                await self.refresh(includeResources: self.resourceWatchers > 0 && count % 3 == 0)
                count += 1
                let liveActive = self.liveCoordinator.isLive(topic: "sessions")
                    && (!self.teamsEnabled || self.liveCoordinator.isLive(topic: "teams"))
                let intervalNs: UInt64 = liveActive ? 15_000_000_000 : 2_000_000_000
                try? await Task.sleep(nanoseconds: intervalNs)
            }
            guard let self, self.pollGeneration == run else { return }
            self.pollTask = nil
        }
    }

    private func stopPolling() {
        pollGeneration = UUID()
        pollTask?.cancel(); pollTask = nil
    }

    var visibleIDs: [String] { [selectedID, secondaryID].compactMap { $0 }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } } }
    private func mount(_ id: String?) {
        var next = mounted.filter { $0 != id }
        if let id { next.insert(id, at: 0) }
        let visible = visibleIDs
        let kept = next.filter { visible.contains($0) } + next.filter { !visible.contains($0) }
        let retained = Array(kept.prefix(max(Self.keepAlive, visible.count)))
        let evicted = mounted.filter { !retained.contains($0) }
        if retained != mounted { mounted = retained }
        for id in evicted { evict(id) }
    }
    func unmount(_ id: String) {
        mounted.removeAll { $0 == id }
        evict(id)
    }
    private func evict(_ id: String) {
        guard let terminal = terminals[id] else { return }
        let retained = !terminal.draft.text.isEmpty || terminal.draft.pending != nil
        if !retained { terminals[id] = nil }
        Task { await terminal.detach(); if retained { terminal.releaseDisplay() } }
    }
    func persistProfiles() { deps.saveProfiles(profiles, activeID) }

    func pair(label: String, origin: String, token: String, relay: String) async throws {
        var profile = HostProfile(label: label.isEmpty ? "Server" : label, origin: origin.trimmingCharacters(in: .whitespacesAndNewlines), relayMachineID: relay.isEmpty ? nil : relay.lowercased())
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = RemoteClient(profile: profile, token: trimmedToken)
        do {
            let identity = try await candidate.request("/me")
            profile.pinnedMachineID = identity["machine"]["id"].string
            if profile.pinnedMachineID?.isEmpty != false { throw DesktopError("The server did not identify itself.") }
            if label.isEmpty { profile.label = identity["machine"]["label"].string.isEmpty ? "Server" : identity["machine"]["label"].string }
            try DeviceKeychain.save(trimmedToken, for: profile.id)
            profiles.append(profile); activeID = profile.id; persistProfiles()
            if let upgraded = try? await upgradeProfileToV2(profile: profile, v1Client: candidate, identity: identity) {
                await deps.closeClient(upgraded.client)
            } else {
                await candidate.close()
            }
            showingPair = false; await connect()
        } catch { await candidate.close(); throw error }
    }
    func connect() async {
        if connectionState.connectingProfileID == activeID { return }
        let profile = active
        liveCoordinator.stop()
        stopPolling(); connectionGeneration = UUID(); let generation = connectionGeneration
        let previousTerminals = Array(terminals.values); terminals.removeAll()
        for model in teamModels.values { model.stopPolling() }; for model in missionModels.values { model.stopPolling() }
        let previousClient = client; client = nil; connectedProfileID = nil; let supersededClient = takeConnectingClient()
        connectionState = .connecting(profileID: activeID)
        sessions = []; sessionList = SessionList(); resources = .null; me = .null; transportOperationCorrelation = nil
        pendingCreation = DraftRecord(); pendingTeamCreation = DraftRecord(); pendingMissionCreation = DraftRecord()
        teams = []; projectFilter = nil; route = .home; teamModels.removeAll(); teamResumeFailures = [:]; teamsFresh = false
        lastSwarmID = nil
        projectGroups = .empty; board = .empty; boardFresh = false; boardError = ""; missionModels.removeAll(); cost = nil
        halt = .clear; haltRetryAt = .distantPast
        understandingWorkspaceID = nil
        sessionsLoaded = false; teamsLoaded = false
        sessionFreshness.recovered(); teamFreshness.recovered()
        if let supersededClient { await deps.closeClient(supersededClient) }
        for terminal in previousTerminals { await terminal.detach() }; if let previousClient { await deps.closeClient(previousClient) }
        guard generation == connectionGeneration else { return }
        if activeID != (profile?.id ?? "") { connectionState = .disconnected(); return }
        selectedID = nil; secondaryID = nil; mounted = []; message = ""
        guard let profile else { connectionState = .disconnected(); return }
        do {
            let built = try makeClient(for: profile)
            var next = built.client
            connectingClient = (generation, next)
            let onCapabilitiesChanged: @Sendable (Bool) -> Void = { [weak self] supported in
                Task { @MainActor in
                    guard let self, self.connectionGeneration == generation else { return }
                    self.syncOperationCorrelation(supported)
                }
            }
            await next.setOnCapabilitiesChanged(onCapabilitiesChanged)
            var identity = try await deps.fetchIdentity(next)
            guard generation == connectionGeneration, activeID == profile.id else {
                if generation == connectionGeneration { connectionState = .disconnected() }
                if let stale = takeConnectingClient(for: generation) { await deps.closeClient(stale) }
                return
            }
            if built.isV2 {
                try? deps.removeToken(profile.id)
                if let authV2 = built.authV2 { recoverProfileKeepingAuditPin(profile, authV2: authV2, identity: identity) }
            } else if let upgraded = try await upgradeProfileToV2(profile: profile, v1Client: next, identity: identity) {
                next = upgraded.client
                identity = upgraded.identity
                connectingClient = (generation, next)
                await next.setOnCapabilitiesChanged(onCapabilitiesChanged)
                guard generation == connectionGeneration, activeID == profile.id else {
                    if generation == connectionGeneration { connectionState = .disconnected() }
                    if let stale = takeConnectingClient(for: generation) { await deps.closeClient(stale) }
                    return
                }
                retainUpgradePin(profile, credentialKey: upgraded.credentialCheckpointKey)
            }
            let correlated = identity["capabilities"]["operationCorrelation"].int == 1
            await next.setOperationCorrelationSupported(correlated)
            guard let (createDraft, teamDraft, missionDraft) = try await readProfileDrafts(profile.id, generation: generation),
                  generation == connectionGeneration, activeID == profile.id else {
                if generation == connectionGeneration && activeID != profile.id { connectionState = .disconnected() }
                if let stale = takeConnectingClient(for: generation) { await deps.closeClient(stale) }
                return
            }
            _ = takeConnectingClient(for: generation)
            client = next; connectedProfileID = profile.id; me = identity; transportOperationCorrelation = correlated
            pendingCreation = createDraft; pendingTeamCreation = teamDraft; pendingMissionCreation = missionDraft
            connectionState = .connected; persistProfiles(); syncLiveSubscription(); startPolling()
            await observeAudit(identity, generation: generation)
        } catch {
            if let stale = takeConnectingClient(for: generation) { await deps.closeClient(stale) }
            guard generation == connectionGeneration else { return }
            message = error.localizedDescription
            connectionState = client == nil ? .disconnected(error: error.localizedDescription) : .offline(error: error.localizedDescription)
            sessionFreshness.failed()
        }
    }
    private func readProfileDrafts(_ profileID: String, generation: UUID) async throws -> (DraftRecord, DraftRecord, DraftRecord)? {
        let keys = ["\(profileID):create", "\(profileID):create-team", "\(profileID):create-mission"]
        while true {
            let epochs = keys.map { draftEpochs[$0, default: 0] }
            let c = try await draftQueue.run(keys[0]) { try await self.deps.readDraft(keys[0]) }
            let t = try await draftQueue.run(keys[1]) { try await self.deps.readDraft(keys[1]) }
            let m = try await draftQueue.run(keys[2]) { try await self.deps.readDraft(keys[2]) }
            guard generation == connectionGeneration, activeID == profileID else { return nil }
            if keys.indices.allSatisfy({ draftEpochs[keys[$0], default: 0] == epochs[$0] }) { return (c, t, m) }
        }
    }
    func refresh(includeResources: Bool = true) async {
        guard displayVisible, let client else { return }
        let generation = connectionGeneration, visibility = displayGeneration
        let startedSessionsVersion = sessionsSnapshotVersion
        do {
            let read = sessionList.begin()
            let answer = try await client.request(read.path)
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            var outcome = sessionList.accept(answer, to: read)
            if outcome == .unreadable {
                let plain = try await client.request("/sessions")
                guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
                outcome = sessionList.acceptPlain(plain, to: read)
            }
            if outcome == .replaced && sessionsSnapshotVersion == startedSessionsVersion {
                let next = sessionList.rows.map(AgentSession.init).sorted {
                    if $0.needsYou != $1.needsYou { return $0.needsYou }
                    if $0.running != $1.running { return $0.running }
                    return $0.value["createdAt"].string > $1.value["createdAt"].string
                }
                if next != sessions { sessions = next }
            }
            sessionsLoaded = true
            if !connected && connectedProfileID == activeID { connectionState = .connected; scheduleAuditRefresh() }
            sessionFreshness.recovered()
            if !message.isEmpty { message = "" }
            for session in sessions {
                if let terminal = terminals[session.id] {
                    terminal.observe(session.value)
                    if session.status == "running", terminal.observing && !terminal.attached { await terminal.attach() }
                }
            }
            if selectedID == nil { selectedID = (sessions.first { $0.running } ?? sessions.first)?.id }
            await refreshHalt(generation, visibility)
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            if teamsEnabled || !teams.isEmpty { await refreshTeams(generation, visibility) }
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            await refreshBoard(generation, visibility)
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            if includeResources {
                guard visibility == displayGeneration, displayVisible else { return }
                do {
                    let sample = try await client.request("/machine/resources")
                    if generation == connectionGeneration, visibility == displayGeneration, displayVisible { resources = sample }
                }
                catch {
                    guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
                    resources = .object(["unavailable": .string(error.localizedDescription)])
                }
            }
        } catch {
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            connectionState = .offline(error: error.localizedDescription)
            message = error.localizedDescription
            sessionFreshness.failed()
            for terminal in terminals.values { terminal.connectionLost() }
        }
    }
    private func refreshTeams(_ generation: UUID, _ visibility: UUID) async {
        guard displayVisible, generation == connectionGeneration, visibility == displayGeneration, let client else { return }
        let startedTeamsVersion = teamsSnapshotVersion
        do {
            let response = try await client.request("/teams?view=list")
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            guard teamsSnapshotVersion == startedTeamsVersion else { return }
            let next = TeamRun.blockedFirst(response["teams"].array.map(TeamRun.init).sorted {
                if $0.needsYou != $1.needsYou { return $0.needsYou }
                if $0.finished != $1.finished { return $1.finished }
                return $0.createdAt > $1.createdAt
            })
            if next != teams { teams = next }
            if !teamResumeFailures.isEmpty {
                let retained = TeamResumeFailure.retainingExisting(teamResumeFailures, teamIDs: Set(next.map(\.id)))
                if retained != teamResumeFailures { teamResumeFailures = retained }
            }
            teamsLoaded = true
            for team in next { teamModels[team.id]?.observeListRow(team) }
            pruneDetailModels()
            if !teamsFresh { teamsFresh = true }
            teamFreshness.recovered()
        } catch {
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            if teamsFresh { teamsFresh = false }
            teamFreshness.failed()
        }
    }
    private func refreshHalt(_ generation: UUID, _ visibility: UUID) async {
        guard Date() >= haltRetryAt, displayVisible, generation == connectionGeneration, visibility == displayGeneration, let client else { return }
        do {
            let next = HaltView(try await client.request("/halt"))
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            if next != halt { halt = next }
        } catch {
            guard generation == connectionGeneration, let refusal = error as? DesktopError,
                  refusal.status == 404 || refusal.code == "remote-endpoint-denied" else { return }
            haltRetryAt = Date().addingTimeInterval(60)
            if halt != .clear { halt = .clear }
        }
    }
    private func refreshBoard(_ generation: UUID, _ visibility: UUID) async {
        guard displayVisible, generation == connectionGeneration, visibility == displayGeneration, let client else { return }
        do {
            let groups = ProjectGroupList(try await client.request("/project-groups"))
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            let next = Board(try await client.request("/board"))
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            if groups != projectGroups { projectGroups = groups }
            if next != board { board = next }
            if let filter = projectFilter, groups.group(filter) == nil { projectFilter = nil }
            if let workspaceID = understandingWorkspaceID, groups.group(workspaceID) == nil { understandingWorkspaceID = nil }
            if !boardFresh { boardFresh = true }
            if !boardError.isEmpty { boardError = "" }
            pruneDetailModels()
        } catch {
            guard generation == connectionGeneration, visibility == displayGeneration, displayVisible else { return }
            if boardFresh { boardFresh = false }
            let text = (error as? DesktopError)?.status == 404 ? "This server has no project board yet. Update the host to use projects and missions." : error.localizedDescription
            if text != boardError { boardError = text }
        }
    }
    func showHome(project: String? = nil) {
        projectFilter = project
        route = .home
    }
    func showSwarm(team id: String? = nil) {
        let current = id ?? selectedTeamID ?? lastSwarmID
        if let current, teams.contains(where: { $0.id == current }) {
            route = .swarm(current)
        } else {
            route = .swarm(SwarmIndex(teams: teams, sessions: sessionsByID).firstID)
        }
    }
    func openMission(_ id: String) {
        route = .mission(id)
    }
    func openTeam(_ id: String, from mission: String? = nil) {
        _ = prepareTeamModel(for: id, fromMission: mission)
        route = .team(id: id, fromMission: mission)
    }
    func missionModel(for id: String) -> MissionModel? {
        if let existing = missionModels[id] { return existing }
        guard let client else { return nil }
        let row = board.items.first { $0.kind == .mission && $0.id == id } ?? board.items.first { $0.id == id }
        let model = MissionModel(seed: MissionSeed(id: id, row: row), client: client, role: me["role"].string)
        model.supportsOperationCorrelation = supportsOperationCorrelation
        model.isLiveTopicActive = { [weak self] in
            guard let self else { return false }
            return self.liveCoordinator.isLive(topic: "missions") || self.liveCoordinator.isLive(topic: "mission/\(id.lowercased())/progress")
        }
        model.setDisplayVisible(displayVisible)
        missionModels[id] = model; return model
    }
    private func clearPendingDraft(_ suffix: String, expectedProfileID: String? = nil, expectedRequestID: String? = nil, expectedID: @escaping @MainActor (AppModel) -> String?, clear: @escaping @MainActor (AppModel) -> Void) {
        let profileID = activeID, generation = connectionGeneration, key = "\(generation):\(suffix)", draftKey = "\(profileID):\(suffix)"
        guard let targetID = expectedID(self), expectedProfileID == nil || expectedProfileID == profileID, expectedRequestID == nil || expectedRequestID == targetID, !creatingKinds.contains(key) else { return }
        creatingKinds.insert(key)
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.creatingKinds.remove(key) }
            do { try await draftQueue.run(draftKey) { try await self.deps.clearDraftIfMatching(targetID, draftKey) }; draftEpochs[draftKey, default: 0] += 1; if self.connectionGeneration == generation && self.activeID == profileID && expectedID(self) == targetID { clear(self) } }
            catch { self.message = error.localizedDescription }
        }
    }
    private func reconcilePendingCreate(
        client: RemoteClient,
        path: String,
        prepared: PreparedOperation,
        reconcileRead: @Sendable (RemoteClient, String) async throws -> JSON
    ) async -> OperationReconciliationOutcome {
        if supportsOperationCorrelation {
            do {
                let lookup = try await reconcileRead(client, prepared.lookupPath())
                return prepared.evaluateLookup(lookup)
            } catch let error as DesktopError where error.status != 404 {
                return .heldUncertain(error.message)
            } catch {
            }
        }
        do {
            let existing = try await reconcileRead(client, "\(path)/\(prepared.operationID)")
            guard case .object = existing else {
                return .heldUncertain("malformed entity response")
            }
            let existingID = existing["id"].string.isEmpty ? existing[prepared.target.kind]["id"].string : existing["id"].string
            if existingID.lowercased() == prepared.operationID {
                return .settled(existing)
            }
            return .heldUncertain("mismatched entity response")
        } catch let error as DesktopError where error.status == 410 {
            return .superseded("The target was deleted.")
        } catch let error as DesktopError where error.status == 404 {
            return .replayable
        } catch {
            return .heldUncertain(error.localizedDescription)
        }
    }

    private func submitPendingCreate(kind: String, path: String, current: DraftRecord, currentID: @escaping @MainActor (AppModel) -> String?, setPending: (DraftRecord) -> Void, buildBody: (String) throws -> JSON) async throws -> JSON {
        guard connected, let client, connectedProfileID == activeID else { throw DesktopError("Connect to a server first.") }
        let profileID = activeID, generation = connectionGeneration, key = "\(generation):\(kind)", draftKey = "\(profileID):\(kind)"
        guard !creatingKinds.contains(key) else { throw DesktopError("A request is already in progress.") }
        creatingKinds.insert(key); defer { creatingKinds.remove(key) }
        let isRetry = current.pending != nil
        var activeRecord = current
        if activeRecord.pending == nil {
            let requestID = UUID().uuidString.lowercased()
            let record = DraftRecord(pending: PendingSend(id: requestID, text: String(decoding: try buildBody(requestID).data(), as: UTF8.self)))
            setPending(record); activeRecord = record
            do { try await draftQueue.run(draftKey) { try await self.deps.saveDraft(record, draftKey) }; draftEpochs[draftKey, default: 0] += 1 }
            catch { if generation == connectionGeneration && activeID == profileID { setPending(current) }; throw error }
        }
        guard generation == connectionGeneration && activeID == profileID else { throw DesktopError("Profile changed before sending the request.") }
        guard let activePending = activeRecord.pending else { throw DesktopError("Review the pending request before starting another.") }
        let body = try JSON.parse(Data(activePending.text.utf8))
        let targetKind = path == "/teams" ? "team" : path == "/missions" ? "mission" : "session"
        let prepared = try PreparedOperation(
            operationID: activePending.id,
            action: "create",
            method: "POST",
            path: path,
            target: OperationTarget(kind: targetKind, id: activePending.id),
            body: body
        )
        func clearPendingRecord() async throws -> Bool {
            try await self.draftQueue.run(draftKey) { try await self.deps.clearDraftIfMatching(activePending.id, draftKey) }
            self.draftEpochs[draftKey, default: 0] += 1
            return self.activeID == profileID && currentID(self) == activePending.id
        }
        if isRetry {
            let reconcileRead = deps.reconcileRequest
            let outcome = await reconcilePendingCreate(client: client, path: path, prepared: prepared, reconcileRead: reconcileRead)
            guard generation == connectionGeneration && activeID == profileID else {
                throw DesktopError("Profile changed while reconciling the request.")
            }
            switch outcome {
            case .settled(let latest):
                let resolved: JSON
                if let latest {
                    resolved = latest
                } else if let fetched = try? await reconcileRead(client, "\(path)/\(activePending.id)") {
                    resolved = fetched
                } else {
                    resolved = .object(["id": .string(activePending.id)])
                }
                if try await clearPendingRecord() { setPending(DraftRecord()) }
                return resolved
            case .superseded(let reason):
                if try await clearPendingRecord() { setPending(DraftRecord()) }
                throw DesktopError(reason, code: "request-conflict", status: 409)
            case .heldUncertain(let reason):
                throw DesktopError("Creation is still unconfirmed (\(reason)). Reconcile again when connected.", code: "delivery-unknown")
            case .replayable:
                break
            }
        }
        do {
            let result = try await deps.sendRequest(client, path, body)
            if case .indeterminate(_, let reason) = prepared.validateResponse(result, legacyHost: !supportsOperationCorrelation) {
                throw DesktopError(reason, code: "delivery-unknown")
            }
            if try await clearPendingRecord() { setPending(DraftRecord()) }
            return result
        } catch {
            if case .failed = PreparedOperation.classifyError(error) {
                if (try? await clearPendingRecord()) == true { setPending(DraftRecord()) }
            }
            throw error
        }
    }
    func createMission(groupID: String, objective: String) async throws {
        let generation = connectionGeneration
        let result = try await submitPendingCreate(kind: "create-mission", path: "/missions", current: pendingMissionCreation, currentID: { $0.pendingMissionCreation.pending?.id }, setPending: { pendingMissionCreation = $0 }) {
            .object(["requestId": .string($0), "groupId": .string(groupID), "objective": .string(objective.trimmingCharacters(in: .whitespacesAndNewlines))])
        }
        guard generation == connectionGeneration else { return }
        await refresh(); let id = result["id"].string.isEmpty ? result["mission"]["id"].string : result["id"].string
        if generation == connectionGeneration && !id.isEmpty { openMission(id) }
    }
    func clearMissionCreation(expectedProfileID: String? = nil, expectedRequestID: String? = nil) { clearPendingDraft("create-mission", expectedProfileID: expectedProfileID, expectedRequestID: expectedRequestID, expectedID: { $0.pendingMissionCreation.pending?.id }) { $0.pendingMissionCreation = DraftRecord() } }
    func resumeTeam(_ id: String) async {
        guard !resumingTeams.contains(id), let model = teamModel(for: id) else { return }
        guard !model.busy, model.pending == nil else {
            teamResumeFailures[id] = TeamResumeFailure(message: "Another request for this team is unconfirmed or in progress. Open the team to check it.")
            return
        }
        resumingTeams.insert(id)
        teamResumeFailures[id] = nil
        if model.behind { await model.poll() }
        guard !model.behind, model.run?.offersResume == true else {
            resumingTeams.remove(id)
            teamResumeFailures[id] = TeamResumeFailure(message: model.behind
                ? "This team changed and could not be read again. Try again, or open the team."
                : "This team can no longer be resumed from here. Open the team to see where it stands.")
            pruneTeamModel(id)
            return
        }
        await model.perform("resume")
        resumingTeams.remove(id)
        teamResumeFailures[id] = model.noticeIsError ? TeamResumeFailure(message: model.notice) : nil
        pruneTeamModel(id)
    }
    func clearTeamResumeFailure(_ id: String) { teamResumeFailures[id] = nil }
    func teamModel(for id: String) -> TeamModel? {
        prepareTeamModel(for: id, fromMission: selectedTeamID == id ? teamOpenedFrom : nil)
    }
    private func prepareTeamModel(for id: String, fromMission missionID: String?) -> TeamModel? {
        if let existing = teamModels[id] { return existing }
        guard let client else { return nil }
        let model: TeamModel
        if let team = teams.first(where: { $0.id == id }) {
            model = TeamModel(run: team, client: client, role: me["role"].string)
        } else {
            model = TeamModel(seed: teamSeed(for: id, fromMission: missionID), client: client, role: me["role"].string)
        }
        model.supportsOperationCorrelation = supportsOperationCorrelation
        model.isLiveTopicActive = { [weak self] in
            guard let self else { return false }
            return self.liveCoordinator.isLive(topic: "teams") || self.liveCoordinator.isLive(topic: "blackboard/\(id.lowercased())")
        }
        model.setDisplayVisible(displayVisible)
        teamModels[id] = model; return model
    }
    private func teamSeed(for id: String, fromMission missionID: String?) -> TeamSeed {
        if let missionID, let mission = missionModels[missionID]?.mission,
           let subtask = mission.subtasks.first(where: { $0.teamID == id }) {
            return TeamSeed(
                id: id,
                title: subtask.title,
                status: subtask.teamStatus,
                projectID: subtask.repoProjectID,
                missionID: mission.id
            )
        }
        for missionModel in missionModels.values {
            if let mission = missionModel.mission, let subtask = mission.subtasks.first(where: { $0.teamID == id }) {
                return TeamSeed(
                    id: id,
                    title: subtask.title,
                    status: subtask.teamStatus,
                    projectID: subtask.repoProjectID,
                    missionID: mission.id
                )
            }
        }
        if let row = board.items.first(where: { $0.kind == .team && $0.id == id }) {
            return TeamSeed(id: id, title: row.title, status: row.status, column: row.column.rawValue)
        }
        return TeamSeed(id: id, missionID: missionID ?? "")
    }
    private func pruneTeamModel(_ id: String) {
        guard id != selectedTeamID, let model = teamModels[id], !model.busy, model.pending == nil, model.direction.isEmpty else { return }
        model.stopPolling(); teamModels[id] = nil
    }
    private func pruneMissionModel(_ id: String) {
        guard id != selectedMissionID, let model = missionModels[id], !model.busy, model.pending == nil, model.direction.isEmpty else { return }
        model.stopPolling(); missionModels[id] = nil
    }
    private func pruneDetailModels() {
        for id in Array(teamModels.keys) { pruneTeamModel(id) }
        for id in Array(missionModels.keys) { pruneMissionModel(id) }
    }
    func openSession(_ id: String) { route = .sessions; selectedID = id }
    func createTeam(projectID: String, provider: String, useLineup: Bool, title: String, objective: String) async throws {
        let generation = connectionGeneration
        let result = try await submitPendingCreate(kind: "create-team", path: "/teams", current: pendingTeamCreation, currentID: { $0.pendingTeamCreation.pending?.id }, setPending: { pendingTeamCreation = $0 }) { requestID in
            let name = title.trimmingCharacters(in: .whitespacesAndNewlines), request = objective.trimmingCharacters(in: .whitespacesAndNewlines)
            let firstLine = request.split(whereSeparator: \.isNewline).first.map(String.init) ?? request
            var fields: [String: JSON] = ["requestId": .string(requestID), "projectId": .string(projectID), "provider": .string(provider),
                                          "title": .string(name.isEmpty ? String(firstLine.prefix(100)) : name), "objective": .string(request)]
            if useLineup { fields["useConfiguredLineup"] = .bool(true) }
            return .object(fields)
        }
        guard generation == connectionGeneration else { return }
        await refresh(); if generation == connectionGeneration {
            let id = result["id"].string
            if !id.isEmpty {
                if showingSwarm && teams.contains(where: { $0.id == id }) { showSwarm(team: id) }
                else { openTeam(id) }
            }
            showingCreateTeam = false
        }
    }
    func clearTeamCreation(expectedProfileID: String? = nil, expectedRequestID: String? = nil) { clearPendingDraft("create-team", expectedProfileID: expectedProfileID, expectedRequestID: expectedRequestID, expectedID: { $0.pendingTeamCreation.pending?.id }) { $0.pendingTeamCreation = DraftRecord() } }
    func model(for id: String) -> SessionModel? {
        if let existing = terminals[id] { return existing }
        guard let session = sessions.first(where: { $0.id == id }), let client else { return nil }
        let model = SessionModel(session: session, client: client, profileID: activeID, role: me["role"].string,
                                 supportsStream: me["capabilities"]["remoteTerminal"].int == 1, summaryModel: summaryModel, deps: sessionDependencies())
        model.supportsOperationCorrelation = supportsOperationCorrelation
        model.isLiveTopicActive = { [weak self] in
            self?.liveCoordinator.isLive(topic: "session/\(id.lowercased())") ?? false
        }
        model.setDisplayVisible(displayVisible); terminals[id] = model; return model
    }
    func create(provider: String, project: String, title: String) async throws {
        let generation = connectionGeneration
        let result = try await submitPendingCreate(kind: "create", path: "/sessions", current: pendingCreation, currentID: { $0.pendingCreation.pending?.id }, setPending: { pendingCreation = $0 }) { requestID in
            var fields: [String: JSON] = ["requestId": .string(requestID), "provider": .string(provider), "projectId": .string(project), "title": .string(title.isEmpty ? "\(provider.capitalized) session" : title), "prompt": .string("")]
            if title.isEmpty { fields["generatedTitle"] = .bool(true) }
            return .object(fields)
        }
        guard generation == connectionGeneration else { return }
        await refresh(); if generation == connectionGeneration {
            let id = result["id"].string.isEmpty ? result["session"]["id"].string : result["id"].string
            if !id.isEmpty { openSession(id) }
            showingCreate = false
        }
    }
    func clearCreation(expectedProfileID: String? = nil, expectedRequestID: String? = nil) { clearPendingDraft("create", expectedProfileID: expectedProfileID, expectedRequestID: expectedRequestID, expectedID: { $0.pendingCreation.pending?.id }) { $0.pendingCreation = DraftRecord() } }
    func end(_ id: String) async { guard let model = model(for: id) else { return }; await model.end(); await refresh() }
    func forget() async {
        guard let active else { return }
        liveCoordinator.stop()
        stopPolling(); for terminal in terminals.values { await terminal.detach() }; if let client { await client.close() }
        do {
            try deps.removeToken(active.id)
            try deps.removeAuthV2(active.id)
            try deps.removeAccess(active.id)
        } catch { message = error.localizedDescription; return }
        profiles.removeAll { $0.id == active.id }; activeID = profiles.first?.id ?? ""; persistProfiles(); await connect()
    }
}
