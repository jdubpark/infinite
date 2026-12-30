import Foundation
import InfiniteCore

@MainActor final class DesktopLiveCoordinator {
    var onEvent: (@MainActor (String, JSON, JSON?) -> Void)?
    var onResync: (@MainActor (String, String) -> Void)?
    var onLiveStateChange: (@MainActor () -> Void)?

    private static let watchdogTimeoutNs: UInt64 = 45_000_000_000

    private weak var client: RemoteClient?
    private var liveEventsVersion = 1
    private var displayVisible = false
    private var desiredTopics: [String] = []
    private var activeTopics: [String] = []
    private var liveTopics: Set<String> = []
    private var cursors: [String: JSON] = [:]
    private var streamID: String?
    private var generation = UUID()
    private var coalesceTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var watchdogTask: Task<Void, Never>?
    private var backoffNs: UInt64 = 500_000_000

    func isLive(topic: String) -> Bool {
        streamID != nil && liveTopics.contains(topic.lowercased())
    }

    static func isV1Topic(_ topic: String) -> Bool {
        let lower = topic.lowercased()
        if lower == "sessions" || lower == "teams" { return true }
        if lower.hasPrefix("session/") {
            let suffix = String(lower.dropFirst("session/".count))
            return UUID(uuidString: suffix) != nil
        }
        return false
    }

    func configure(client: RemoteClient?, liveEventsVersion: Int, displayVisible: Bool, topics: [String]) {
        let clientChanged = self.client !== client
        let version = liveEventsVersion >= 2 ? 2 : 1
        let normalized = Array(Set(topics.map { $0.lowercased() }.filter { version >= 2 || Self.isV1Topic($0) })).sorted()
        let bounded = Array(normalized.prefix(16))

        if clientChanged {
            stop()
            self.cursors.removeAll()
        }
        self.client = client
        self.liveEventsVersion = version
        self.displayVisible = displayVisible
        self.desiredTopics = bounded

        guard displayVisible, client != nil, !bounded.isEmpty else {
            stop()
            return
        }
        if !clientChanged && bounded == activeTopics && streamID != nil {
            return
        }
        scheduleReconcile()
    }

    func stop() {
        coalesceTask?.cancel()
        coalesceTask = nil
        retryTask?.cancel()
        retryTask = nil
        watchdogTask?.cancel()
        watchdogTask = nil
        generation = UUID()
        let closingID = streamID
        let closingClient = client
        streamID = nil
        activeTopics = []
        let hadLive = !liveTopics.isEmpty
        liveTopics.removeAll()
        backoffNs = 500_000_000
        if let closingID, let closingClient {
            Task { await closingClient.closeEvents(closingID) }
        }
        if hadLive { onLiveStateChange?() }
    }

    private func scheduleReconcile() {
        coalesceTask?.cancel()
        let targetGeneration = UUID()
        generation = targetGeneration
        coalesceTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 50_000_000)
            guard !Task.isCancelled, let self, self.generation == targetGeneration else { return }
            await self.openCurrent(generation: targetGeneration)
        }
    }

    private func openCurrent(generation targetGeneration: UUID) async {
        retryTask?.cancel()
        retryTask = nil
        watchdogTask?.cancel()
        watchdogTask = nil
        guard displayVisible, let client, !desiredTopics.isEmpty, generation == targetGeneration else { return }

        if let previousID = streamID {
            streamID = nil
            liveTopics.removeAll()
            onLiveStateChange?()
            await client.closeEvents(previousID)
            guard generation == targetGeneration, displayVisible, self.client === client else { return }
        }

        let topics = desiredTopics
        let version = liveEventsVersion
        var streamCursors: [String: JSON] = [:]
        if version >= 2 {
            for topic in topics {
                if let cursor = cursors[topic] { streamCursors[topic] = cursor }
            }
        }
        let afterValue: Int
        if version == 1 {
            let sessionValues = topics.filter { $0.hasPrefix("session/") }.compactMap { cursors[$0]?.int }
            afterValue = sessionValues.isEmpty ? 0 : (sessionValues.min() ?? 0)
        } else {
            afterValue = 0
        }

        do {
            let id = try await client.openEvents(
                version: version,
                topics: topics,
                after: afterValue,
                cursors: streamCursors
            ) { [weak self] frame in
                Task { @MainActor in
                    self?.handleFrame(frame, expectedGeneration: targetGeneration)
                }
            }
            guard generation == targetGeneration, displayVisible, self.client === client else {
                await client.closeEvents(id)
                return
            }
            streamID = id
            activeTopics = topics
            liveTopics = Set(topics)
            backoffNs = 500_000_000
            resetWatchdog(generation: targetGeneration)
            onLiveStateChange?()
        } catch {
            guard generation == targetGeneration, displayVisible else { return }
            watchdogTask?.cancel()
            watchdogTask = nil
            streamID = nil
            activeTopics = []
            liveTopics.removeAll()
            onLiveStateChange?()
            scheduleRetry(generation: targetGeneration)
        }
    }

    private func resetWatchdog(generation targetGeneration: UUID) {
        watchdogTask?.cancel()
        watchdogTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.watchdogTimeoutNs)
            guard !Task.isCancelled, let self, self.generation == targetGeneration, let staleID = self.streamID else { return }
            let staleClient = self.client
            let topicsToRefresh = self.activeTopics
            self.streamID = nil
            self.activeTopics = []
            self.liveTopics.removeAll()
            self.onLiveStateChange?()
            if let staleClient {
                Task { await staleClient.closeEvents(staleID) }
            }
            for topic in topicsToRefresh {
                self.cursors.removeValue(forKey: topic)
                self.onResync?(topic, "inactivity-timeout")
            }
            await self.openCurrent(generation: targetGeneration)
        }
    }

    private func handleFrame(_ frame: JSON, expectedGeneration: UUID) {
        guard generation == expectedGeneration else { return }
        switch frame["type"].string {
        case "events-event":
            resetWatchdog(generation: expectedGeneration)
            let topic = frame["topic"].string.lowercased()
            let cursor = frame["cursor"]
            if cursor != .null { cursors[topic] = cursor }
            onEvent?(topic, frame["data"], cursor == .null ? nil : cursor)
        case "events-resync":
            resetWatchdog(generation: expectedGeneration)
            let topic = frame["topic"].string.lowercased()
            let reason = frame["reason"].string
            cursors.removeValue(forKey: topic)
            onResync?(topic, reason)
        case "events-heartbeat":
            resetWatchdog(generation: expectedGeneration)
        case "events-closed":
            watchdogTask?.cancel()
            watchdogTask = nil
            streamID = nil
            activeTopics = []
            liveTopics.removeAll()
            onLiveStateChange?()
            scheduleRetry(generation: expectedGeneration)
        default:
            break
        }
    }

    private func scheduleRetry(generation targetGeneration: UUID) {
        guard displayVisible, client != nil, !desiredTopics.isEmpty else { return }
        retryTask?.cancel()
        let base = backoffNs
        backoffNs = min(backoffNs * 2, 10_000_000_000)
        let jitter = UInt64.random(in: 0...(base / 4))
        let delay = min(10_000_000_000, base + jitter)
        retryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay)
            guard !Task.isCancelled, let self, self.generation == targetGeneration else { return }
            await self.openCurrent(generation: targetGeneration)
        }
    }
}
