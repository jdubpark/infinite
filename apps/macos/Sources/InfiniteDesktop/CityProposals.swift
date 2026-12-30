import Foundation
import InfiniteCore

struct CityProposals {
    private let sessionID: String
    private var cursor: Int
    private var more = true
    private var partial: Bool
    private var proposals: [JSON] = []
    private var seen = Set<String>()

    init(sessionID: String, latestSeq: Int) throws {
        guard CityBrief.validID(sessionID), (0...9_007_199_254_740_991).contains(latestSeq) else {
            throw DesktopError("Choose a recorded session in this project.")
        }
        self.sessionID = sessionID
        cursor = max(0, latestSeq - 400)
        partial = cursor > 0
    }

    static func fetch(sessionID: String, latestSeq: Int, read: (String) async throws -> JSON) async throws -> JSON {
        var window = try CityProposals(sessionID: sessionID, latestSeq: latestSeq)
        for _ in 0..<3 {
            try Task.checkCancellation()
            let page: JSON
            do {
                page = try await read("/sessions/\(sessionID)/messages?limit=200&after=\(window.cursor)")
            } catch {
                try Task.checkCancellation()
                throw DesktopError("Could not read the session's recent messages.")
            }
            try window.receive(page)
            if !window.more { break }
        }
        return window.result
    }

    mutating func receive(_ page: JSON) throws {
        let source = page["source"].string
        guard more, source == "transcript" || source == "recording",
              case .array(let messages) = page["messages"], messages.count <= 201,
              case .bool(let hasMore) = page["more"], let next = Int(page["cursor"].string),
              String(next) == page["cursor"].string, next <= 9_007_199_254_740_991,
              next >= cursor, !hasMore || next > cursor else {
            throw DesktopError("The host returned an invalid message page.")
        }
        for message in messages where message["role"] == .string("assistant") && message["toolName"] == .null {
            let text = message["text"].string
            let id = message["id"].string
            guard text.utf16.count <= 16_384 else { partial = true; continue }
            let block = text.replacingOccurrences(of: "\r\n", with: "\n").trimmingCharacters(in: .newlines)
            guard block.hasPrefix("```city-brief\n") else { continue }
            guard let seq = CityBrief.integer(message["seq"]), seq > cursor, seq <= next,
                  Self.recordedID(id, source: source, seq: seq), seen.insert(id).inserted,
                  let brief = proposal(block) else { partial = true; continue }
            var fields = brief.json.object
            fields["messageId"] = .string(id)
            proposals.append(.object(fields))
            if proposals.count > 20 {
                proposals.removeFirst()
                partial = true
            }
        }
        cursor = next
        more = hasMore
    }

    private static func recordedID(_ id: String, source: String, seq: Int) -> Bool {
        if source == "recording", id == "reply:\(seq)" { return true }
        return id.hasPrefix("message:") && (9...256).contains(id.utf8.count) && id.allSatisfy {
            $0.isASCII && ($0.isLetter || $0.isNumber || ":-_.".contains($0))
        }
    }

    private func proposal(_ block: String) -> CityBrief? {
        guard block.hasSuffix("\n```") else { return nil }
        let payload = block.dropFirst("```city-brief\n".count).dropLast(4)
        guard let fields = try? JSON.parse(Data(payload.utf8)), fields.object.count == 5,
              let revision = CityBrief.integer(fields["revision"]) else { return nil }
        return try? CityBrief(fields, id: fields["id"].string, revision: revision, sessionID: sessionID)
    }

    var result: JSON {
        .object(["proposals": .array(Array(proposals.reversed())), "partial": .bool(partial || more)])
    }

    static func matches(_ candidate: JSON, messageID: JSON, command: JSON, library: JSON) -> Bool {
        guard command["operation"] == .string("save"), library["revision"] == command["revision"],
              let target = library["briefs"].array.first(where: { $0["id"] == command["id"] }) else { return false }
        return candidate["proposals"].array.contains { proposal in
            proposal["messageId"] == messageID && proposal["revision"] == target["revision"]
                && ["id", "title", "source", "body", "sessionId"].allSatisfy { key in
                    proposal[key].string.utf8.elementsEqual(command[key].string.utf8)
                }
        }
    }
}
