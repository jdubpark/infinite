import Foundation

public enum WaveP2Constants {
    public static let foldedPasteThresholdBytes = 32 * 1024
    public static let prWatchPollIntervalMs = 2 * 60_000
    public static let prWatchMaxCommentWakes = 10
}

public struct TurnCheckpointFileEntry: Codable, Equatable, Sendable {
    public var path: String
    public var previousPath: String?
    public var status: String

    public init(path: String, previousPath: String? = nil, status: String) {
        self.path = path
        self.previousPath = previousPath
        self.status = status
    }
}

public struct TurnCheckpointRecord: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var threadId: String
    public var sessionId: String
    public var projectId: String
    public var cwd: String
    public var turnIndex: Int
    public var baselineRef: String
    public var baselineCommit: String
    public var postTurnRef: String?
    public var postTurnCommit: String?
    public var headCommitBefore: String
    public var headCommitAfter: String?
    public var turnFiles: [TurnCheckpointFileEntry]
    public var excludedExternalPaths: [String]
    public var createdAt: String
    public var completedAt: String?
    public var stale: Bool?
    public var staleReason: String?
}

public struct TurnDiffFilePatch: Codable, Equatable, Sendable, Identifiable {
    public var path: String
    public var previousPath: String?
    public var status: String
    public var patch: String
    public var id: String { path }
}

public struct TurnDiffResult: Codable, Equatable, Sendable {
    public var threadId: String
    public var turnIndex: Int
    public var checkpointId: String
    public var baselineCommit: String
    public var postTurnCommit: String
    public var files: [TurnDiffFilePatch]
    public var excludedExternalPaths: [String]
    public var stale: Bool
}

public enum ThreadRewindMode: String, Codable, Equatable, Sendable, CaseIterable {
    case conversationOnly = "conversation-only"
    case conversationAndFiles = "conversation-and-files"

    public var label: String {
        switch self {
        case .conversationOnly: return "Revert conversation only"
        case .conversationAndFiles: return "Revert conversation and files"
        }
    }
}

public struct ThreadRewindReceipt: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var requestId: String
    public var threadId: String
    public var sessionId: String
    public var toTurnIndex: Int
    public var mode: ThreadRewindMode
    public var restoredCommit: String?
    public var invalidatedCheckpointIds: [String]
    public var invalidatedCheckReceiptIds: [String]
    public var rewoundAt: String
    public var summary: String
}

public struct ThreadCheckpointsResponse: Codable, Equatable, Sendable {
    public var checkpoints: [TurnCheckpointRecord]
    public var staleCheckReceiptIds: [String]
    public var rewindReceipts: [ThreadRewindReceipt]
}

public struct SideChatTurn: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var requestId: String?
    public var role: String
    public var text: String
    public var at: String
    public var promotedAt: String?
    public var promotedRequestId: String?
}

public struct SideChatRecord: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var threadId: String
    public var sessionId: String
    public var projectId: String
    public var cwd: String
    public var pinnedBaseCommit: String
    public var provider: String
    public var model: String?
    public var readOnlyVerified: Bool
    public var turns: [SideChatTurn]
    public var createdAt: String
    public var updatedAt: String
}

public struct SideChatGetResponse: Codable, Equatable, Sendable {
    public var sideChat: SideChatRecord?
}

public struct SideChatAskResponse: Codable, Equatable, Sendable {
    public var sideChat: SideChatRecord
    public var turn: SideChatTurn
}

public enum SideChatPromoteMode: String, Codable, Equatable, Sendable, CaseIterable {
    case queue
    case steer
    case input

    public var label: String {
        switch self {
        case .queue: return "Queue"
        case .steer: return "Steer"
        case .input: return "Send now"
        }
    }
}

public struct SideChatPromotedInfo: Codable, Equatable, Sendable {
    public var mode: String
    public var requestId: String
}

public struct SideChatPromoteResponse: Codable, Equatable, Sendable {
    public var sideChat: SideChatRecord
    public var promoted: SideChatPromotedInfo
}

public struct ThreadInputReceipt: Codable, Equatable, Sendable {
    public var requestId: String
    public var state: String
    public var summary: String?
}

public struct PrWatchRegistration: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var projectId: String
    public var threadId: String?
    public var repoSlug: String
    public var branch: String
    public var prNumber: Int
    public var prePushConfirmed: Bool
    public var pollIntervalMs: Int
    public var maxCommentWakes: Int
    public var commentWakesEmitted: Int
    public var lastSeenCommentId: String?
    public var lastCheckedAt: String?
    public var active: Bool
    public var exhaustedReason: String?
    public var createdAt: String
    public var updatedAt: String
}

