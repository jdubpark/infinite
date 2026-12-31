import Foundation
import InfiniteCore

extension AppModel {
    func persistPendingEnrollments() { deps.savePendingEnrollments(pendingEnrollments) }

    func recordPendingEnrollment(_ record: PendingEnrollmentRecord, auth: RemoteAuthV2, access: RemoteAccessCredentials? = nil) throws {
        try deps.savePendingAuth(auth, record.id)
        if let access {
            try deps.savePendingAccess(access, record.id)
        } else {
            try? deps.removePendingAccess(record.id)
        }
        pendingEnrollments.removeAll { $0.id == record.id }
        pendingEnrollments.append(record)
        persistPendingEnrollments()
    }

    func promoteEnrolledProfile(_ profile: HostProfile, auth: RemoteAuthV2, access: RemoteAccessCredentials? = nil, pendingID: String) throws {
        try deps.saveAuthV2(auth, profile.id)
        if let access {
            try deps.saveAccess(access, profile.id)
        } else {
            try? deps.removeAccess(profile.id)
        }
        try? deps.removeToken(profile.id)
        profiles.removeAll { $0.id == profile.id }
        profiles.append(profile)
        activeID = profile.id
        persistProfiles()
        pendingEnrollments.removeAll { $0.id == pendingID }
        persistPendingEnrollments()
        try? deps.removePendingAuth(pendingID)
        try? deps.removePendingAccess(pendingID)
    }

    func verifyPendingEnrollment(_ id: String) async -> EnrollmentVerificationResult {
        guard let record = pendingEnrollments.first(where: { $0.id == id }) else {
            return .refused("Pending enrollment was not found.")
        }
        let auth: RemoteAuthV2
        do {
            auth = try deps.readPendingAuth(id)
        } catch let error as DesktopError where error.code == "keychain-not-found" {
            discardPendingEnrollment(id)
            return .refused("Pending enrollment credentials are missing from Keychain. Scan a new QR code.")
        } catch {
            return .offline(error.localizedDescription)
        }
        let access: RemoteAccessCredentials?
        do {
            access = try deps.readPendingAccess(id)
        } catch {
            return .offline(error.localizedDescription)
        }
        let result = await EnrollmentCeremonySession.verifyPending(record: record, auth: auth, access: access)
        guard pendingEnrollments.contains(where: { $0.id == id }) else {
            return .refused("Pending enrollment was discarded.")
        }
        switch result {
        case .active(let activeProfile):
            do {
                try promoteEnrolledProfile(activeProfile, auth: auth, access: access, pendingID: id)
                await connect()
                return .active(activeProfile)
            } catch {
                return .offline(error.localizedDescription)
            }
        case .refused(let reason):
            discardPendingEnrollment(id)
            return .refused(reason)
        case .offline(let reason):
            return .offline(reason)
        }
    }

    func discardPendingEnrollment(_ id: String) {
        pendingEnrollments.removeAll { $0.id == id }
        persistPendingEnrollments()
        try? deps.removePendingAuth(id)
        try? deps.removePendingAccess(id)
    }

    func makeClient(for profile: HostProfile) throws -> (client: RemoteClient, isV2: Bool, authV2: RemoteAuthV2?) {
        let access = try deps.readAccess(profile.id)
        if let authV2 = try deps.readAuthV2(profile.id) {
            return (RemoteClient(profile: profile, auth: authV2, access: access), true, authV2)
        }
        if profile.protocolVersion == 2 {
            throw DesktopError("Unlock Keychain or re-enroll this v2 device.", code: "device-refused")
        }
        return (RemoteClient(profile: profile, token: try deps.readToken(profile.id), access: access), false, nil)
    }

