import Foundation
import InfiniteCore

struct DesktopAuditWitnessState: Equatable, Sendable {
    var record: WitnessRecord?
    var alarm: WitnessAlarm?
    var storageError: String?
    var verificationFailed = false
    var restorePrompt: WitnessRestorePrompt?
    var restoreNotice: WitnessRestoreNotice? { record?.restoreNotice }

    var isAlarmed: Bool { alarm != nil || record?.alarm != nil || storageError != nil || verificationFailed }
}

extension AppModel {
    var isAuditAlarmed: Bool { auditWitness?.isAlarmed == true }

    func recoverProfileKeepingAuditPin(_ profile: HostProfile, authV2: RemoteAuthV2, identity: JSON) {
        auditCredentialKey = authV2.checkpointPublicKey
        var recovered = authV2
        recovered.checkpointPublicKey = active?.checkpointPublicKey ?? authV2.checkpointPublicKey
        finalizeRecoveredV2Profile(profile, auth: recovered, identity: identity)
    }

    func retainUpgradePin(_ profile: HostProfile, credentialKey: String?) {
        auditCredentialKey = credentialKey
        if let pin = profile.checkpointPublicKey, let index = profiles.firstIndex(where: { $0.id == profile.id }) {
            profiles[index].checkpointPublicKey = pin
        }
    }

    func sessionDependencies() -> SessionModelDependencies {
        var dependencies = SessionModelDependencies.live
        let generation = connectionGeneration
        dependencies.auditStatus = { [weak self] in
            guard let self, self.connectionGeneration == generation, self.connectedProfileID == self.activeID else { return .stale }
            if self.isAuditAlarmed { return .alarmed }
            return self.initialAuditPending ? .checking : .clear
        }
        return dependencies
    }

    func resetAuditWitness() {
        auditPollTask?.cancel()
        auditPollTask = nil
        lastAuditRefreshAt = .distantPast
        initialAuditPending = true
        auditCredentialKey = nil
        publishAuditWitness(nil)
        let generation = connectionGeneration
        let key = activeID
        guard !key.isEmpty else { return }
        Task { [weak self] in
            guard let self, generation == self.connectionGeneration else { return }
            try? await self.auditQueue.run(key) {
                guard generation == self.connectionGeneration, self.auditWitness == nil else { return }
                _ = try await self.loadWitness(key, generation: generation)
            }
        }
    }