public struct PrWatchListResponse: Codable, Equatable, Sendable {
    public var watches: [PrWatchRegistration]
}

public enum ComposerChipKind: String, Codable, Equatable, Sendable {
    case diffQuote = "diff-quote"
    case assistantCite = "assistant-cite"
    case foldedPaste = "folded-paste"

    public var shortLabel: String {
        switch self {
        case .diffQuote: return "Diff"
        case .assistantCite: return "Cite"
        case .foldedPaste: return "Paste"
        }
    }
}

public struct ComposerQuoteChip: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var kind: ComposerChipKind
    public var label: String
    public var filePath: String?
    public var startLine: Int?
    public var endLine: Int?
    public var turnIndex: Int?
    public var messageId: String?
    public var content: String
    public var byteLength: Int

    public init(
        id: String = UUID().uuidString.lowercased(),
        kind: ComposerChipKind,
        label: String,
        filePath: String? = nil,
        startLine: Int? = nil,
        endLine: Int? = nil,
        turnIndex: Int? = nil,
        messageId: String? = nil,
        content: String,
        byteLength: Int? = nil
    ) {
        self.id = id
        self.kind = kind
        self.label = label
        self.filePath = filePath
        self.startLine = startLine
        self.endLine = endLine
        self.turnIndex = turnIndex
        self.messageId = messageId
        self.content = content
        self.byteLength = byteLength ?? content.utf8.count
    }

    public var displayTitle: String {
        let range: String
        if let start = startLine {
            if let end = endLine, end != start { range = ":\(start)-\(end)" } else { range = ":\(start)" }
        } else {
            range = ""
        }
        return "\(kind.shortLabel) · \(label)\(range) (\(WaveP2Composer.formatBytes(byteLength)))"
    }
}

public struct ParsedDiffLine: Equatable, Sendable, Identifiable {
    public var id: Int
    public var raw: String
    public var lineNumber: Int
    public var selectable: Bool
}

public enum WaveP2Composer {
    public static func utf8ByteCount(_ text: String) -> Int {
        text.utf8.count
    }

    public static func shouldAutoFold(_ text: String) -> Bool {
        text.utf8.count >= WaveP2Constants.foldedPasteThresholdBytes
    }

    public static func formatBytes(_ bytes: Int) -> String {
        if bytes >= 1024 {
            return String(format: "%.1f KiB", Double(bytes) / 1024.0)
        }
        return "\(bytes) B"
    }

    public static func splitAutoFoldedChange(previous: String, next: String) -> (folded: String, remaining: String)? {
        guard shouldAutoFold(next) else { return nil }
        let prevChars = Array(previous)
        let nextChars = Array(next)
        var prefix = 0
        let maxPrefix = min(prevChars.count, nextChars.count)
        while prefix < maxPrefix && prevChars[prefix] == nextChars[prefix] {
            prefix += 1
        }
        var suffix = 0
        let maxSuffix = min(prevChars.count - prefix, nextChars.count - prefix)
        while suffix < maxSuffix && prevChars[prevChars.count - 1 - suffix] == nextChars[nextChars.count - 1 - suffix] {
            suffix += 1
        }
        let inserted = String(nextChars[prefix..<(nextChars.count - suffix)])
        let remaining = String(nextChars[0..<prefix]) + String(nextChars[(nextChars.count - suffix)..<nextChars.count])
        if shouldAutoFold(inserted) {
            return (inserted, remaining)
        }
        return (next, "")
    }

