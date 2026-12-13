import Foundation

public enum WaveP0Date {
    private static let isoFractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    public static func parse(_ iso: String?) -> Date? {
        guard let iso, !iso.isEmpty else { return nil }
        return isoFractional.date(from: iso) ?? isoPlain.date(from: iso)
    }
}

extension DesktopError {
    public var isEndpointUnsupported: Bool {
        if status == 404 { return true }
        guard status == 403 else { return false }
        let lowerCode = code.lowercased()
        let lowerMessage = message.lowercased()
        return lowerCode == "remote-endpoint-denied"
            || lowerMessage.contains("remote-endpoint-denied")
            || lowerMessage.contains("not available remotely")
            || lowerMessage.contains("unavailable through remote")
    }
}

public struct ChatMessage: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var role: String
    public var text: String
    public var toolName: String?
    public var ts: String?
    public var seq: Int?

    public init(
        id: String,
        role: String,
        text: String,
        toolName: String? = nil,
        ts: String? = nil,
        seq: Int? = nil
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.toolName = toolName
        self.ts = ts
        self.seq = seq
    }

    public init(_ value: JSON) {
        id = value["id"].string
        role = value["role"].string
        text = value["text"].string
        toolName = value["toolName"].string.isEmpty ? nil : value["toolName"].string
        ts = value["ts"].string.isEmpty ? nil : value["ts"].string
        seq = value["seq"].number.flatMap { $0.isFinite && abs($0) < Double(Int.max) ? Int($0) : nil }
    }

    public var tsDate: Date? {
        WaveP0Date.parse(ts)
    }
}

public struct PromptOption: Codable, Equatable, Sendable {
    public var index: Int
    public var label: String
    public var role: String

    public init(index: Int, label: String, role: String) {
        self.index = index
        self.label = label
        self.role = role
    }
}

public struct ActiveTurnTool: Codable, Equatable, Sendable {
    public var tool: String
    public var summary: String
    public var at: String

    public init(tool: String, summary: String, at: String) {
        self.tool = tool
        self.summary = summary
        self.at = at
    }
}

public struct ActiveConversationTurn: Codable, Equatable, Sendable {
    public var working: Bool
    public var state: String
    public var since: String
    public var now: String
    public var lastActivityAt: String
    public var lastTool: ActiveTurnTool?

    public init(
        working: Bool,
        state: String,
        since: String,
        now: String,
        lastActivityAt: String,
        lastTool: ActiveTurnTool? = nil
    ) {
        self.working = working
        self.state = state
        self.since = since
        self.now = now
        self.lastActivityAt = lastActivityAt
        self.lastTool = lastTool
    }
}

public struct PendingConversationRequest: Codable, Equatable, Sendable, Identifiable {
    public var promptId: Int
    public var kind: String
    public var title: String
    public var detail: String?
    public var options: [PromptOption]
    public var acceptsText: Bool
    public var destructive: Bool?
    public var tool: String?
    public var since: String

    public var id: Int { promptId }

    public init(
        promptId: Int,
        kind: String,
        title: String,
        detail: String? = nil,
        options: [PromptOption] = [],
        acceptsText: Bool = false,
        destructive: Bool? = nil,
        tool: String? = nil,
        since: String
    ) {
        self.promptId = promptId
        self.kind = kind
        self.title = title
        self.detail = detail
        self.options = options
        self.acceptsText = acceptsText
        self.destructive = destructive
        self.tool = tool
        self.since = since
    }
}

public struct CommandOutputSummary: Codable, Equatable, Sendable {
    public var latestFrameSeq: Int
    public var bufferedBytes: Int
    public var frameCount: Int
    public var truncated: Bool
    public var updatedAt: String?

    public init(
        latestFrameSeq: Int,
        bufferedBytes: Int,
        frameCount: Int,
        truncated: Bool,
        updatedAt: String? = nil
    ) {
        self.latestFrameSeq = latestFrameSeq
        self.bufferedBytes = bufferedBytes
        self.frameCount = frameCount
        self.truncated = truncated
        self.updatedAt = updatedAt
    }
}

public struct CommandOutputFrame: Codable, Equatable, Sendable, Identifiable {
    public var frameSeq: Int
    public var at: String
    public var data: String
    public var byteLength: Int
    public var truncated: Bool?

    public var id: Int { frameSeq }

    public init(
        frameSeq: Int,
        at: String,
        data: String,
        byteLength: Int,
        truncated: Bool? = nil
    ) {
        self.frameSeq = frameSeq
        self.at = at
        self.data = data
        self.byteLength = byteLength
        self.truncated = truncated
    }
}

