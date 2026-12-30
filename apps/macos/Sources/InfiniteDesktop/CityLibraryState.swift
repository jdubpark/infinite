import Foundation
import InfiniteCore

struct CityLibraryState: Sendable {
    var revision = 0
    var briefs: [CityBrief] = []

    init(_ saved: Data? = nil) throws {
        guard let saved else { return }
        let invalid = DesktopError("The saved library is invalid.")
        let root = try JSON.parse(saved)
        guard root.object.count == 2, let version = CityBrief.integer(root["revision"]), version > 0,
              case .array(let entries) = root["briefs"], entries.count <= 40 else { throw invalid }
        revision = version
        var ids = Set<String>(), remaining = version
        for entry in entries {
            let id = entry["id"].string
            guard entry.object.count == 6, ids.insert(id).inserted,
                  case .string(let sessionID) = entry["sessionId"],
                  let number = CityBrief.integer(entry["revision"]), number <= remaining else { throw invalid }
            briefs.append(try CityBrief(entry, id: id, revision: number, sessionID: sessionID))
            remaining -= number
        }
    }

    mutating func apply(_ command: JSON) throws {
        let invalid = DesktopError("The library change is invalid.")
        guard let expected = CityBrief.integer(command["revision"]), case .string(let id) = command["id"],
              revision < 9_007_199_254_740_991 else { throw invalid }
        guard expected == revision else { throw DesktopError("The library changed. Reload it before saving.") }
        let index = briefs.firstIndex { $0.id == id }
        guard id.isEmpty || index != nil else { throw DesktopError("This brief no longer exists.") }
        switch command["operation"] {
        case .string("save"):
            let allowed: Set<String> = ["operation", "revision", "id", "title", "source", "body", "sessionId"]
            guard command.object.keys.allSatisfy(allowed.contains),
                  case .string(let sessionID) = command.object["sessionId"] ?? .string("") else { throw invalid }
            if let index {
                briefs[index] = try CityBrief(command, id: id, revision: briefs[index].revision + 1, sessionID: sessionID)
            } else {
                guard sessionID.isEmpty else { throw invalid }
                guard briefs.count < 40 else { throw DesktopError("This project already has 40 briefs.") }
                briefs.append(try CityBrief(command, id: UUID().uuidString.lowercased(), revision: 1, sessionID: ""))
            }
        case .string("remove"):
            guard let index, command.object.count == 3 else { throw invalid }
            briefs.remove(at: index)
        default:
            throw invalid
        }
        revision += 1
    }

    var json: JSON {
        .object(["revision": .number(Double(revision)), "briefs": .array(briefs.map(\.json))])
    }
}
