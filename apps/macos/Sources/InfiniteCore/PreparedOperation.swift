import Foundation
import CryptoKit

public struct OperationTarget: Equatable, Sendable {
    public let kind: String
    public let id: String
    public let subresourceID: String?

    public init(kind: String, id: String, subresourceID: String? = nil) {
        self.kind = kind
        self.id = UUID(uuidString: id) != nil ? id.lowercased() : id
        if let sub = subresourceID {
            self.subresourceID = UUID(uuidString: sub) != nil ? sub.lowercased() : sub
        } else {
            self.subresourceID = nil
        }
    }

    public var json: JSON {
        var fields: [String: JSON] = ["kind": .string(kind), "id": .string(id)]
        if let subresourceID { fields["subresourceId"] = .string(subresourceID) }
        return .object(fields)
    }
}

public struct OperationCorrelation: Equatable, Sendable {
    public let operationID: String
    public let action: String
    public let target: OperationTarget
    public let replayed: Bool
}

public enum OperationDisposition: Equatable, Sendable {
    case succeeded(JSON, OperationCorrelation)
    case failed(status: Int, code: String, message: String)
    case indeterminate(code: String, message: String)
}

public enum OperationReconciliationOutcome: Equatable, Sendable {
    case settled(JSON?)
    case replayable
    case superseded(String)
    case heldUncertain(String)
}

public struct PreparedOperation: Equatable, Sendable {
    public let operationID: String
    public let action: String
    public let method: String
    public let path: String
    public let target: OperationTarget
    public let requestDigest: String
    public let frozenBody: JSON
    public let frozenBodyData: Data
    public let expectedRevision: Int?

    private static let entityIDKinds: Set<String> = ["team", "goal", "mission", "session"]
    private static let sessionInputActions: Set<String> = ["input", "key", "raw", "stop", "answer"]
    private static let validLookupStates: Set<String> = ["applied", "intent-pending", "uncertain"]
    private static let definitiveConflictCodes: Set<String> = [
        "request-conflict",
        "request-id-conflict",
        "stale-team-revision",
        "stale-goal-revision",
        "stale-mission-revision",
        "stale-routine-revision",
        "stale-revision",
        "stale-decision",
        "stale-opportunity",
        "stale-target",
        "stale-space",
        "control-busy",
        "control-lost",
        "prompt-open",
        "prompt-changed",
        "invalid-option",
        "text-not-accepted",
        "draft-present",
        "agent-not-foreground",
        "unsupported",
        "team-cancelled",
        "team-paused",
        "team-not-running",
        "team-steering-limit",
        "team-workspace-removed",
        "team-operation-running",
        "team-reconciliation-required",
        "delivery-reconciliation-required",
        "team-session",
        "decision-answered",
        "goal-not-running",
        "goal-not-paused",
        "goal-deadline",
        "goal-control-pending",
        "goal-launch-pending",
        "goal-extension-pending",
        "goal-steering-limit",
        "goal-owned-team",
        "mission-not-running",
        "mission-not-paused",
        "mission-cancelled",
        "mission-deadline",
        "mission-halted",
        "mission-managed",
        "mission-steering-limit",
        "mission-owned-team",
        "project-busy",
        "handoff-in-progress",
        "already-resolved",
        "already-answered",
        "invalid-state",
        "space-unavailable",
        "space-questions-closed",
        "conflict",
        "duplicate",
        "closed",
        "rejected",
        "halted",
    ]

    private static func canonicalID(_ value: String) -> String {
        UUID(uuidString: value) != nil ? value.lowercased() : value
    }

    public init(
        operationID: String,
        action: String,
        method: String = "POST",
        path: String,
        target: OperationTarget,
        body: JSON,
        expectedRevision: Int? = nil
    ) throws {
        let canonicalID = operationID.lowercased()
        let normalizedPath = path.hasPrefix("/api/") ? String(path.dropFirst(4)) : path
        let frozenData = try body.data()
        let digestInput: JSON = .object([
            "action": .string(action),
            "method": .string(method),
            "path": .string(normalizedPath),
            "target": target.json,
            "body": body,
        ])
        let payloadData = Data("infinite:op:v1\0".utf8) + (try digestInput.data())
        let digest = Data(SHA256.hash(data: payloadData)).hex
        self.operationID = canonicalID
        self.action = action
        self.method = method
        self.path = path
        self.target = target
        self.requestDigest = digest
        self.frozenBody = body
        self.frozenBodyData = frozenData
        self.expectedRevision = expectedRevision
    }

