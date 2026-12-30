import SwiftUI
import InfiniteCore

struct MissionSeed: Equatable, Sendable {
    let id: String
    let title: String
    let status: String
    let groupID: String
    let groupName: String
    let column: BoardColumn
    let progressFraction: Double

    init(
        id: String,
        title: String = "",
        status: String = "",
        groupID: String = "",
        groupName: String = "",
        column: BoardColumn? = nil,
        progressFraction: Double = 0.25
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.groupID = groupID
        self.groupName = groupName
        self.column = column ?? Self.column(for: status)
        self.progressFraction = progressFraction
    }

    init(id: String, row: BoardItem?) {
        self.init(
            id: id,
            title: row?.title ?? "",
            status: row?.status ?? "",
            groupID: row?.groupID ?? "",
            groupName: row?.projectName ?? "",
            column: row?.column,
            progressFraction: row?.progressFraction ?? 0.25
        )
    }

    var typedStatus: Mission.Status { Mission.Status(status) }

    var statusLabel: String {
        guard !status.isEmpty else { return "" }
        return Mission.labels[status] ?? status.replacingOccurrences(of: "-", with: " ").capitalizedFirst
    }

    private static func column(for status: String) -> BoardColumn {
        switch Mission.Status(status) {
        case .needsInput, .blocked: return .needsInput
        case .readyForReview: return .review
        case .cancelled: return .ended
        case .planning, .working, .paused, .unknown: return .working
        }
    }
}

enum MissionLoadState: Equatable, Sendable {
    case loading(seed: MissionSeed, error: String?)
    case loaded(Mission)

    var id: String {
        switch self {
        case .loading(let seed, _): return seed.id
        case .loaded(let mission): return mission.id
        }
    }

    var mission: Mission? {
        if case .loaded(let mission) = self { return mission }
        return nil
    }

    var isLoaded: Bool { mission != nil }

    var loadError: String? {
        if case .loading(_, let error) = self { return error }
        return nil
    }

    var title: String {
        switch self {
        case .loading(let seed, _): return seed.title
        case .loaded(let mission): return mission.title
        }
    }

    var status: String {
        switch self {
        case .loading(let seed, _): return seed.status
        case .loaded(let mission): return mission.status
        }
    }

    var statusLabel: String {
        switch self {
        case .loading(let seed, _): return seed.statusLabel
        case .loaded(let mission): return mission.statusLabel
        }
    }

    var groupID: String {
        switch self {
        case .loading(let seed, _): return seed.groupID
        case .loaded(let mission): return mission.groupID
        }
    }

    var groupName: String {
        switch self {
        case .loading(let seed, _): return seed.groupName
        case .loaded(let mission): return mission.groupName
        }
    }
}

@MainActor final class MissionModel: ObservableObject {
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

    @Published private(set) var loadState: MissionLoadState
    @Published var direction = ""
    @Published private(set) var mutationState: MutationState = .idle
    @Published private(set) var notice = ""
    @Published private(set) var noticeIsError = false
    @Published private(set) var fresh = false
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
    private var pollGeneration = UUID()
    private var latestPollAttempt: UInt64 = 0
    private var inFlightPoll: (attempt: UInt64, manual: Bool, task: Task<PollOutcome, Never>)?

    init(
        seed: MissionSeed,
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
        mission: Mission,
        client: RemoteClient,
        role: String,
        sendRequest: @escaping @Sendable (RemoteClient, String, JSON?) async throws -> JSON = {
            let opID = $2?["requestId"].string
            return try await $0.request($1, body: $2, operationID: opID?.isEmpty == false ? opID : nil)
        }
    ) {
        self.loadState = .loaded(mission)
        self.client = client
        self.role = role
        self.sendRequest = sendRequest
    }

    var id: String { loadState.id }
    var mission: Mission? { loadState.mission }
    var isLoaded: Bool { loadState.isLoaded }
    var loadError: String? { loadState.loadError }
    var title: String { loadState.title }
    var status: String { loadState.status }
    var statusLabel: String { loadState.statusLabel }
    var groupID: String { loadState.groupID }
    var groupName: String { loadState.groupName }

