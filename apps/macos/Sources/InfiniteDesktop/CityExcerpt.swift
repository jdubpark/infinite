import Foundation
import InfiniteCore

struct CityExcerpt {
    let lines: [String]
    let first: Int
    let selected: Int?
    let partial: Bool

    static func read(_ response: JSON, line: Int?, limit: Int) throws -> CityExcerpt {
        let error = DesktopError("The host could not display this file.")
        guard response["offset"] == .number(0), let total = CityBrief.integer(response["totalBytes"]),
              case .string(let encoded) = response["base64"], encoded.utf8.count <= (limit + 2) / 3 * 4,
              let bytes = Data(base64Encoded: encoded), bytes.count == min(limit, total), !bytes.contains(0),
              response["nextOffset"] == .number(Double(bytes.count)) else { throw error }
        var decoded = String(data: bytes, encoding: .utf8)
        if decoded == nil && bytes.count < total {
            for size in 1...3 where decoded == nil && bytes.count > size {
                decoded = String(data: bytes.dropLast(size), encoding: .utf8)
            }
        }
        guard let decoded else { throw error }
        let all = decoded.isEmpty ? [] : decoded.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        let selected = line.flatMap { $0 > 0 && $0 <= all.count ? $0 : nil }
        let offset = max(0, (selected ?? 1) - 9)
        let rows = all.dropFirst(offset).prefix(180)
        return CityExcerpt(lines: Array(rows), first: offset + 1, selected: selected, partial: bytes.count < total || rows.count != all.count)
    }
}