    public func lookupPath() -> String {
        let encodedKind = target.kind.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? target.kind
        let encodedID = target.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? target.id
        let encodedOp = operationID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? operationID
        return "/operations/\(encodedKind)/\(encodedID)/\(encodedOp)?digest=\(requestDigest)"
    }

    private func isUncertainSessionInputBody(_ body: JSON) -> Bool {
        guard target.kind == "session", Self.sessionInputActions.contains(action) else { return false }
        if body["accepted"] == .bool(true) || body["state"].string == "uncertain" { return true }
        let receipt = body["receipt"]
        if receipt["accepted"] == .bool(true) || receipt["state"].string == "uncertain" { return true }
        return false
    }

    private func validateEchoedIdentities(_ body: JSON) -> String? {
        guard case .object(let dict) = body else {
            return "Host response body was not an object."
        }
        if Self.entityIDKinds.contains(target.kind) {
            let nestedKey = target.kind
            let entityObj: JSON
            if case .object = dict[nestedKey] ?? .null {
                entityObj = dict[nestedKey] ?? .null
            } else {
                entityObj = body
            }
            if case .object(let entityDict) = entityObj, let idVal = entityDict["id"], idVal != .null {
                guard case .string(let rawID) = idVal, !rawID.isEmpty, Self.canonicalID(rawID) == target.id else {
                    return "Host response entity ID does not match the prepared operation target."
                }
            }
        }
        if target.kind == "feed-post" && action != "create-post" {
            if case .object(let postDict) = dict["post"] ?? .null, let postID = postDict["id"], postID != .null {
                guard case .string(let rawID) = postID, !rawID.isEmpty, Self.canonicalID(rawID) == target.id else {
                    return "Host response post ID does not match the prepared operation target."
                }
            }
        }
        if let reqVal = dict["requestId"], reqVal != .null {
            guard case .string(let rawReq) = reqVal, rawReq.lowercased() == operationID else {
                return "Host response receipt requestId does not match the prepared operation."
            }
        }
        if case .object(let receiptDict) = dict["receipt"] ?? .null, let nestedReq = receiptDict["requestId"], nestedReq != .null {
            guard case .string(let rawReq) = nestedReq, rawReq.lowercased() == operationID else {
                return "Host response nested receipt requestId does not match the prepared operation."
            }
        }
        return nil
    }

    public func validateResponse(_ body: JSON, legacyHost: Bool = false) -> OperationDisposition {
        if let identityError = validateEchoedIdentities(body) {
            return .indeterminate(code: "malformed-correlation", message: identityError)
        }
        let correlation = body["correlation"]
        if correlation != .null {
            guard case .object(let corrDict) = correlation,
                  case .string(let rawOpID) = corrDict["operationId"],
                  case .string(let act) = corrDict["action"],
                  case .bool(let replayed) = corrDict["replayed"],
                  case .object(let targetDict) = corrDict["target"],
                  case .string(let tKind) = targetDict["kind"],
                  case .string(let rawTargetID) = targetDict["id"]
            else {
                return .indeterminate(
                    code: "malformed-correlation",
                    message: "Host returned malformed operation correlation metadata."
                )
            }
            let opID = rawOpID.lowercased()
            let canonicalTargetID = Self.canonicalID(rawTargetID)
            let parsedSub: String?
            if let rawSubVal = targetDict["subresourceId"], rawSubVal != .null {
                guard case .string(let rawSub) = rawSubVal, !rawSub.isEmpty else {
                    return .indeterminate(
                        code: "malformed-correlation",
                        message: "Host returned malformed operation target subresourceId."
                    )
                }
                parsedSub = Self.canonicalID(rawSub)
            } else {
                parsedSub = nil
            }
            let subMatches = parsedSub == target.subresourceID
            guard opID == operationID, act == action, tKind == target.kind, canonicalTargetID == target.id, subMatches else {
                return .indeterminate(
                    code: "malformed-correlation",
                    message: "Host response correlation does not match the prepared operation."
                )
            }
            if isUncertainSessionInputBody(body) {
                return .indeterminate(
                    code: "outcome-unknown",
                    message: "Host reported uncertain input delivery; inspect the session before retrying."
                )
            }
            let parsed = OperationCorrelation(
                operationID: opID,
                action: act,
                target: OperationTarget(kind: tKind, id: canonicalTargetID, subresourceID: parsedSub),
                replayed: replayed
            )
            return .succeeded(body, parsed)
        }
        if !legacyHost {
            return .indeterminate(
                code: "malformed-correlation",
                message: "Host response did not contain correlation metadata."
            )
        }
        if isUncertainSessionInputBody(body) {
            return .indeterminate(
                code: "outcome-unknown",
                message: "Host reported uncertain input delivery; inspect the session before retrying."
            )
        }
        return .succeeded(
            body,
            OperationCorrelation(operationID: operationID, action: action, target: target, replayed: false)
        )
    }

