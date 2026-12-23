import Foundation
import InfiniteCore
import XCTest
@testable import InfiniteDesktop

private struct LibraryRandom: RandomNumberGenerator {
    var seed: UInt64
    mutating func next() -> UInt64 {
        seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
        return seed
    }
}

private struct LibraryFixture {
    let location = DraftLocation(bundleID: "dev.infinite.city-\(UUID().uuidString.lowercased())")
    let machine = UUID().uuidString.lowercased()
    let credential = UUID().uuidString
    let profileID = UUID().uuidString.lowercased()

    var directory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(location.directory, isDirectory: true)
    }

    func cleanUp() {
        try? FileManager.default.removeItem(at: directory)
        try? DeviceKeychain.remove("encrypted-drafts", service: location.service)
    }

    func me(role: String = "owner", project: String = "app", path: String = "/workspace/app") -> JSON {
        .object(["role": .string(role), "machine": .object(["id": .string(machine)]),
                 "projects": .array([.object(["id": .string(project), "path": .string(path)])])])
    }

    func scope(project: String = "app", path: String = "/workspace/app", token: String? = nil,
               profile: String? = nil, origin: String = "https://host.example.com") throws -> CityLibraryScope {
        let host = HostProfile(id: profile ?? profileID, label: "Work", origin: origin, pinnedMachineID: machine)
        return try XCTUnwrap(CityLibraryScope(profile: host, credentialID: CityLibraryScope.credentialID(token ?? credential),
                                              me: me(project: project, path: path), projectID: project))
    }
}

private enum LibraryInvariant: Hashable {
    case revision, contents, isolation
}

private struct LibraryModel {
    var revision = 0
    var briefs: [JSON] = []

    func violations(_ actual: JSON, _ other: JSON) -> Set<LibraryInvariant> {
        var failed = Set<LibraryInvariant>()
        if actual["revision"] != .number(Double(revision)) { failed.insert(.revision) }
        if actual["briefs"] != .array(briefs) { failed.insert(.contents) }
        if other != .object(["revision": .number(0), "briefs": .array([])]) { failed.insert(.isolation) }
        return failed
    }

    func checkMutations(_ actual: JSON, _ other: JSON) {
        var version = actual.object, contents = actual.object
        version["revision"] = .number(Double(revision + 1))
        contents["briefs"] = .array(briefs + [.null])
        XCTAssertEqual(violations(.object(version), other), [.revision])
        XCTAssertEqual(violations(.object(contents), other), [.contents])
        XCTAssertEqual(violations(actual, actual), [.isolation])
    }
}

final class CityLibraryTests: XCTestCase {
    @MainActor func testCredentialRotationAndProjectReplacementInvalidateScope() async throws {
        let fixture = LibraryFixture()
        let host = HostProfile(id: fixture.profileID, label: "Work", origin: "https://host.example.com", pinnedMachineID: fixture.machine)
        try DeviceKeychain.save(fixture.credential, for: host.id)
        defer { try? DeviceKeychain.remove(host.id) }
        var deps = AppModelDependencies.live
        deps.loadProfiles = { ([host], host.id) }
        deps.saveProfiles = { _, _ in }
        deps.fetchIdentity = { _ in fixture.me() }
        deps.readDraft = { _ in DraftRecord() }
        let app = AppModel(deps: deps)
        await app.connect()
        let scope = try XCTUnwrap(CityLibraryScope.current(app: app, projectID: "app"))
        XCTAssertTrue(scope.matches(fixture.me()))
        XCTAssertFalse(scope.matches(fixture.me(role: "controller")))
        XCTAssertFalse(scope.matches(fixture.me(project: "other")))
        XCTAssertFalse(scope.matches(fixture.me(path: "/workspace/replacement")))
        XCTAssertFalse(scope.matches(LibraryFixture().me()))
        app.me = fixture.me(role: "controller")
        XCTAssertNil(CityLibraryScope.current(app: app, projectID: "app"))
        app.me = fixture.me()
        try DeviceKeychain.save(UUID().uuidString, for: host.id)
        XCTAssertNil(CityLibraryScope.current(app: app, projectID: "app"))
    }

