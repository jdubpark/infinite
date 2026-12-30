import CryptoKit
import Foundation
import InfiniteCore

struct CityLibraryScope: Equatable, Sendable {
    private let machineID: String
    private let projectID: String
    private let checkout: String
    let identity: String

    static func credentialID(_ token: String) -> String {
        Data(SHA256.hash(data: Data("city-library-credential-v1\0\(token)".utf8))).hex
    }

    @MainActor static func current(app: AppModel, projectID: String) -> CityLibraryScope? {
        guard app.connected, app.isOwner, app.client != nil, let profile = app.active,
              let credential = app.verifiedCredentialID(profile.id) else { return nil }
        return CityLibraryScope(profile: profile, credentialID: credential, me: app.me, projectID: projectID)
    }

    init?(profile: HostProfile, credentialID: String, me: JSON, projectID: String) {
        guard !profile.id.isEmpty, (try? profile.socketURL()) != nil,
              let machine = profile.pinnedMachineID, UUID(uuidString: machine) != nil,
              profile.relayMachineID == nil || profile.relayMachineID == machine,
              credentialID.utf8.count == 64, credentialID.allSatisfy({ $0.isASCII && $0.isHexDigit }),
              let path = Self.path(me, machine: machine, project: projectID) else { return nil }
        let fields = ["owner", profile.id, profile.origin, profile.relayMachineID ?? "", machine, credentialID, projectID, path]
        guard let encoded = try? JSON.array(fields.map(JSON.string)).data() else { return nil }
        machineID = machine
        self.projectID = projectID
        checkout = path
        identity = "city-library-v1/" + Data(SHA256.hash(data: encoded)).hex
    }

    func matches(_ me: JSON) -> Bool {
        guard let path = Self.path(me, machine: machineID, project: projectID) else { return false }
        return checkout.utf8.elementsEqual(path.utf8)
    }

    private static func path(_ me: JSON, machine: String, project: String) -> String? {
        guard me["role"] == .string("owner"), me["machine"]["id"] == .string(machine),
              !project.isEmpty else { return nil }
        let matches = me["projects"].array.filter { $0["id"].string.utf8.elementsEqual(project.utf8) }
        guard matches.count == 1, let path = matches.first?["path"].string,
              path.hasPrefix("/"), !path.contains("\0") else { return nil }
        return path
    }
}

private extension DraftStore {
    func cityState(_ scope: CityLibraryScope) throws -> CityLibraryState {
        do {
            let record = try read(scope.identity)
            guard record.pending == nil, record.lastQueuedText == nil else { throw DesktopError("The saved library is invalid.") }
            return try CityLibraryState(record == DraftRecord() ? nil : Data(record.text.utf8))
        } catch {
            throw DesktopError("Could not read this project's library. Check that Keychain is unlocked and reload.")
        }
    }

    func changeCityState(_ scope: CityLibraryScope, command: JSON) throws -> JSON {
        var state = try cityState(scope)
        try state.apply(command)
        let result = state.json
        try Task.checkCancellation()
        do {
            let text = String(decoding: try result.data(), as: UTF8.self)
            try save(DraftRecord(text: text), identity: scope.identity)
        } catch {
            throw DesktopError("Could not confirm the library change. Reload before trying again.")
        }
        return result
    }
}

actor CityLibrary {
    static let shared = CityLibrary()
    private let location: DraftLocation
    private var changing = Set<String>()

    init(location: DraftLocation = DraftLocation(bundleID: Bundle.main.bundleIdentifier)) {
        self.location = location
    }

    func load(_ scope: CityLibraryScope) async throws -> JSON {
        let store = await DraftStore.shared(location: location)
        return try await store.cityState(scope).json
    }

    func change(_ scope: CityLibraryScope, command: JSON) async throws -> JSON {
        guard changing.insert(scope.identity).inserted else {
            throw DesktopError("A library change is still in progress. Reload before trying again.")
        }
        defer { changing.remove(scope.identity) }
        let store = await DraftStore.shared(location: location)
        return try await store.changeCityState(scope, command: command)
    }
}