    public func evaluateLookup(_ lookup: JSON) -> OperationReconciliationOutcome {
        guard case .object(let obj) = lookup,
              case .bool(let found) = obj["found"],
              case .string(let rawOpID) = obj["operationId"],
              case .object(let targetDict) = obj["target"],
              case .string(let tKind) = targetDict["kind"],
              case .string(let rawTargetID) = targetDict["id"]
        else {
            return .heldUncertain("malformed-lookup")
        }
        guard rawOpID.lowercased() == operationID, tKind == target.kind, Self.canonicalID(rawTargetID) == target.id else {
            return .heldUncertain("mismatched-lookup-target")
        }
        if let rawSubVal = targetDict["subresourceId"], rawSubVal != .null {
            guard case .string(let rawSub) = rawSubVal, !rawSub.isEmpty else {
                return .heldUncertain("malformed-lookup")
            }
            if Self.canonicalID(rawSub) != target.subresourceID {
                return .heldUncertain("mismatched-lookup-target")
            }
        } else if found && target.subresourceID != nil {
            return .heldUncertain("mismatched-lookup-target")
        }
        if found {
            guard case .bool(let digestMatches) = obj["digestMatches"],
                  case .string(let state) = obj["state"],
                  Self.validLookupStates.contains(state),
                  case .string(let lookupAction) = obj["action"],
                  !lookupAction.isEmpty,
                  case .string(let recordedAt) = obj["recordedAt"],
                  !recordedAt.isEmpty
            else {
                return .heldUncertain("malformed-lookup")
            }
            if !digestMatches {
                return .superseded("Another payload used this operation ID.")
            }
            if lookupAction != action {
                return .superseded("Another action used this operation ID.")
            }
            if state == "applied" {
                return .settled(nil)
            }
            return .heldUncertain(state)
        }
        guard case .bool(let entityExists) = obj["entityExists"] else {
            return .heldUncertain("malformed-lookup")
        }
        if let deletedVal = obj["entityDeleted"], deletedVal != .null {
            guard case .bool = deletedVal else {
                return .heldUncertain("malformed-lookup")
            }
        }
        if !entityExists {
            if obj["entityDeleted"] == .bool(true) {
                return .superseded("The target was deleted.")
            }
            if action == "create" || action == "create-post" {
                return .replayable
            }
            return .superseded("The target no longer exists.")
        }
        if let expected = expectedRevision {
            guard case .number(let currentRevision) = obj["currentEntityRevision"],
                  currentRevision.isFinite,
                  currentRevision >= -9007199254740991,
                  currentRevision <= 9007199254740991,
                  let exactRevision = Int(exactly: currentRevision),
                  exactRevision >= 0
            else {
                return .heldUncertain("missing-revision-evidence")
            }
            if exactRevision != expected {
                return .superseded("The target advanced to revision \(exactRevision).")
            }
        }
        return .replayable
    }

    public static func classifyError(_ error: Error) -> OperationDisposition {
        guard let desktop = error as? DesktopError else {
            return .indeterminate(code: "delivery-unknown", message: error.localizedDescription)
        }
        if desktop.status == 413 && desktop.code == "request-too-large" {
            return .failed(status: 413, code: desktop.code, message: desktop.message)
        }
        if desktop.status == 413 {
            return .indeterminate(code: "outcome-unknown", message: desktop.message)
        }
        if desktop.status == 400 || desktop.status == 401 || desktop.status == 403 || desktop.status == 404 || desktop.status == 422 {
            return .failed(status: desktop.status, code: desktop.code, message: desktop.message)
        }
        if desktop.status == 429 && desktop.code == "busy" {
            return .failed(status: 429, code: desktop.code, message: desktop.message)
        }
        if desktop.status == 409 && !desktop.code.isEmpty && Self.definitiveConflictCodes.contains(desktop.code) {
            return .failed(status: 409, code: desktop.code, message: desktop.message)
        }
        if desktop.status == 0 || desktop.status == 502 || desktop.status == 504
            || desktop.code == "delivery-unknown" || desktop.code == "disconnected" || desktop.code == "timeout" {
            return .indeterminate(code: "delivery-unknown", message: desktop.message)
        }
        return .indeterminate(code: "outcome-unknown", message: desktop.message)
    }
}
