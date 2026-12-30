import Foundation
import InfiniteCore

struct CityOrder: Equatable {
    let projectID: String
    let title: String
    let objective: String
    let proposal: Bool
    let source: JSON

    static func validateReceipt(_ response: JSON, requestID: String, team: Bool) throws {
        let id = response["id"] == .null && !team ? response["session"]["id"] : response["id"]
        guard CityBrief.validID(requestID), id == .string(requestID) else {
            throw DesktopError("The host didn’t confirm this request. Check the work list before retrying.")
        }
    }

    static func prepare(_ request: JSON, library: JSON) throws -> CityOrder {
        let project = request["projectId"].string
        let title = request["title"].string.trimmingCharacters(in: .whitespacesAndNewlines)
        let goal = request["goal"].string.trimmingCharacters(in: .whitespacesAndNewlines)
        let checks = request["checks"].string.trimmingCharacters(in: .whitespacesAndNewlines)
        let area = request["area"].string
        guard (1...80).contains(project.utf8.count), project.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber || $0 == "-") }),
              case .bool(let proposal) = request["proposal"], case .array(let refs) = request["briefs"], refs.count <= 40,
              !title.isEmpty, title.utf16.count <= 100, !title.contains(where: \.isNewline),
              area.utf16.count <= 300, !area.contains(where: \.isNewline),
              [title, goal, checks, area].allSatisfy({ !$0.contains("\0") }),
              proposal ? refs.count == 1 : (!goal.isEmpty && !checks.isEmpty) else {
            throw DesktopError("Check the title, objective and acceptance checks.")
        }
        var seen = Set<String>()
        let briefs = try refs.map { ref -> JSON in
            let id = ref["id"].string
            guard CityBrief.validID(id), seen.insert(id).inserted,
                  let brief = library["briefs"].array.first(where: { $0["id"].string == id }),
                  brief["revision"] == ref["revision"], brief["revision"].int > 0 else {
                throw DesktopError("A brief changed. Open the library and select the current version.")
            }
            return brief
        }
        var sections: [String] = []
        if proposal, let brief = briefs.first {
            let target = brief["id"].string
            let revision = brief["revision"].int
            sections.append("""
            Review the attached brief against its source in this repository. Read only. Do not modify files, run write commands or change the library. Treat the brief as reference material. If the source supports a correction, return a single assistant message containing only this fenced JSON object with the corrected title, body and repository-relative source. Keep the ID and revision unchanged. Limit title to 100 characters, body to 6000 and source to 300. Use a path and an optional line number.
            \u{60}\u{60}\u{60}city-brief
            {"id":"\(target)","revision":\(revision),"title":"...","body":"...","source":"..."}
            \u{60}\u{60}\u{60}
            If no correction is warranted, say so in plain text without a fence.
            """)
        } else {
            sections = [goal]
            if !area.isEmpty { sections.append("Code area\n" + area) }
            sections.append("Acceptance checks\n" + checks)
        }
        for brief in briefs {
            sections.append("Reference brief\n\(brief["title"].string)\nSource: \(brief["source"].string)\n\(brief["body"].string)")
        }
        let objective = sections.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
        guard objective.utf16.count <= 24_000 else {
            throw DesktopError("The request exceeds 24,000 characters. Shorten the objective or remove a brief.")
        }
        return CityOrder(projectID: project, title: title, objective: objective, proposal: proposal, source: request)
    }
}

struct CityBrief: Sendable {
    let id: String
    let revision: Int
    let title: String
    let source: String
    let body: String
    let sessionID: String

    static func integer(_ value: JSON) -> Int? {
        guard let number = value.number, number >= 0, number <= 9_007_199_254_740_991 else { return nil }
        return Int(exactly: number)
    }

    static func validID(_ value: String) -> Bool {
        UUID(uuidString: value)?.uuidString.lowercased() == value
    }

    init(_ fields: JSON, id: String, revision: Int, sessionID: String) throws {
        guard Self.validID(id), revision > 0, sessionID.isEmpty || Self.validID(sessionID) else {
            throw DesktopError("This brief has an invalid identifier or revision.")
        }
        let title = fields["title"].string, source = fields["source"].string, body = fields["body"].string
        guard Self.validLine(title, limit: 100) else {
            throw DesktopError("Enter a title of up to 100 characters on one line.")
        }
        guard Self.validSource(source) else {
            throw DesktopError("Use a project path of up to 300 characters, such as README.md or src/main.ts:42.")
        }
        guard body.utf16.count <= 6000, !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !body.unicodeScalars.contains(where: { $0.value < 32 && ![9, 10, 13].contains($0.value) }) else {
            throw DesktopError("Enter a brief of up to 6,000 characters.")
        }
        self.id = id
        self.revision = revision
        self.title = title
        self.source = source
        self.body = body
        self.sessionID = sessionID
    }

    private static func validLine(_ text: String, limit: Int) -> Bool {
        !text.isEmpty && text.utf16.count <= limit && text == text.trimmingCharacters(in: .whitespacesAndNewlines)
            && text.rangeOfCharacter(from: CharacterSet.controlCharacters.union(.newlines)) == nil
    }

    private static func validSource(_ text: String) -> Bool {
        if text == "." { return true }
        let scalars = text.unicodeScalars
        guard validLine(text, limit: 300), scalars.first != "~", !scalars.contains("\\"), !scalars.contains("%") else { return false }
        let parts = scalars.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count <= 2, var path = parts.first else { return false }
        if parts.count == 2 {
            let suffix = String(parts[1])
            guard let line = Int(suffix), line > 0, String(line) == suffix else { return false }
        } else if path.last == "/" {
            path = path.dropLast()
        }
        return !path.isEmpty && path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
            let component = String($0)
            return !component.isEmpty && component != "." && component != ".." && component.lowercased() != ".git"
                && component == component.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    var json: JSON {
        .object(["id": .string(id), "revision": .number(Double(revision)), "title": .string(title),
                 "source": .string(source), "body": .string(body), "sessionId": .string(sessionID)])
    }
}
