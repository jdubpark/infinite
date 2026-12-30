import SwiftUI
import InfiniteCore

struct TeamMutation: Equatable {
    let requestID: String
    let path: String
    let body: JSON
    let label: String
    let prepared: PreparedOperation?

    init(requestID: String, path: String, body: JSON, label: String, prepared: PreparedOperation? = nil) {
        self.requestID = requestID
        self.path = path
        self.body = body
        self.label = label
        self.prepared = prepared
    }
}

enum MutationState: Equatable {
    case idle
    case sending(pending: TeamMutation?)
    case unconfirmed(TeamMutation)

    var isSending: Bool {
        if case .sending = self { return true }
        return false
    }

    var pending: TeamMutation? {
        switch self {
        case .idle: return nil
        case .sending(let pending): return pending
        case .unconfirmed(let pending): return pending
        }
    }
}

struct TeamSeed: Equatable, Sendable {
    let id: String
    let title: String
    let status: String
    let projectID: String
    let missionID: String
    let column: String?

    init(
        id: String,
        title: String = "",
        status: String = "",
        projectID: String = "",
        missionID: String = "",
        column: String? = nil
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.projectID = projectID
        self.missionID = missionID
        self.column = column
    }

    var typedStatus: TeamRun.Status { TeamRun.Status(status) }

    var statusLabel: String {
        guard !status.isEmpty else { return "" }
        return TeamRun.labels[status] ?? status.replacingOccurrences(of: "-", with: " ").capitalizedFirst
    }

    var managedByMission: Bool { !missionID.isEmpty }

    var progressFraction: Double {
        switch typedStatus {
        case .readyForReview, .merged, .delivering: return 1.0
        case .verifying, .reviewing: return 0.75
        case .integrating: return 0.5
        case .planning, .discovering, .implementing, .needsInput, .paused, .blocked, .noChange, .cancelled, .unknown:
            return 0.25
        }
    }
}

enum TeamLoadState: Equatable, Sendable {
    case loading(seed: TeamSeed, error: String?)
    case listSeed(TeamRun, error: String?)
    case loaded(TeamRun, latestListRow: TeamRun?)

    var id: String {
        switch self {
        case .loading(let seed, _): return seed.id
        case .listSeed(let run, _), .loaded(let run, _): return run.id
        }
    }

    var run: TeamRun? {
        switch self {
        case .loading: return nil
        case .listSeed(let run, _), .loaded(let run, _): return run
        }
    }

    var isLoaded: Bool {
        if case .loaded = self { return true }
        return false
    }

    var loadError: String? {
        switch self {
        case .loading(_, let error), .listSeed(_, let error): return error
        case .loaded: return nil
        }
    }

    var title: String {
        switch self {
        case .loading(let seed, _): return seed.title
        case .listSeed(let run, _), .loaded(let run, _): return run.title
        }
    }

    var status: String {
        switch self {
        case .loading(let seed, _): return seed.status
        case .listSeed(let run, _), .loaded(let run, _): return run.status
        }
    }

    var statusLabel: String {
        switch self {
        case .loading(let seed, _): return seed.statusLabel
        case .listSeed(let run, _), .loaded(let run, _): return run.statusLabel
        }
    }

    var projectID: String {
        switch self {
        case .loading(let seed, _): return seed.projectID
        case .listSeed(let run, _), .loaded(let run, _): return run.projectID
        }
    }

    var missionID: String {
        switch self {
        case .loading(let seed, _): return seed.missionID
        case .listSeed(let run, _), .loaded(let run, _): return run.missionID
        }
    }

    var managedByMission: Bool {
        switch self {
        case .loading(let seed, _): return seed.managedByMission
        case .listSeed(let run, _), .loaded(let run, _): return run.managedByMission
        }
    }
}

@MainActor final class TeamModel: ObservableObject {
    private enum PollOutcome {
        case updated
        case skipped
        case failed(String)
    }

    private enum PollMode {
        case background
        case manual
        case forced
    }

    @Published private(set) var loadState: TeamLoadState
    @Published var direction = ""
    @Published private(set) var mutationState: MutationState = .idle
    @Published private(set) var notice = ""
    @Published private(set) var noticeIsError = false
    @Published private(set) var fresh = false
    @Published private(set) var displayStale = false
    @Published private(set) var isRetrying = false