public struct CommandOutputPage: Codable, Equatable, Sendable {
    public var sessionId: String
    public var frames: [CommandOutputFrame]
    public var latestFrameSeq: Int
    public var bufferedBytes: Int
    public var truncated: Bool
    public var more: Bool

    public init(
        sessionId: String,
        frames: [CommandOutputFrame],
        latestFrameSeq: Int,
        bufferedBytes: Int,
        truncated: Bool,
        more: Bool
    ) {
        self.sessionId = sessionId
        self.frames = frames
        self.latestFrameSeq = latestFrameSeq
        self.bufferedBytes = bufferedBytes
        self.truncated = truncated
        self.more = more
    }
}

public struct ConversationSnapshot: Codable, Equatable, Sendable {
    public var sessionId: String
    public var runtimeId: String?
    public var snapshotSequence: Int
    public var mode: String
    public var synchronized: Bool
    public var messages: [ChatMessage]
    public var activeTurn: ActiveConversationTurn?
    public var pendingRequests: [PendingConversationRequest]
    public var historyCursor: String?
    public var source: String
    public var available: Bool
    public var commandOutput: CommandOutputSummary?

    public init(
        sessionId: String,
        runtimeId: String? = nil,
        snapshotSequence: Int,
        mode: String,
        synchronized: Bool,
        messages: [ChatMessage],
        activeTurn: ActiveConversationTurn? = nil,
        pendingRequests: [PendingConversationRequest] = [],
        historyCursor: String? = nil,
        source: String,
        available: Bool,
        commandOutput: CommandOutputSummary? = nil
    ) {
        self.sessionId = sessionId
        self.runtimeId = runtimeId
        self.snapshotSequence = snapshotSequence
        self.mode = mode
        self.synchronized = synchronized
        self.messages = messages
        self.activeTurn = activeTurn
        self.pendingRequests = pendingRequests
        self.historyCursor = historyCursor
        self.source = source
        self.available = available
        self.commandOutput = commandOutput
    }
}

public struct QuotaWindow: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var kind: String
    public var label: String
    public var usedPercent: Double
    public var remainingPercent: Double
    public var resetsAt: String?
    public var unit: String?
    public var used: Double?
    public var limit: Double?

    public init(
        id: String,
        kind: String,
        label: String,
        usedPercent: Double,
        remainingPercent: Double,
        resetsAt: String? = nil,
        unit: String? = nil,
        used: Double? = nil,
        limit: Double? = nil
    ) {
        self.id = id
        self.kind = kind
        self.label = label
        self.usedPercent = usedPercent
        self.remainingPercent = remainingPercent
        self.resetsAt = resetsAt
        self.unit = unit
        self.used = used
        self.limit = limit
    }
}

public struct QuotaSnapshot: Codable, Equatable, Sendable, Identifiable {
    public var quotaPoolId: String
    public var provider: String
    public var label: String
    public var accountIds: [String]
    public var status: String
    public var source: String
    public var windows: [QuotaWindow]
    public var fetchedAt: String?
    public var staleAfterMs: Int
    public var bindingVersion: Int?
    public var lastError: String?

    public var id: String { quotaPoolId }

    public init(
        quotaPoolId: String,
        provider: String,
        label: String,
        accountIds: [String] = [],
        status: String,
        source: String,
        windows: [QuotaWindow] = [],
        fetchedAt: String? = nil,
        staleAfterMs: Int,
        bindingVersion: Int? = nil,
        lastError: String? = nil
    ) {
        self.quotaPoolId = quotaPoolId
        self.provider = provider
        self.label = label
        self.accountIds = accountIds
        self.status = status
        self.source = source
        self.windows = windows
        self.fetchedAt = fetchedAt
        self.staleAfterMs = staleAfterMs
        self.bindingVersion = bindingVersion
        self.lastError = lastError
    }
}

public struct PublicContinuationDomain: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var provider: String
    public var label: String
    public var codexHomeMode: String?
    public var sharedInstanceIds: [String]

    public init(
        id: String,
        provider: String,
        label: String,
        codexHomeMode: String? = nil,
        sharedInstanceIds: [String] = []
    ) {
        self.id = id
        self.provider = provider
        self.label = label
        self.codexHomeMode = codexHomeMode
        self.sharedInstanceIds = sharedInstanceIds
    }
}

