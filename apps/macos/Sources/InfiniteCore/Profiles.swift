import Foundation
import Security

public struct RemoteAccessCredentials: Codable, Equatable, Sendable {
    public var clientID: String
    public var clientSecret: String

    public init(clientID: String, clientSecret: String) {
        self.clientID = clientID
        self.clientSecret = clientSecret
    }
}

public struct HostProfile: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var label: String
    public var origin: String
    public var relayMachineID: String?
    public var pinnedMachineID: String?
    public var protocolVersion: Int?
    public var deviceID: String?
    public var hostPublicKey: String?
    public var checkpointPublicKey: String?
    public var enrollmentState: String?

    public init(
        id: String = UUID().uuidString.lowercased(),
        label: String,
        origin: String,
        relayMachineID: String? = nil,
        pinnedMachineID: String? = nil,
        protocolVersion: Int? = nil,
        deviceID: String? = nil,
        hostPublicKey: String? = nil,
        checkpointPublicKey: String? = nil,
        enrollmentState: String? = nil
    ) {
        self.id = id
        self.label = label
        self.origin = origin
        self.relayMachineID = relayMachineID
        self.pinnedMachineID = pinnedMachineID
        self.protocolVersion = protocolVersion
        self.deviceID = deviceID
        self.hostPublicKey = hostPublicKey
        self.checkpointPublicKey = checkpointPublicKey
        self.enrollmentState = enrollmentState
    }

    public func socketURL() throws -> URL {
        guard var url = URLComponents(string: origin), let host = url.host, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/",
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)) else {
            throw DesktopError("Enter a bare HTTPS server or relay address. HTTP is allowed only on this Mac's loopback interface.")
        }
        if let relayMachineID, UUID(uuidString: relayMachineID) == nil { throw DesktopError("The relay machine ID is invalid.") }
        url.scheme = url.scheme == "https" ? "wss" : "ws"
        url.path = relayMachineID.map { "/relay/clients/\($0)" } ?? "/api/remote"
        guard let result = url.url else { throw DesktopError("The server address is invalid.") }
        return result
    }

    public func webSocketRequest(access: RemoteAccessCredentials? = nil) throws -> URLRequest {
        var request = URLRequest(url: try socketURL())
        if let access, !access.clientID.isEmpty, !access.clientSecret.isEmpty {
            request.setValue(access.clientID, forHTTPHeaderField: "CF-Access-Client-Id")
            request.setValue(access.clientSecret, forHTTPHeaderField: "CF-Access-Client-Secret")
        }
        return request
    }
}

public struct PendingEnrollmentRecord: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var profile: HostProfile
    public var expectedMachineID: String
    public var expectedDeviceID: String
    public var expectedRole: String
    public var expectedMachineLabel: String
    public var createdAt: String

    public init(
        id: String,
        profile: HostProfile,
        expectedMachineID: String,
        expectedDeviceID: String,
        expectedRole: String,
        expectedMachineLabel: String,
        createdAt: String
    ) {
        self.id = id
        self.profile = profile
        self.expectedMachineID = expectedMachineID
        self.expectedDeviceID = expectedDeviceID
        self.expectedRole = expectedRole
        self.expectedMachineLabel = expectedMachineLabel
        self.createdAt = createdAt
    }
}

public enum DeviceKeychain {
    public static let service = "dev.infinite.desktop.device"
    public static func save(_ token: String, for id: String, service: String = service) throws {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: id]
        let update: [String: Any] = [kSecValueData as String: Data(token.utf8)]
        let result = SecItemUpdate(query as CFDictionary, update as CFDictionary)
        if result == errSecItemNotFound {
            let added = query.merging(update) { _, new in new }.merging([kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]) { _, new in new }
            guard SecItemAdd(added as CFDictionary, nil) == errSecSuccess else { throw DesktopError("The device key could not be saved in Keychain.") }
        } else if result != errSecSuccess { throw DesktopError("Keychain could not update the device key.") }
    }
    public static func read(_ id: String, service: String = service) throws -> String {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: id, kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            throw DesktopError("Device credential was not found in Keychain.", code: "keychain-not-found")
        }
        guard status == errSecSuccess else {
            throw DesktopError("Unlock Keychain to access saved credentials.", code: "keychain-unavailable")
        }
        guard let data = item as? Data, let token = String(data: data, encoding: .utf8) else {
            throw DesktopError("Stored Keychain credential could not be decoded.", code: "keychain-unavailable")
        }
        return token
    }
    public static func remove(_ id: String, service: String = service) throws {
        let status = SecItemDelete([kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: id] as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw DesktopError("Keychain could not remove this device key.") }
    }
    public static func saveV2(_ auth: RemoteAuthV2, for id: String, service: String = service) throws {
        let encoded = try JSONEncoder().encode(auth)
        guard let text = String(data: encoded, encoding: .utf8) else {
            throw DesktopError("The v2 device credentials could not be encoded.")
        }
        try save(text, for: "\(id):v2", service: service)
    }
    public static func readV2(_ id: String, service: String = service) throws -> RemoteAuthV2 {
        let raw = try read("\(id):v2", service: service)
        return try JSONDecoder().decode(RemoteAuthV2.self, from: Data(raw.utf8))
    }
    public static func readV2Optional(_ id: String, service: String = service) throws -> RemoteAuthV2? {
        do {
            return try readV2(id, service: service)
        } catch let error as DesktopError where error.code == "keychain-not-found" {
            return nil
        }
    }
    public static func removeV2(_ id: String, service: String = service) throws {
        try remove("\(id):v2", service: service)
    }
    public static func saveAccess(_ access: RemoteAccessCredentials, for id: String, service: String = service) throws {
        let encoded = try JSONEncoder().encode(access)
        guard let text = String(data: encoded, encoding: .utf8) else {
            throw DesktopError("Access credentials could not be encoded.")
        }
        try save(text, for: "\(id):access", service: service)
    }
    public static func readAccessOptional(_ id: String, service: String = service) throws -> RemoteAccessCredentials? {
        do {
            let raw = try read("\(id):access", service: service)
            return try JSONDecoder().decode(RemoteAccessCredentials.self, from: Data(raw.utf8))
        } catch let error as DesktopError where error.code == "keychain-not-found" {
            return nil
        }
    }
    public static func removeAccess(_ id: String, service: String = service) throws {
        try remove("\(id):access", service: service)
    }
    public static func savePendingAuth(_ auth: RemoteAuthV2, for ticketID: String, service: String = service) throws {
        try saveV2(auth, for: "pending:\(ticketID)", service: service)
    }
    public static func readPendingAuth(_ ticketID: String, service: String = service) throws -> RemoteAuthV2 {
        try readV2("pending:\(ticketID)", service: service)
    }
    public static func removePendingAuth(_ ticketID: String, service: String = service) throws {
        try removeV2("pending:\(ticketID)", service: service)
    }
    public static func savePendingAccess(_ access: RemoteAccessCredentials, for ticketID: String, service: String = service) throws {
        try saveAccess(access, for: "pending:\(ticketID)", service: service)
    }
    public static func readPendingAccessOptional(_ ticketID: String, service: String = service) throws -> RemoteAccessCredentials? {
        try readAccessOptional("pending:\(ticketID)", service: service)
    }
    public static func removePendingAccess(_ ticketID: String, service: String = service) throws {
        try removeAccess("pending:\(ticketID)", service: service)
    }
    public static func credentialScope(for id: String, service: String = service) -> String? {
        if let v2 = try? readV2(id, service: service) { return v2.publicKey }
        return try? read(id, service: service)
    }
}