    var busy: Bool { mutationState.isSending }
    var pending: TeamMutation? { mutationState.pending }

    let role: String
    var supportsOperationCorrelation = false
    var isLiveTopicActive: @MainActor () -> Bool = { false }
    private let client: RemoteClient
    private let sendRequest: @Sendable (RemoteClient, String, JSON?) async throws -> JSON
    private var pollTask: Task<Void, Never>?
    private var pageShown = false
    private var displayVisible = false
    private var refreshToken: UUID?

    var behind: Bool {
        guard case .loaded(let run, let listed?) = loadState, Self.later(listed, than: run) else { return false }
        return Self.controlState(listed) != Self.controlState(run)
    }

    private static func controlState(_ run: TeamRun) -> [JSON] {
        [.number(Double(run.revision)), .string(run.status), .string(run.missionID), .bool(run.value["continuable"].bool), .bool(run.value["resumable"].bool),
         .bool(run.value["goal"] != .null), .bool(run.value["deliveryReceipt"] != .null), .bool(run.value["pullRequest"] != .null)]
    }

    private static func later(_ next: TeamRun, than run: TeamRun) -> Bool {
        next.revision > run.revision || (next.revision == run.revision && next.updatedAt > run.updatedAt)
    }

    private static func supersedes(_ next: TeamRun, _ current: TeamRun) -> Bool {
        next.revision > current.revision || (next.revision == current.revision && next.updatedAt >= current.updatedAt)
    }

    private var pollGeneration = UUID()
    private var latestPollAttempt: UInt64 = 0
    private var inFlightPoll: (attempt: UInt64, manual: Bool, task: Task<PollOutcome, Never>)?
    private lazy var freshness = DisplayFreshness { [weak self] in self?.displayStale = $0 }

    init(
        seed: TeamSeed,
        client: RemoteClient,
        role: String,
        sendRequest: @escaping @Sendable (RemoteClient, String, JSON?) async throws -> JSON = {
            let opID = $2?["requestId"].string
            return try await $0.request($1, body: $2, operationID: opID?.isEmpty == false ? opID : nil)
        }
    ) {
        self.loadState = .loading(seed: seed, error: nil)
        self.client = client
        self.role = role
        self.sendRequest = sendRequest
    }

    init(
        run: TeamRun,
        client: RemoteClient,
        role: String,
        sendRequest: @escaping @Sendable (RemoteClient, String, JSON?) async throws -> JSON = {
            let opID = $2?["requestId"].string
            return try await $0.request($1, body: $2, operationID: opID?.isEmpty == false ? opID : nil)
        }
    ) {
        self.loadState = .listSeed(run, error: nil)
        self.client = client
        self.role = role
        self.sendRequest = sendRequest
    }

    var id: String { loadState.id }
    var run: TeamRun? { loadState.run }
    var isLoaded: Bool { loadState.isLoaded }
    var loadError: String? { loadState.loadError }
    var title: String { loadState.title }
    var status: String { loadState.status }
    var statusLabel: String { loadState.statusLabel }
    var projectID: String { loadState.projectID }
    var missionID: String { loadState.missionID }

    func observe(_ next: TeamRun) {
        guard next.id == id else { return }
        switch loadState {
        case .loading:
            loadState = .loaded(next, latestListRow: nil)
        case .listSeed(let current, _):
            let latestListRow = Self.later(current, than: next) ? current : nil
            loadState = .loaded(next, latestListRow: latestListRow)
        case .loaded(let current, let latestListRow):
            guard Self.supersedes(next, current) else { return }
            if next != current {
                loadState = .loaded(next, latestListRow: latestListRow)
            }
        }
    }

    func observeListRow(_ next: TeamRun) {
        guard next.id == id else { return }
        switch loadState {
        case .loading(_, let error):
            loadState = .listSeed(next, error: error)
        case .listSeed(let current, let error):
            guard Self.supersedes(next, current) else { return }
            if next != current { loadState = .listSeed(next, error: error) }
        case .loaded(let current, let listed):
            guard Self.supersedes(next, current) else { return }
            if listed != next, listed.map({ !Self.later($0, than: next) }) ?? true {
                loadState = .loaded(current, latestListRow: next)
            }
            let shown = pageShown && displayVisible
            if behind {
                if fresh { fresh = false }
                if shown { refreshSoon() }
            } else if !shown, Self.later(next, than: current), fresh {
                fresh = false
            }
        }
    }

