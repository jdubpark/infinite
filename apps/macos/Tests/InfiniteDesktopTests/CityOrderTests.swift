import Foundation
import InfiniteCore

import XCTest
@testable import InfiniteDesktop

final class CityOrderTests: XCTestCase {
    func testOnlyTheSubmittedWorkIDConfirmsCreation() throws {
        let id = UUID().uuidString.lowercased()
        let response = JSON.object(["id": .string(id)])
        for team in [false, true] {
            try CityOrder.validateReceipt(response, requestID: id, team: team)
            XCTAssertThrowsError(try CityOrder.validateReceipt(.null, requestID: id, team: team))
            XCTAssertThrowsError(try CityOrder.validateReceipt(.object([:]), requestID: id, team: team))
            XCTAssertThrowsError(try CityOrder.validateReceipt(response, requestID: UUID().uuidString.lowercased(), team: team))
        }
        try CityOrder.validateReceipt(.object(["session": response]), requestID: id, team: false)
        XCTAssertThrowsError(try CityOrder.validateReceipt(.object(["session": response]), requestID: id, team: true))
        XCTAssertThrowsError(try CityOrder.validateReceipt(.object(["session": response, "id": .string("wrong")]), requestID: id, team: false))
    }

    func testOnlyRecordedAssistantProposalsReachReview() throws {
        let session = UUID().uuidString.lowercased(), target = UUID().uuidString.lowercased()
        let payload = """
        {"id":"\(target)","revision":2,"title":"Update","source":"src/view.ts:4","body":"Open the file."}
        """
        let block = "```city-brief\n\(payload)\n```"
        func message(_ seq: Int, _ role: String, _ text: String, id: String? = nil) -> JSON {
            .object(["id": .string(id ?? "message:line-\(seq)"), "seq": .number(Double(seq)), "role": .string(role), "text": .string(text)])
        }
        func page(_ rows: [JSON], end: String, more: Bool = false, source: String = "transcript") -> JSON {
            .object(["source": .string(source), "messages": .array(rows), "cursor": .string(end), "more": .bool(more)])
        }
        var recent = try CityProposals(sessionID: session, latestSeq: 204)
        try recent.receive(page([], end: "200", more: true))
        try recent.receive(page([message(201, "user", block), message(202, "tool", block),
                                 message(203, "assistant", "Unrelated response"),
                                 message(204, "assistant", block.replacingOccurrences(of: "\n", with: "\r\n"))], end: "204"))
        var expected = try JSON.parse(Data(payload.utf8)).object
        expected["sessionId"] = .string(session)
        expected["messageId"] = .string("message:line-204")
        XCTAssertEqual(recent.result, .object(["partial": .bool(false), "proposals": .array([.object(expected)])]))

        var older = try CityProposals(sessionID: session, latestSeq: 500)
        let malformed = [block + "\nExtra prose", block + "\n" + block, block.replacingOccurrences(of: "city-brief", with: "json"),
                         block.replacingOccurrences(of: "src/view.ts", with: "../outside"), block.replacingOccurrences(of: ":2,", with: ":2.1,"),
                         block.replacingOccurrences(of: "{", with: "{\"sessionId\":\"spoof\","), String(block.dropLast())]
        var rows = malformed.enumerated().map { message(101 + $0.offset, "assistant", $0.element) }
        rows.append(message(109, "assistant", block, id: "input:109"))
        rows.append(message(110, "assistant", block, id: "reply:110"))
        try older.receive(page(rows, end: "110", source: "recording"))
        expected["messageId"] = .string("reply:110")
        XCTAssertEqual(older.result, .object(["partial": .bool(true), "proposals": .array([.object(expected)])]))
        XCTAssertThrowsError(try CityProposals(sessionID: "../other", latestSeq: 0))
    }

    private let id = "b21b909d-2bf6-4f20-95af-3170a88a75f7"
    private var attached: JSON {
        .object(["id": .string(id), "revision": .number(1), "title": .string("Contract"),
                 "source": .string("src/main.swift:18"), "body": .string("Keep search offline.")])
    }
    private var library: JSON {
        .object(["revision": .number(2), "briefs": .array([.object(["body": .string("Do not include me")]), attached])])
    }
    private var fields: [String: JSON] {
        ["title": .string(" Search "), "goal": .string("Index the library."), "area": .string("src"),
         "checks": .string("Run unit tests."), "projectId": .string("demo-project"), "proposal": .bool(false),
         "briefs": .array([.object(["id": .string(id), "revision": .number(1)])])]
    }