    func testSeededLibrarySimulator() async throws {
        enum Action: CaseIterable { case create, edit, accept, remove, stale, restart, corrupt, race }
        var random = LibraryRandom(seed: 0xC17B_12A4)
        print("City library seed \(random.seed)")
        let fixture = LibraryFixture()
        defer { fixture.cleanUp() }
        let scope = try fixture.scope()
        let neighbors = try [fixture.scope(project: "other"), fixture.scope(path: "/workspace/replacement"),
                             fixture.scope(token: UUID().uuidString), fixture.scope(profile: UUID().uuidString),
                             fixture.scope(origin: "https://other.example.com"), LibraryFixture().scope()]
        var library = CityLibrary(location: fixture.location)
        var expected = LibraryModel()
        var allocated = Set<String>()
        let session = UUID().uuidString.lowercased()
        let steps = [Action.create] + (0..<6).flatMap { _ in Action.allCases.shuffled(using: &random) }
        for (step, action) in steps.enumerated() {
            let index = expected.briefs.indices.randomElement(using: &random)
            let existing = index.map { expected.briefs[$0] }
            let id = action == .create ? "" : (existing?["id"].string ?? "")
            let version = JSON.number(Double(expected.revision))
            let source = [".", "Sources/", "README.md", "src/main.ts:42"].randomElement(using: &random)!
            var fields: [String: JSON] = ["operation": .string("save"), "revision": version, "id": .string(id),
                                          "title": .string("Brief \(step)"), "source": .string(source),
                                          "body": .string("Private library text \(step)")]
            var receipt: JSON?
            switch action {
            case .restart:
                library = CityLibrary(location: fixture.location)
            case .corrupt:
                let files = try FileManager.default.contentsOfDirectory(at: fixture.directory, includingPropertiesForKeys: nil)
                XCTAssertEqual(files.count, 1)
                let file = try XCTUnwrap(files.first)
                let saved = try Data(contentsOf: file)
                XCTAssertNil(saved.range(of: Data("Private library text".utf8)))
                XCTAssertFalse(file.lastPathComponent.contains(fixture.profileID))
                let damage = Data(saved.prefix(Int.random(in: 1...12, using: &random)))
                try damage.write(to: file, options: .atomic)
                do { _ = try await library.load(scope); XCTFail("Damaged records must block reads") } catch is DesktopError {}
                fields["revision"] = .number(0)
                fields["id"] = .string("")
                do { _ = try await library.change(scope, command: .object(fields)); XCTFail("Damaged records must block writes") } catch is DesktopError {}
                XCTAssertEqual(try Data(contentsOf: file), damage)
                try saved.write(to: file, options: .atomic)
            case .stale:
                fields["revision"] = .number(Double(expected.revision - 1))
                do { _ = try await library.change(scope, command: .object(fields)); XCTFail("Accepted stale change") } catch is DesktopError {}
            case .remove where index != nil:
                let remove = JSON.object(["operation": .string("remove"), "revision": version, "id": .string(id)])
                receipt = try await library.change(scope, command: remove)
                expected.briefs.remove(at: try XCTUnwrap(index))
                expected.revision += 1
            default:
                if action == .accept, !id.isEmpty { fields["sessionId"] = .string(session) }
                let command = JSON.object(fields)
                if action == .race {
                    let contenders = [library, library, CityLibrary(location: fixture.location)]
                    let results = await withTaskGroup(of: JSON?.self) { group in
                        for contender in contenders { group.addTask { try? await contender.change(scope, command: command) } }
                        var values: [JSON] = []
                        for await value in group { if let value { values.append(value) } }
                        return values
                    }
                    XCTAssertEqual(results.count, 1)
                    receipt = try XCTUnwrap(results.first)
                } else {
                    receipt = try await library.change(scope, command: command)
                }
                fields.removeValue(forKey: "operation")
                fields["sessionId"] = fields["sessionId"] ?? .string("")
                if !id.isEmpty, let index {
                    fields["revision"] = .number(Double(expected.briefs[index]["revision"].int + 1))
                    expected.briefs[index] = .object(fields)
                } else {
                    let fresh = try XCTUnwrap(receipt?["briefs"].array.last?["id"].string)
                    XCTAssertNotNil(UUID(uuidString: fresh))
                    XCTAssertTrue(allocated.insert(fresh).inserted)
                    fields["revision"] = .number(1)
                    fields["id"] = .string(fresh)
                    expected.briefs.append(.object(fields))
                }
                expected.revision += 1
            }
            let actual = try await library.load(scope)
            if let receipt { XCTAssertEqual(receipt, actual) }
            let other = try await library.load(neighbors[step % neighbors.count])
            XCTAssertEqual(expected.violations(actual, other), [], "Step \(step) \(action)")
            if step == 0 { expected.checkMutations(actual, other) }
        }
    }

    func testRejectInvalidFieldsAtTheStoreBoundary() async throws {
        let fixture = LibraryFixture()
        defer { fixture.cleanUp() }
        let library = CityLibrary(location: fixture.location), scope = try fixture.scope()
        var fields: [String: JSON] = ["operation": .string("save"), "id": .string(""), "revision": .number(0),
                                      "title": .string("Guide"), "body": .string("Body"), "source": .string("README.md")]
        let badPaths = ["", "../src", "app/../file", "/etc", "a//b", "C:\\app", "~", "%2e%2e/file", "a:0", "a:1:2",
                        "/\u{301}root", "../\u{301}outside", "a\nb", "https://host.example.com", String(repeating: "s", count: 301)]
        var invalid: [(String, JSON)] = badPaths.map { ("source", .string($0)) }
        invalid += [("title", .string(String(repeating: "t", count: 101))), ("title", .string(" ")),
                    ("body", .string(String(repeating: "b", count: 6001))), ("body", .null), ("body", .string("\n")),
                    ("id", .null), ("revision", .number(0.1)), ("revision", .bool(false)), ("operation", .string("remove")),
                    ("sessionId", .string(UUID().uuidString.lowercased())), ("extra", .string("untrusted"))]
        for (key, value) in invalid {
            var bad = fields
            bad[key] = value
            do { _ = try await library.change(scope, command: .object(bad)); XCTFail("Invalid \(key) accepted") } catch is DesktopError {}
        }
        for i in 0..<40 {
            fields["revision"] = .number(Double(i))
            _ = try await library.change(scope, command: .object(fields))
        }
        fields["revision"] = .number(40)
        do { _ = try await library.change(scope, command: .object(fields)); XCTFail("Exceeded capacity") } catch is DesktopError {}
        let result = try await library.load(scope)
        XCTAssertEqual(result["briefs"].array.count, 40)
        XCTAssertEqual(result["revision"], .number(40))
    }
}