    func finalizeRecoveredV2Profile(_ profile: HostProfile, auth: RemoteAuthV2, identity: JSON) {
        let machineID = identity["machine"]["id"].string.lowercased()
        guard let index = profiles.firstIndex(where: { $0.id == profile.id }) else { return }
        var next = profiles[index]
        var changed = false
        if next.protocolVersion != 2 { next.protocolVersion = 2; changed = true }
        if next.deviceID != auth.deviceID { next.deviceID = auth.deviceID; changed = true }
        if next.hostPublicKey != auth.hostPublicKey { next.hostPublicKey = auth.hostPublicKey; changed = true }
        if next.checkpointPublicKey != auth.checkpointPublicKey { next.checkpointPublicKey = auth.checkpointPublicKey; changed = true }
        if next.enrollmentState != "active" { next.enrollmentState = "active"; changed = true }
        if !machineID.isEmpty && next.pinnedMachineID != machineID { next.pinnedMachineID = machineID; changed = true }
        if changed {
            profiles[index] = next
            persistProfiles()
        }
    }

    func upgradeProfileToV2(
        profile: HostProfile,
        v1Client: RemoteClient,
        identity: JSON
    ) async throws -> (profile: HostProfile, client: RemoteClient, identity: JSON, credentialCheckpointKey: String?)? {
        guard identity["capabilities"]["remoteProtocolV2"].int >= 1 else { return nil }
        let machineID = identity["machine"]["id"].string.lowercased()
        let deviceID = identity["deviceId"].string.lowercased()
        guard Ed25519KeyValidation.isLowerUUID(machineID),
              Ed25519KeyValidation.isLowerUUID(deviceID) else { return nil }
        let keyPair: Ed25519KeyPairHex
        let signature: String
        let requestID = UUID().uuidString.lowercased()
        let upgraded: JSON
        do {
            keyPair = try RemoteHandshakeV2.generateDeviceKeyPair()
            signature = try RemoteHandshakeV2.signUpgradeV2(
                machineID: machineID,
                deviceID: deviceID,
                publicKey: keyPair.publicKey,
                requestID: requestID,
                privateKeySeed: keyPair.privateKeySeed
            )
            upgraded = try await deps.sendRequest(
                v1Client,
                "/devices/self/upgrade-v2",
                .object([
                    "requestId": .string(requestID),
                    "publicKey": .string(keyPair.publicKey),
                    "signature": .string(signature),
                ])
            )
        } catch {
            return nil
        }
        let upgradedDeviceID = upgraded["deviceId"].string.lowercased()
        let upgradedMachineID = upgraded["machineId"].string.lowercased()
        let hostPublicKey = upgraded["hostPublicKey"].string
        let checkpointPublicKey = upgraded["checkpointPublicKey"].string.isEmpty ? nil : upgraded["checkpointPublicKey"].string
        let auth = RemoteAuthV2(
            deviceID: upgradedDeviceID,
            privateKeySeed: keyPair.privateKeySeed,
            publicKey: keyPair.publicKey,
            hostPublicKey: hostPublicKey,
            checkpointPublicKey: checkpointPublicKey
        )
        try deps.saveAuthV2(auth, profile.id)
        var nextProfile = profile
        nextProfile.pinnedMachineID = upgradedMachineID
        nextProfile.protocolVersion = 2
        nextProfile.deviceID = upgradedDeviceID
        nextProfile.hostPublicKey = hostPublicKey
        nextProfile.checkpointPublicKey = profile.checkpointPublicKey ?? checkpointPublicKey
        nextProfile.enrollmentState = "active"
        let access = try? deps.readAccess(profile.id)
        let v2Client = RemoteClient(profile: nextProfile, auth: auth, access: access)
        do {
            let v2Identity = try await deps.fetchIdentity(v2Client)
            await deps.closeClient(v1Client)
            try? deps.removeToken(profile.id)
            if let index = profiles.firstIndex(where: { $0.id == profile.id }) {
                profiles[index] = nextProfile
                persistProfiles()
            }
            return (nextProfile, v2Client, v2Identity, checkpointPublicKey)
        } catch {
            await deps.closeClient(v2Client)
            await deps.closeClient(v1Client)
            throw error
        }
    }
}
