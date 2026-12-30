import Foundation
import InfiniteCore
import XCTest
@testable import InfiniteDesktop

final class CityLibraryStateTests: XCTestCase {
    private enum Invariant { case version, latest, replay }
    private func violations(_ state: CityLibraryState, revision: Int, expected: [String: String]) -> Set<Invariant> {
        var failed = Set<Invariant>()
        if state.revision != revision { failed.insert(.version) }
        let values = state.briefs.reduce(into: [String: String]()) { $0[$1.id] = $1.body }
        if values != expected || values.count != state.briefs.count { failed.insert(.latest) }
        if state.revision > 0, let bytes = try? state.json.data(), (try? CityLibraryState(bytes))?.json != state.json {
            failed.insert(.replay)
        }
        return failed
    }

    func testSeededLibraryReplayWithStaleWritesAndCorruption() throws {
        var seed: UInt64 = 13725
        print("City replay seed \(seed)")
        func draw(_ count: Int) -> Int {
            seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return Int((seed >> 32) % UInt64(count))
        }
        var state = try CityLibraryState()
        var ids = [String]()
        var expected = [String: String]()
        for n in 0..<160 {
            let op = ids.isEmpty ? 0 : ids.count >= 40 ? 2 : draw(4)
            let index = ids.isEmpty ? 0 : draw(ids.count)
            let key = op == 0 ? "" : ids[index]
            var fields: [String: JSON] = ["operation": .string(op == 2 ? "remove" : "save"),
                                           "id": .string(key), "revision": .number(Double(n))]
            if op != 2 {
                fields["title"] = .string("Guide")
                fields["body"] = .string("Text \(n)")
                fields["source"] = .string(n % 2 == 0 ? "." : "src/main.ts:12")
                if op == 3 { fields["sessionId"] = .string(UUID().uuidString.lowercased()) }
            }
            try state.apply(.object(fields))
            if op == 2 {
                expected.removeValue(forKey: ids.remove(at: index))
            } else {
                if op == 0 { ids.append(try XCTUnwrap(state.briefs.last?.id)) }
                expected[op == 0 ? ids[ids.count - 1] : key] = "Text \(n)"
            }
            let bytes = try state.json.data()
            XCTAssertThrowsError(try state.apply(.object(fields)))
            XCTAssertEqual(try state.json.data(), bytes)
            XCTAssertThrowsError(try CityLibraryState(Data(bytes.prefix(draw(bytes.count)))))
            if draw(2) == 0 { state = try CityLibraryState(bytes) }
            XCTAssertEqual(violations(state, revision: n + 1, expected: expected), [], "Operation \(n)")
            if n == 0 {
                XCTAssertEqual(violations(state, revision: 0, expected: expected), [.version])
                XCTAssertEqual(violations(state, revision: 1, expected: [:]), [.latest])
                var corrupt = state
                corrupt.briefs.append(contentsOf: state.briefs)
                XCTAssertTrue(violations(corrupt, revision: 1, expected: expected).contains(.replay))
            }
        }
    }

    func testPathsStayInsideTheCheckout() throws {
        for path in ["", "/", "C:\\dev", "../src", "a//b", "sub/../elsewhere", "a/.git/config", "%2e%2e/other",
                     "/\u{301}root", "../\u{301}outside", "file:0", "file:01", "file:1:2", "dir/:2", "https://example.com"] {
            let fields = JSON.object(["title": .string("Review"), "source": .string(path), "body": .string("Content")])
            XCTAssertThrowsError(try CityBrief(fields, id: UUID().uuidString.lowercased(), revision: 1, sessionID: ""), path)
        }
    }
}