public struct PublicSubscriptionAccount: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var provider: String
    public var label: String
    public var kind: String
    public var quotaPoolId: String
    public var continuationId: String
    public var bindingVersion: Int
    public var enabled: Bool
    public var codexHomeMode: String?
    public var planUsd: Double?

    public init(
        id: String,
        provider: String,
        label: String,
        kind: String = "subscription",
        quotaPoolId: String,
        continuationId: String,
        bindingVersion: Int,
        enabled: Bool,
        codexHomeMode: String? = nil,
        planUsd: Double? = nil
    ) {
        self.id = id
        self.provider = provider
        self.label = label
        self.kind = kind
        self.quotaPoolId = quotaPoolId
        self.continuationId = continuationId
        self.bindingVersion = bindingVersion
        self.enabled = enabled
        self.codexHomeMode = codexHomeMode
        self.planUsd = planUsd
    }
}

public struct PublicProviderInstance: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var provider: String
    public var label: String
    public var accountId: String
    public var continuationId: String
    public var quotaPoolId: String
    public var enabled: Bool
    public var isDefault: Bool
    public var models: [String]?

    private enum CodingKeys: String, CodingKey {
        case id, provider, label, accountId, continuationId, quotaPoolId, enabled
        case isDefault = "default"
        case models
    }

    public init(
        id: String,
        provider: String,
        label: String,
        accountId: String,
        continuationId: String,
        quotaPoolId: String,
        enabled: Bool,
        isDefault: Bool,
        models: [String]? = nil
    ) {
        self.id = id
        self.provider = provider
        self.label = label
        self.accountId = accountId
        self.continuationId = continuationId
        self.quotaPoolId = quotaPoolId
        self.enabled = enabled
        self.isDefault = isDefault
        self.models = models
    }
}

public struct ProviderAccountsResponse: Codable, Equatable, Sendable {
    public var accounts: [PublicSubscriptionAccount]
    public var instances: [PublicProviderInstance]
    public var continuations: [PublicContinuationDomain]
    public var quotaPools: [QuotaSnapshot]

    public init(
        accounts: [PublicSubscriptionAccount] = [],
        instances: [PublicProviderInstance] = [],
        continuations: [PublicContinuationDomain] = [],
        quotaPools: [QuotaSnapshot] = []
    ) {
        self.accounts = accounts
        self.instances = instances
        self.continuations = continuations
        self.quotaPools = quotaPools
    }

    public func selectableAccounts(provider: String, authorizedAccounts: [String]?) -> [PublicSubscriptionAccount] {
        let allowed = authorizedAccounts.map(Set.init)
        return accounts.filter { account in
            account.enabled
                && account.provider == provider
                && (allowed == nil || allowed!.contains(account.id))
        }
    }

    public func selectableInstances(
        provider: String,
        authorizedAccounts: [String]?,
        accountId: String? = nil
    ) -> [PublicProviderInstance] {
        let allowedAccountIds = Set(selectableAccounts(provider: provider, authorizedAccounts: authorizedAccounts).map(\.id))
        let trimmedAccount = accountId?.isEmpty == true ? nil : accountId
        return instances.filter { instance in
            instance.enabled
                && instance.provider == provider
                && allowedAccountIds.contains(instance.accountId)
                && (trimmedAccount == nil || instance.accountId == trimmedAccount)
        }
    }
}

public struct ProjectSummary: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var path: String?
    public var authorizedAccounts: [String]?

    public init(
        id: String,
        name: String,
        path: String? = nil,
        authorizedAccounts: [String]? = nil
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.authorizedAccounts = authorizedAccounts
    }
}

public struct SessionSummary: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var provider: String
    public var projectId: String
    public var status: String
    public var accountId: String?
    public var providerInstanceId: String?
    public var quotaPoolId: String?
    public var executionLocation: String?
    public var threadId: String?
    public var spritePreviewUrl: String?

    public init(
        id: String,
        title: String,
        provider: String,
        projectId: String,
        status: String,
        accountId: String? = nil,
        providerInstanceId: String? = nil,
        quotaPoolId: String? = nil,
        executionLocation: String? = nil,
        threadId: String? = nil,
        spritePreviewUrl: String? = nil
    ) {
        self.id = id
        self.title = title
        self.provider = provider
        self.projectId = projectId
        self.status = status
        self.accountId = accountId
        self.providerInstanceId = providerInstanceId
        self.quotaPoolId = quotaPoolId
        self.executionLocation = executionLocation
        self.threadId = threadId
        self.spritePreviewUrl = spritePreviewUrl
    }
}