    public static func renderPrompt(_ prompt: String, chips: [ComposerQuoteChip]) -> String {
        guard !chips.isEmpty else { return prompt }
        let fence = "```"
        let blocks = chips.map { chip -> String in
            switch chip.kind {
            case .diffQuote:
                let range: String
                if let start = chip.startLine {
                    if let end = chip.endLine, end != start { range = ":\(start)-\(end)" } else { range = ":\(start)" }
                } else {
                    range = ""
                }
                return "[Quoted diff \(chip.filePath ?? chip.label)\(range)]\n\(fence)diff\n\(chip.content)\n\(fence)"
            case .assistantCite:
                let turnTag = chip.turnIndex.map { " (turn #\($0))" } ?? ""
                let quoted = chip.content
                    .replacingOccurrences(of: "\r\n", with: "\n")
                    .split(separator: "\n", omittingEmptySubsequences: false)
                    .map { "> \($0)" }
                    .joined(separator: "\n")
                return "[Cited assistant context: \(chip.label)\(turnTag)]\n\(quoted)"
            case .foldedPaste:
                return "[Folded paste attachment: \(chip.label) (\(chip.byteLength) bytes)]\n\(fence)text\n\(chip.content)\n\(fence)"
            }
        }
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return blocks.joined(separator: "\n\n") }
        return "\(blocks.joined(separator: "\n\n"))\n\n\(trimmed)"
    }

    public static func parseDiffLines(_ patch: String) -> [ParsedDiffLine] {
        let lines = patch
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map(String.init)
        var result: [ParsedDiffLine] = []
        var oldLine = 1
        var newLine = 1
        var sawHunk = false
        for (idx, raw) in lines.enumerated() {
            if let range = raw.range(of: #"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@"#, options: .regularExpression) {
                sawHunk = true
                let header = String(raw[range])
                let nums = header.split { !$0.isNumber }.compactMap { Int($0) }
                if nums.count >= 2 {
                    oldLine = max(1, nums[0])
                    newLine = max(1, nums[1])
                }
                result.append(ParsedDiffLine(id: idx, raw: raw, lineNumber: idx + 1, selectable: false))
                continue
            }
            if !sawHunk && (raw.hasPrefix("diff --git") || raw.hasPrefix("index ") || raw.hasPrefix("--- ") || raw.hasPrefix("+++ ")) {
                result.append(ParsedDiffLine(id: idx, raw: raw, lineNumber: idx + 1, selectable: false))
                continue
            }
            if raw.hasPrefix("-") {
                result.append(ParsedDiffLine(id: idx, raw: raw, lineNumber: max(1, sawHunk ? oldLine : idx + 1), selectable: true))
                if sawHunk { oldLine += 1 }
                continue
            }
            if raw.hasPrefix("+") {
                result.append(ParsedDiffLine(id: idx, raw: raw, lineNumber: max(1, sawHunk ? newLine : idx + 1), selectable: true))
                if sawHunk { newLine += 1 }
                continue
            }
            if raw.hasPrefix("\\") {
                result.append(ParsedDiffLine(id: idx, raw: raw, lineNumber: idx + 1, selectable: false))
                continue
            }
            result.append(ParsedDiffLine(id: idx, raw: raw, lineNumber: max(1, sawHunk ? newLine : idx + 1), selectable: !raw.isEmpty || sawHunk))
            if sawHunk {
                oldLine += 1
                newLine += 1
            }
        }
        return result
    }
}

public enum SwarmHabitatKind: String, Equatable, Sendable {
    case infiniteBox
    case sprite
    case laptop
}

public struct SwarmHabitatBadge: Equatable, Sendable, Identifiable {
    public var id: String
    public var kind: SwarmHabitatKind
    public var label: String
    public var sleeping: Bool
    public var dashed: Bool
    public var previewURL: URL?

    private static func formatSpriteLabel(_ spriteName: String, ordinal: Int) -> String {
        guard !spriteName.isEmpty else { return "Sprite \(ordinal)" }
        let suffix = spriteName.reversed().prefix(while: { $0.isNumber }).reversed()
        let digits = String(suffix)
        return digits.isEmpty ? spriteName : "Sprite \(digits)"
    }