    func scheduleAuditRefresh() {
        auditPollTask?.cancel()
        auditPollTask = nil
        guard connected, displayVisible, connectedProfileID == activeID else { return }
        let generation = connectionGeneration
        let delay = min(60, max(0, 60 + lastAuditRefreshAt.timeIntervalSinceNow))
        auditPollTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard let self, self.connectionGeneration == generation, self.connected, self.displayVisible else { return }
            await self.observeAudit(nil, generation: generation)
        }
    }

    func observeAudit(_ identity: JSON?, generation: UUID) async {
        guard generation == connectionGeneration, let client, connectedProfileID == activeID else { return }
        let key = activeID
        do {
            try await auditQueue.run(key) {
                try self.checkAuditConnection(generation)
                if identity == nil && (!self.connected || !self.displayVisible) { return }
                await self.refreshWitness(identity, key: key, client: client, generation: generation)
            }
        } catch { return }
        if generation == connectionGeneration { scheduleAuditRefresh() }
    }

    private func checkAuditConnection(_ generation: UUID) throws {
        guard generation == connectionGeneration, connectedProfileID == activeID, client != nil else {
            throw CancellationError()
        }
    }

    private func loadWitness(_ key: String, generation: UUID) async throws -> WitnessRecord? {
        let loaded = await deps.loadWitness(key)
        guard generation == connectionGeneration, activeID == key else { throw CancellationError() }
        switch loaded {
        case .unreadable(let reason):
            var state = auditWitness ?? DesktopAuditWitnessState()
            state.storageError = reason
            publishAuditWitness(state)
            throw DesktopError(reason)
        case .ok(let record):
            if let known = auditWitness?.record, known.signed != record?.signed {
                var state = auditWitness ?? DesktopAuditWitnessState()
                state.storageError = "The saved audit witness changed outside this connection."
                publishAuditWitness(state)
                throw DesktopError("The saved audit witness changed.")
            }
            if auditWitness == nil, let record {
                publishAuditWitness(DesktopAuditWitnessState(record: record, alarm: record.alarm))
            }
            return record
        }
    }

    private func saveWitness(_ record: WitnessRecord, generation: UUID) async throws {
        try checkAuditConnection(generation)
        guard record.connection == activeID else { throw CancellationError() }
        do { try await deps.saveWitness(record) }
        catch {
            guard generation == connectionGeneration else { throw CancellationError() }
            var state = auditWitness ?? DesktopAuditWitnessState()
            state.storageError = "The app could not save the audit witness."
            publishAuditWitness(state)
            throw error
        }
        try checkAuditConnection(generation)
        initialAuditPending = false
        publishAuditWitness(DesktopAuditWitnessState(record: record, alarm: record.alarm))
    }

    private func refreshWitness(_ identity: JSON?, key: String, client: RemoteClient, generation: UUID) async {
        lastAuditRefreshAt = Date()
        defer { if generation == connectionGeneration { initialAuditPending = false } }
        do {
            let response: JSON
            if let identity { response = identity }
            else { response = try await deps.fetchIdentity(client) }
            try checkAuditConnection(generation)
            let stored = try await loadWitness(key, generation: generation)
            let audit = response["audit"]
            let mustVerify = stored != nil || active?.checkpointPublicKey != nil || auditCredentialKey != nil
            guard let signed = audit.object["signed"], signed != .null else {
                if mustVerify {
                    publishAuditWitness(DesktopAuditWitnessState(
                        record: stored, alarm: stored?.alarm, verificationFailed: true
                    ))
                } else if var state = auditWitness, state.verificationFailed, state.storageError == nil, state.record == nil {
                    state.verificationFailed = false
                    publishAuditWitness(state)
                }
                return
            }
            let result = try await evaluateWitnessCheckpoint(
                connection: key, stored: stored, incoming: SignedAuditCheckpoint(signed),
                role: response["role"].string, holdReasons: audit["holdReasons"].array.map(\.string),
                expectedPublicKey: active?.checkpointPublicKey ?? auditCredentialKey,
                credentialPublicKey: auditCredentialKey,
                transport: witnessTransport(client, generation: generation),
                persistRecord: { record in try await self.saveWitness(record, generation: generation) }
            )
            try checkAuditConnection(generation)
            publishAuditWitness(DesktopAuditWitnessState(
                record: result.record, alarm: result.alarm ?? result.record?.alarm, restorePrompt: result.restorePrompt
            ))
        } catch {
            guard generation == connectionGeneration else { return }
            var state = auditWitness ?? DesktopAuditWitnessState()
            state.verificationFailed = true
            publishAuditWitness(state)
        }
    }

    private func witnessTransport(_ client: RemoteClient, generation: UUID) -> WitnessTransport {
        let dependencies = deps
        return WitnessTransport(
            fetchProof: { after, limit in
                try await self.checkAuditConnection(generation)
                return try await dependencies.reconcileRequest(client, "/audit/proof?after=\(after)&limit=\(limit)")
            },
            fetchRestoreCurrent: {
                try await self.checkAuditConnection(generation)
                let response = try await dependencies.reconcileRequest(client, "/audit/restore/current")
                return response["restore"] == .null ? nil : response["restore"]
            },
            postWitness: { report in
                try await self.checkAuditConnection(generation)
                let body = try JSON.parse(JSONEncoder().encode(report))
                _ = try await dependencies.sendRequest(client, "/audit/witness", body)
            }
        )
    }

    func declareHostRestore(reason: String) async throws {
        let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        try await submitRestore(reason: trimmed.isEmpty ? "Restored from backup" : trimmed, restoreID: nil)
    }

    func acknowledgeHostRestore(restoreID: String) async throws {
        try await submitRestore(reason: nil, restoreID: restoreID)
    }

    private func submitRestore(reason: String?, restoreID: String?) async throws {
        let key = activeID
        let generation = connectionGeneration
        try await auditQueue.run(key) {
            try self.checkAuditConnection(generation)
            guard self.connected, self.isOwner, let client = self.client, let state = self.auditWitness,
                  state.storageError == nil, !state.verificationFailed else { throw DesktopError("Restore is unavailable.") }
            var body: [String: JSON] = ["requestId": .string(UUID().uuidString.lowercased())]
            if let seen = state.record?.signed { body["seen"] = seen.json }
            let path: String
            if let restoreID, let prompt = state.restorePrompt, prompt.summary["restoreId"].string == restoreID {
                path = "/audit/restore/ack"
                body["restoreId"] = .string(restoreID)
                body["confirm"] = .string("restored-from-backup")
            } else if let reason, state.alarm != nil, state.restorePrompt == nil {
                path = "/audit/restore/declare"
                body["reason"] = .string(reason)
            } else {
                throw DesktopError("The restore request changed. Check the current audit status.")
            }
            _ = try await self.deps.sendRequest(client, path, .object(body))
            try self.checkAuditConnection(generation)
            await self.refreshWitness(nil, key: key, client: client, generation: generation)
        }
        if generation == connectionGeneration { scheduleAuditRefresh() }
    }

    func dismissAuditRestoreNotice() async {
        let key = activeID
        let generation = connectionGeneration
        let notice = auditWitness?.restoreNotice
        try? await auditQueue.run(key) {
            try self.checkAuditConnection(generation)
            guard var record = self.auditWitness?.record, notice != nil, record.restoreNotice == notice,
                  !self.isAuditAlarmed, self.auditWitness?.restorePrompt == nil else { return }
            record.restoreNotice = nil
            try await self.saveWitness(record, generation: generation)
        }
    }
}