    func testPreviewIncludesOnlySelectedRevisionAndSource() throws {
        let order = try CityOrder.prepare(.object(fields), library: library)
        XCTAssertEqual(order.title, "Search")
        XCTAssertEqual(order.projectID, "demo-project")
        XCTAssertEqual(order.objective, """
        Index the library.

        Code area
        src

        Acceptance checks
        Run unit tests.

        Reference brief
        Contract
        Source: src/main.swift:18
        Keep search offline.
        """)
        var values = fields
        values["proposal"] = .bool(true)
        let prompt = try CityOrder.prepare(.object(values), library: library).objective
        XCTAssertTrue(prompt.contains(id))
        XCTAssertTrue(prompt.contains("city-brief"))
        XCTAssertFalse(prompt.contains("Index the library"))
        XCTAssertFalse(prompt.contains("Do not include me"))
    }

    func testOrderRejectsStaleRepeatedAndOversizedInputs() throws {
        let ref = fields["briefs"]!.array[0]
        let rejected: [(String, JSON)] = [
            ("projectId", .string(String(repeating: "a", count: 81))), ("projectId", .string("../another")),
            ("checks", .string("  ")), ("title", .string("one\ntwo")), ("area", .string("a\0b")),
            ("goal", .string(String(repeating: "🗺", count: 12000))), ("briefs", .array([ref, ref])),
            ("briefs", .array([.object(["id": .string(id), "revision": .number(2)])]))
        ]
        for (key, value) in rejected {
            var values = fields
            values[key] = value
            XCTAssertThrowsError(try CityOrder.prepare(.object(values), library: library), key)
        }
        XCTAssertThrowsError(try CityOrder.prepare(.object(fields), library: .null))
        var values = fields
        values["briefs"] = .array([])
        XCTAssertNoThrow(try CityOrder.prepare(.object(values), library: .null))
        values["proposal"] = .bool(true)
        XCTAssertThrowsError(try CityOrder.prepare(.object(values), library: library))
    }

    func testProposalsRequireExactTextAndCurrentTarget() throws {
        var proposed = attached.object
        proposed["sessionId"] = .string(UUID().uuidString.lowercased())
        proposed["messageId"] = .string("reply:17")
        proposed["body"] = .string("Café")
        let candidate: JSON = .object(["proposals": .array([.object(proposed)])])
        var command = proposed
        let messageID = command.removeValue(forKey: "messageId")!
        command["operation"] = .string("save")
        command["revision"] = .number(2)
        func matches() -> Bool {
            CityProposals.matches(candidate, messageID: messageID, command: .object(command), library: library)
        }
        XCTAssertTrue(matches())
        command["revision"] = .number(1)
        XCTAssertFalse(matches())
        command["revision"] = .number(2)
        command["body"] = .string("Cafe\u{301}")
        XCTAssertFalse(matches())
    }

    func testProposalWindowStopsAtThreePages() async throws {
        var pages: [String] = []
        let result = try await CityProposals.fetch(sessionID: id, latestSeq: 1200) { path in
            pages.append(path)
            return .object(["source": .string("recording"), "messages": .array([]),
                            "cursor": .string(String(800 + pages.count * 200)), "more": .bool(true)])
        }
        XCTAssertEqual(pages, [800, 1000, 1200].map { "/sessions/\(id)/messages?limit=200&after=\($0)" })
        XCTAssertEqual(result["partial"], .bool(true))
        XCTAssertEqual(result["proposals"].array, [])
    }

    func testSourcePreviewLocatesLinkedLineAndBoundsText() throws {
        func response(_ data: Data, size: Int? = nil, offset: Int = 0) -> JSON {
            .object(["offset": .number(Double(offset)), "totalBytes": .number(Double(size ?? data.count)),
                     "base64": .string(data.base64EncodedString()), "nextOffset": .number(Double(data.count))])
        }
        let data = Data((1...500).map { "Line \($0)" }.joined(separator: "\r\n").utf8)
        let excerpt = try CityExcerpt.read(response(data), line: 93, limit: 48000)
        XCTAssertEqual(excerpt.first, 85)
        XCTAssertEqual(excerpt.selected, 93)
        XCTAssertEqual(excerpt.lines[8], "Line 93")
        XCTAssertEqual(excerpt.lines.count, 180)
        XCTAssertTrue(excerpt.partial)
        let cut = try CityExcerpt.read(response(Data([65, 0xE2]), size: 4), line: Int.max, limit: 2)
        XCTAssertEqual(cut.lines, ["A"])
        XCTAssertTrue(cut.partial)
        XCTAssertNil(cut.selected)
        XCTAssertThrowsError(try CityExcerpt.read(response(Data([65, 0, 66])), line: nil, limit: 256))
        XCTAssertThrowsError(try CityExcerpt.read(response(data, offset: 1), line: nil, limit: 48000))
        XCTAssertThrowsError(try CityExcerpt.read(response(data), line: nil, limit: 4))
    }
}