    private func refreshSoon() {
        guard refreshToken == nil else { return }
        let token = UUID(), generation = pollGeneration
        refreshToken = token
        Task { [weak self] in
            _ = await self?.runPoll(generation, mode: .forced)
            if self?.refreshToken == token { self?.refreshToken = nil }
        }
    }

    func startPolling() {
        pageShown = true
        updatePolling()
    }

    func stopPolling() {
        pageShown = false
        updatePolling()
    }

    func liveStateChanged() {
        guard pageShown && displayVisible, !isLiveTopicActive() else { return }
        pollTask?.cancel()
        pollTask = nil
        updatePolling()
    }

    func setDisplayVisible(_ visible: Bool) {
        guard displayVisible != visible else { return }
        displayVisible = visible
        if !visible {
            fresh = false
            latestPollAttempt &+= 1
            inFlightPoll?.task.cancel()
            inFlightPoll = nil
            if isRetrying { isRetrying = false }
        }
        updatePolling()
    }

    private func updatePolling() {
        guard pageShown && displayVisible else {
            pollGeneration = UUID()
            latestPollAttempt &+= 1
            inFlightPoll?.task.cancel()
            inFlightPoll = nil
            if isRetrying { isRetrying = false }
            pollTask?.cancel()
            pollTask = nil
            return
        }
        guard pollTask == nil else { return }
        let generation = UUID()
        pollGeneration = generation
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.pollGeneration == generation, self.pageShown, self.displayVisible else { break }
                await self.poll(generation)
                let intervalNs: UInt64 = self.isLiveTopicActive() ? 15_000_000_000 : 2_000_000_000
                try? await Task.sleep(nanoseconds: intervalNs)
            }
            guard let self, self.pollGeneration == generation else { return }
            self.pollTask = nil
        }
    }

    func poll() async {
        _ = await runPoll(pollGeneration, mode: .forced)
    }

    func retryLoad() async {
        _ = await runPoll(pollGeneration, mode: .manual)
    }

    private func poll(_ generation: UUID) async {
        _ = await runPoll(generation, mode: .background)
    }

    private func runPoll(_ generation: UUID, mode: PollMode) async -> PollOutcome {
        guard displayVisible, generation == pollGeneration else { return .skipped }
        if let active = inFlightPoll {
            switch mode {
            case .background:
                return await active.task.value
            case .manual where active.manual:
                return await active.task.value
            case .manual, .forced:
                break
            }
        }
        latestPollAttempt &+= 1
        let attempt = latestPollAttempt
        let isManual = mode == .manual
        inFlightPoll?.task.cancel()
        if isRetrying != isManual { isRetrying = isManual }
        let task = Task<PollOutcome, Never> { [weak self] in
            guard let self else { return .skipped }
            return await self.executePoll(generation: generation, attempt: attempt)
        }
        inFlightPoll = (attempt, isManual, task)
        let outcome = await task.value
        if inFlightPoll?.attempt == attempt {
            inFlightPoll = nil
            if isRetrying { isRetrying = false }
        }
        return outcome
    }

    private func recordLoadError(_ message: String) {
        switch loadState {
        case .loading(let seed, _):
            loadState = .loading(seed: seed, error: message)
        case .listSeed(let run, _):
            loadState = .listSeed(run, error: message)
        case .loaded:
            break
        }
    }

    private func executePoll(generation: UUID, attempt: UInt64) async -> PollOutcome {
        guard displayVisible, generation == pollGeneration, attempt == latestPollAttempt else { return .skipped }
        do {
            let value = try await sendRequest(client, "/teams/\(id)", nil)
            guard displayVisible, generation == pollGeneration, attempt == latestPollAttempt else { return .skipped }
            let fetched = TeamRun(value)
            guard fetched.id == id else {
                let message = "The server returned a mismatched team."
                recordLoadError(message)
                if fresh { fresh = false }
                freshness.failed()
                return .failed(message)
            }
            observe(fetched)
            let current = isLoaded && !behind
            if fresh != current { fresh = current }
            freshness.recovered()
            return .updated
        } catch {
            guard displayVisible, generation == pollGeneration, attempt == latestPollAttempt else { return .skipped }
            recordLoadError(error.localizedDescription)
            if fresh { fresh = false }
            freshness.failed()
            return .failed(error.localizedDescription)
        }
    }

    var managed: Bool { loadState.managedByMission }
    var goalManaged: Bool { (run?.value["goal"] ?? .null) != .null }
    var canAnswer: Bool {
        guard case .loaded(let run, _) = loadState else { return false }
        return !managed && fresh && role != "viewer" && run.typedStatus != .cancelled && !(run.typedStatus == .blocked && run.value["continuable"].bool) && mutationState == .idle
    }
    var canSteer: Bool { canAnswer && !goalManaged }
    var canOwn: Bool {
        guard isLoaded else { return false }
        return !managed && fresh && role == "owner" && mutationState == .idle
    }
    var offersContinue: Bool {
        guard case .loaded(let run, _) = loadState else { return false }
        return role == "owner" && run.typedStatus == .blocked && run.value["continuable"].bool && !managed
            && run.value["goal"] == .null && run.value["deliveryReceipt"] == .null && run.value["pullRequest"] == .null
    }
    var canContinue: Bool { offersContinue && fresh && mutationState == .idle }

    func steer() async {
        let text = direction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSteer, !text.isEmpty else { return }
        await mutate(path: "/teams/\(id)/steer", label: "Direction", text: text)
    }

    func answer(_ decision: JSON, text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        await mutate(path: "/teams/\(id)/decisions/\(decision["id"].string)/answer", label: "Answer", text: text)
    }

    func perform(_ action: String) async {
        await mutate(path: "/teams/\(id)/\(action)", label: action == "cancel" ? "Cancellation" : action.capitalizedFirst)
    }

    func continueRun() async {
        let text = direction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canContinue, text.utf16.count <= 8000 else { return }
        await mutate(path: "/teams/\(id)/continue", label: "Continue development", text: text.isEmpty ? nil : text)
    }

    private func mutate(path: String, label: String, text: String? = nil) async {
        guard let run, !managed, mutationState == .idle else { return }
        let requestID = UUID().uuidString.lowercased()
        var fields: [String: JSON] = ["requestId": .string(requestID), "revision": .number(Double(run.revision))]
        if let text { fields["text"] = .string(text) }
        let body: JSON = .object(fields)
        let action = Self.actionName(for: path)
        let prepared = try? PreparedOperation(
            operationID: requestID,
            action: action,
            method: "POST",
            path: path,
            target: OperationTarget(kind: "team", id: id, subresourceID: Self.subresourceID(for: path)),
            body: body,
            expectedRevision: run.revision
        )
        await send(TeamMutation(requestID: requestID, path: path, body: body, label: label, prepared: prepared), retrying: false)
    }

    private static func subresourceID(for path: String) -> String? {
        let parts = path.split(separator: "/").map(String.init)
        if parts.count == 5 && parts[0] == "teams" && parts[2] == "decisions" && parts[4] == "answer" && !parts[3].isEmpty {
            return parts[3]
        }
        if parts.count == 5 && parts[0] == "teams" && parts[2] == "tasks" && parts[4] == "rating" && !parts[3].isEmpty {
            return parts[3]
        }
        if parts.count == 5 && parts[0] == "teams" && parts[2] == "entries" && parts[4] == "withdraw" && !parts[3].isEmpty {
            return parts[3]
        }
        return nil
    }

    private static func actionName(for path: String) -> String {
        if path.hasSuffix("/steer") { return "steer" }
        if path.hasSuffix("/answer") { return "answer" }
        if path.hasSuffix("/pause") { return "pause" }
        if path.hasSuffix("/resume") { return "resume" }
        if path.hasSuffix("/continue") { return "continue" }
        if path.hasSuffix("/cancel") { return "cancel" }
        return "mutate"
    }

    func retry() async {
        guard case .unconfirmed(let pending) = mutationState else { return }
        mutationState = .sending(pending: pending)
        let reconciliation = await reconcile(pending)
        switch reconciliation {
        case .settled(let latest):
            if let latest {
                let next = TeamRun(latest)
                if next.id == id { observe(next) }
            } else {
                await poll()
            }
            mutationState = .idle
            notice = "\(pending.label) was already recorded."
            noticeIsError = false
            clearDraftIfMatched(pending)
        case .superseded(let reason):
            await poll()
            mutationState = .idle
            notice = "\(reason) The team was refreshed; review it before sending again."
            noticeIsError = true
        case .heldUncertain(let reason):
            mutationState = .unconfirmed(pending)
            notice = "Delivery is still unconfirmed (\(reason)). Reconcile again when connected."
            noticeIsError = true
        case .replayable:
            await send(pending, retrying: true)
        }
    }

    private func reconcile(_ mutation: TeamMutation) async -> OperationReconciliationOutcome {
        if supportsOperationCorrelation, let prepared = mutation.prepared {
            do {
                let lookup = try await sendRequest(client, prepared.lookupPath(), nil)
                return prepared.evaluateLookup(lookup)
            } catch let error as DesktopError where error.status != 404 {
                return .heldUncertain(error.message)
            } catch {
            }
        }
        do {
            let value = try await sendRequest(client, "/teams/\(id)", nil)
            guard let fetchedRevision = value["revision"].exactNonNegativeInt else {
                return .heldUncertain("missing or invalid team revision")
            }
            let fetched = TeamRun(value)
            guard fetched.id == id else { return .heldUncertain("mismatched team response") }
            observe(fetched)
            guard let expected = mutation.prepared?.expectedRevision ?? mutation.body["revision"].exactNonNegativeInt else {
                return .heldUncertain("missing expected team revision")
            }
            if fetchedRevision == expected {
                return .replayable
            }
            if mutation.path.hasSuffix("/steer") {
                let text = mutation.body["text"].string
                if fetched.steering.contains(where: { $0["text"].string == text && ($0["revision"].exactNonNegativeInt ?? -1) > expected }) {
                    return .settled(value)
                }
            }
            return .superseded("The team advanced to revision \(fetchedRevision).")
        } catch {
            return .heldUncertain(error.localizedDescription)
        }
    }

    private func clearDraftIfMatched(_ mutation: TeamMutation) {
        if mutation.path.hasSuffix("/steer") { direction = "" }
        if mutation.path.hasSuffix("/continue") && direction.trimmingCharacters(in: .whitespacesAndNewlines) == mutation.body["text"].string {
            direction = ""
        }
    }

    func rate(task: String, score: Int) async {
        guard canOwn, (1...5).contains(score) else { return }
        mutationState = .sending(pending: nil)
        defer { mutationState = .idle }
        do {
            _ = try await client.rateTask(team: id, task: task, score: score, requestID: UUID().uuidString.lowercased())
            notice = "Rating recorded."
            noticeIsError = false
        } catch {
            notice = error.localizedDescription
            noticeIsError = true
        }
        await poll()
    }

    func discardPending() {
        guard case .unconfirmed = mutationState else { return }
        mutationState = .idle
        notice = "Unconfirmed request cleared after your review."
        noticeIsError = false
    }

    private func send(_ mutation: TeamMutation, retrying: Bool) async {
        mutationState = .sending(pending: retrying ? mutation : nil)
        do {
            let result = try await sendRequest(client, mutation.path, mutation.body)
            if let prepared = mutation.prepared {
                let disposition = prepared.validateResponse(result, legacyHost: !supportsOperationCorrelation)
                if case .indeterminate(_, let reason) = disposition {
                    mutationState = .unconfirmed(mutation)
                    notice = "\(reason) Tap retry to reconcile before resending."
                    noticeIsError = true
                    return
                }
            }
            let next = TeamRun(result)
            if next.id == id { observe(next) } else { await poll() }
            mutationState = .idle
            let revision = next.id == id ? next.revision : (run?.revision ?? next.revision)
            notice = "\(mutation.label) recorded · revision \(revision)."
            noticeIsError = false
            clearDraftIfMatched(mutation)
        } catch {
            switch PreparedOperation.classifyError(error) {
            case .indeterminate:
                mutationState = .unconfirmed(mutation)
                notice = "Delivery unconfirmed. Retry reconciles with the host before sending."
                noticeIsError = true
            case .failed(_, _, let message):
                let outcome = await runPoll(pollGeneration, mode: .forced)
                mutationState = .idle
                switch outcome {
                case .updated:
                    notice = message + " The team was refreshed; review it before sending again."
                case .skipped:
                    notice = message
                case .failed(let refreshError):
                    notice = "\(message) Could not refresh the team: \(refreshError)"
                }
                noticeIsError = true
            case .succeeded:
                mutationState = .idle
            }
        }
    }
}