    public static func validatedPreviewURL(_ raw: String) -> URL? {
        guard !raw.isEmpty, let url = URL(string: raw), let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https", url.user == nil, url.password == nil,
              let host = url.host?.lowercased(), !host.isEmpty else {
            return nil
        }
        let testHost = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]" || isDocumentationIPv4(host)
        let spriteHost = isDNSName(host) && [".sprites.app", ".sprites.dev", ".fly.dev"].contains { host.hasSuffix($0) && host.count > $0.count }
        return testHost || (scheme == "https" && spriteHost) ? url : nil
    }

    private static func isDocumentationIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 4, parts[0] == "192", parts[1] == "0", parts[2] == "2", let last = Int(parts[3]) else { return false }
        return (0...255).contains(last) && String(last) == parts[3]
    }

    private static func isDNSName(_ host: String) -> Bool {
        host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { label in
            !label.isEmpty && label.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
        }
    }

    public static func resolve(sessionValue: JSON?, me: JSON, connected: Bool, spriteOrdinal: Int = 2) -> SwarmHabitatBadge {
        let exec = sessionValue?["execution"] ?? .null
        let execLoc = exec["location"].string.isEmpty ? (sessionValue?["executionLocation"].string ?? "") : exec["location"].string
        let spriteName = exec["spriteName"].string.isEmpty ? (sessionValue?["spriteName"].string ?? "") : exec["spriteName"].string
        if execLoc == "sprite" || !spriteName.isEmpty {
            let state = exec["state"].string
            let sleeping = state == "warm" || state == "cold" || state == "paused"
            let rawURL = exec["previewUrl"].string.isEmpty ? (sessionValue?["spritePreviewUrl"].string ?? "") : exec["previewUrl"].string
            let label = formatSpriteLabel(spriteName, ordinal: spriteOrdinal)
            return SwarmHabitatBadge(
                id: "sprite:\(spriteName.isEmpty ? label : spriteName)",
                kind: .sprite,
                label: label,
                sleeping: sleeping,
                dashed: false,
                previewURL: validatedPreviewURL(rawURL)
            )
        }
        let localHost = me["machine"]["environment"].string == "local" || me["environment"].string == "local"
        if execLoc == "laptop" || (execLoc.isEmpty && localHost) {
            let intermittent = me["machine"]["alwaysOn"] == .bool(false) || exec["state"].string == "offline" || !connected
            return SwarmHabitatBadge(
                id: "laptop:\(intermittent ? "dashed" : "solid")",
                kind: .laptop,
                label: "Laptop",
                sleeping: false,
                dashed: intermittent,
                previewURL: nil
            )
        }
        return SwarmHabitatBadge(
            id: "infinitebox",
            kind: .infiniteBox,
            label: "InfiniteBox",
            sleeping: false,
            dashed: false,
            previewURL: nil
        )
    }

    public static func collect(sessionValues: [JSON?], me: JSON, connected: Bool) -> [SwarmHabitatBadge] {
        var result: [SwarmHabitatBadge] = []
        var seen = Set<String>()
        var spriteCount = 0
        for value in sessionValues {
            let exec = value?["execution"] ?? .null
            let isSprite = exec["location"].string == "sprite"
                || value?["executionLocation"].string == "sprite"
                || !(value?["spriteName"].string ?? "").isEmpty
            if isSprite { spriteCount += 1 }
            let badge = resolve(sessionValue: value, me: me, connected: connected, spriteOrdinal: spriteCount + 1)
            if seen.insert(badge.id).inserted {
                result.append(badge)
            }
        }
        if result.isEmpty {
            return [resolve(sessionValue: nil, me: me, connected: connected, spriteOrdinal: 2)]
        }
        return result
    }
}

public struct WaveP2RequestPins: Equatable, Sendable {
    private struct Pin: Equatable, Sendable {
        var payload: String
        var requestId: String
    }

    private var pins: [String: Pin] = [:]

    public init() {}

    public mutating func requestId(_ operation: String, payload: String) -> String {
        if let pin = pins[operation], pin.payload == payload { return pin.requestId }
        let requestId = UUID().uuidString.lowercased()
        pins[operation] = Pin(payload: payload, requestId: requestId)
        return requestId
    }

    public mutating func settle(_ operation: String, payload: String, error: Error? = nil) {
        guard pins[operation]?.payload == payload else { return }
        if let error, !Self.isTerminalRefusal(error) { return }
        pins[operation] = nil
    }

    public static func isTerminalRefusal(_ error: Error) -> Bool {
        guard let desktopError = error as? DesktopError, desktopError.code != "control-lost", desktopError.code != "control-busy" else { return false }
        return (400..<500).contains(desktopError.status) && desktopError.status != 408 && desktopError.status != 429
    }
}

public enum HonestyAuthority: String, Equatable, Sendable {
    case hostReceipt = "[host receipt]"
    case agentClaim = "[agent claim]"

    public static func isTeamHostVerified(_ team: TeamRun) -> Bool {
        guard team.review != .null,
              team.review["verdict"].string == "approved",
              team.review["revision"].int == team.revision else {
            return false
        }
        let currentChecks = team.checks.filter { $0["revision"].int == team.revision }
        let nonSetupPassed = currentChecks.contains {
            !$0["stale"].bool && $0["phase"].string != "setup" && $0["status"].string == "passed"
        }
        let unsettledOrFailing = currentChecks.contains {
            let status = $0["status"].string
            return $0["stale"].bool || status == "failed" || status == "running" || status == "interrupted"
        }
        return nonSetupPassed && !unsettledOrFailing
    }

    public static func memberAuthority(role: String, teamVerified: Bool) -> HonestyAuthority {
        if teamVerified && (role == "implementer" || role == "integrator") {
            return .hostReceipt
        }
        return .agentClaim
    }

    public static func checkRowAuthority(status: String) -> HonestyAuthority? {
        switch status {
        case "passed", "failed", "interrupted":
            return .hostReceipt
        default:
            return nil
        }
    }
}