    func observe(_ next: Mission) {
        guard next.id == id else { return }
        switch loadState {
        case .loading:
            loadState = .loaded(next)
        case .loaded(let current):
            guard next.revision > current.revision || (next.revision == current.revision && next.updatedAt >= current.updatedAt) else { return }
            if next != current { loadState = .loaded(next) }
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

    private func executePoll(generation: UUID, attempt: UInt64) async -> PollOutcome {
        guard displayVisible, generation == pollGeneration, attempt == latestPollAttempt else { return .skipped }
        do {
            let value = try await sendRequest(client, "/missions/\(id)", nil)
            guard displayVisible, generation == pollGeneration, attempt == latestPollAttempt else { return .skipped }
            let fetched = Mission(value)
            guard fetched.id == id else {
                let message = "The server returned a mismatched mission."
                if case .loading(let seed, _) = loadState { loadState = .loading(seed: seed, error: message) }
                if fresh { fresh = false }
                return .failed(message)
            }
            observe(fetched)
            if !fresh { fresh = true }
            return .updated
        } catch {
            guard displayVisible, generation == pollGeneration, attempt == latestPollAttempt else { return .skipped }
            if case .loading(let seed, _) = loadState {
                loadState = .loading(seed: seed, error: error.localizedDescription)
            }
            if fresh { fresh = false }
            return .failed(error.localizedDescription)
        }
    }

    var canAct: Bool { isLoaded && fresh && role == "owner" && mutationState == .idle }
    var canSteer: Bool {
        guard case .loaded(let mission) = loadState else { return false }
        return canAct && !mission.ended
    }

    func steer() async {
        guard case .loaded(let mission) = loadState else { return }
        let text = direction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        await mutate("Direction") { .action(missionID: mission.id, name: "steer", revision: mission.revision, text: text, requestID: $0) }
    }

    func answer(decisionID: String, revision: Int, text: String) async {
        guard case .loaded(let mission) = loadState else { return }
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !decisionID.isEmpty else { return }
        await mutate("Answer") { .answer(missionID: mission.id, decisionID: decisionID, revision: revision, text: text, requestID: $0) }
    }

    func perform(_ action: String) async {
        guard case .loaded(let mission) = loadState else { return }
        await mutate(action == "cancel" ? "Cancellation" : action.capitalizedFirst) { .action(missionID: mission.id, name: action, revision: mission.revision, requestID: $0) }
    }

    private func mutate(_ label: String, _ request: (String) -> MissionRequest) async {
        guard mutationState == .idle else { return }
        let requestID = UUID().uuidString.lowercased()
        let built = request(requestID)
        let action = Self.actionName(for: built.path)
        let expectedRevision = built.body["revision"].exactNonNegativeInt ?? mission?.revision
        let prepared = try? PreparedOperation(
            operationID: requestID,
            action: action,
            method: "POST",
            path: built.path,
            target: OperationTarget(kind: "mission", id: id, subresourceID: Self.subresourceID(for: built.path)),
            body: built.body,
            expectedRevision: expectedRevision
        )
        await send(TeamMutation(requestID: requestID, path: built.path, body: built.body, label: label, prepared: prepared), retrying: false)
    }

    private static func subresourceID(for path: String) -> String? {
        let parts = path.split(separator: "/").map(String.init)
        if parts.count == 4 && parts[0] == "missions" && parts[2] == "answer" && !parts[3].isEmpty {
            return parts[3]
        }
        return nil
    }

    private static func actionName(for path: String) -> String {
        if path.hasSuffix("/steer") { return "steer" }
        if path.contains("/answer/") { return "answer" }
        if path.hasSuffix("/pause") { return "pause" }
        if path.hasSuffix("/resume") { return "resume" }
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
                let next = Mission(latest["mission"] == .null ? latest : latest["mission"])
                if next.id == id { observe(next) }
            } else {
                await poll()
            }
            mutationState = .idle
            notice = "\(pending.label) was already recorded."
            noticeIsError = false
            if pending.path.hasSuffix("/steer") { direction = "" }
        case .superseded(let reason):
            await poll()
            mutationState = .idle
            notice = "\(reason) The mission was refreshed; review it before sending again."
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
            let value = try await sendRequest(client, "/missions/\(id)", nil)
            let payload = value["mission"] == .null ? value : value["mission"]
            guard let fetchedRevision = payload["revision"].exactNonNegativeInt else {
                return .heldUncertain("missing or invalid mission revision")
            }
            let fetched = Mission(payload)
            guard fetched.id == id else { return .heldUncertain("mismatched mission response") }
            observe(fetched)
            guard let expected = mutation.prepared?.expectedRevision ?? mutation.body["revision"].exactNonNegativeInt else {
                return .heldUncertain("missing expected mission revision")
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
            return .superseded("The mission advanced to revision \(fetchedRevision).")
        } catch {
            return .heldUncertain(error.localizedDescription)
        }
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
            let next = Mission(result["mission"] == .null ? result : result["mission"])
            if next.id == id { observe(next) } else { await poll() }
            mutationState = .idle
            let revision = next.id == id ? next.revision : (mission?.revision ?? next.revision)
            notice = "\(mutation.label) recorded · revision \(revision)."
            noticeIsError = false
            if mutation.path.hasSuffix("/steer") { direction = "" }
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
                    notice = message + " The mission was refreshed; review it before sending again."
                case .skipped:
                    notice = message
                case .failed(let refreshError):
                    notice = "\(message) Could not refresh the mission: \(refreshError)"
                }
                noticeIsError = true
            case .succeeded:
                mutationState = .idle
            }
        }
    }
}
