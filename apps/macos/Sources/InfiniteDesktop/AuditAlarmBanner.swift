import InfiniteCore
import SwiftUI

struct AuditAlarmBanner: View {
    @ObservedObject var app: AppModel
    let witness: DesktopAuditWitnessState
    @State private var reason = "Restored from backup"
    @State private var confirmation = ""
    @State private var declaring = false
    @State private var busy = false
    @State private var failure = ""

    private var color: Color { witness.isAlarmed ? Palette.error : Palette.attention }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: witness.isAlarmed ? "exclamationmark.shield.fill" : "clock.arrow.circlepath")
                .foregroundStyle(color)
            VStack(alignment: .leading, spacing: 5) {
                if let error = witness.storageError {
                    Text("Host audit witness storage unreadable").font(.headline)
                    Text(error)
                    Text("Halt controls remain available.")
                } else if witness.verificationFailed {
                    Text("Infinite could not verify the host audit history.").font(.headline)
                    Text("Infinite will retry while connected. Halt controls remain available.")
                } else {
                    if let alarm = witness.alarm ?? witness.record?.alarm {
                        Text("Host audit alarm").font(.headline)
                        Text("Checkpoint verification failed (\(alarm.code.rawValue)). Halt controls remain available.")
                    }
                    if let prompt = witness.restorePrompt {
                        Text("Host restore awaiting acknowledgment").font(.headline)
                        details(prompt.summary, lostRows: prompt.lostRows)
                        if app.isOwner { acknowledgeForm(prompt.summary["restoreId"].string) }
                    } else if witness.isAlarmed {
                        if app.isOwner { declareForm }
                    } else if let notice = witness.restoreNotice {
                        Text("Host restored from backup").font(.headline)
                        details(notice.summary, lostRows: notice.lostRows)
                        Button("Dismiss") { perform { await app.dismissAuditRestoreNotice() } }
                    }
                }
                if !failure.isEmpty { Text(failure).foregroundStyle(Palette.error) }
            }
            .font(.callout)
            .controlSize(.small)
            .disabled(busy || !app.connected)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(color.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(color.opacity(0.35)))
        .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 4)
        .onChange(of: witness.restorePrompt?.summary["restoreId"].string) { _, _ in
            confirmation = ""
            declaring = false
            failure = ""
        }
    }

    private func details(_ summary: JSON, lostRows: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(summary["reason"].string).lineLimit(3).textSelection(.enabled)
            Text("Declared \(summary["declaredAt"].string). The backup ends at row \(summary["base"]["seq"].int). Lost rows: \(lostRows).")
                .font(.caption)
        }
    }

    private func acknowledgeForm(_ restoreID: String) -> some View {
        VStack(alignment: .leading) {
            Text("Type restored-from-backup to confirm.").font(.caption)
            HStack {
                TextField("restored-from-backup", text: $confirmation).textFieldStyle(.roundedBorder)
                Button("Confirm restore") {
                    perform {
                        try await app.acknowledgeHostRestore(restoreID: restoreID)
                        confirmation = ""
                    }
                }
                .disabled(confirmation != "restored-from-backup")
            }
        }
    }

    @ViewBuilder private var declareForm: some View {
        if declaring {
            HStack {
                TextField("Restore reason", text: $reason).textFieldStyle(.roundedBorder)
                Button("Cancel") { declaring = false }
                Button("Declare backup restore", role: .destructive) {
                    perform {
                        try await app.declareHostRestore(reason: reason)
                        declaring = false
                    }
                }
            }
        } else {
            Button("This host was restored from a backup") { declaring = true }
        }
    }

    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        let generation = app.connectionGeneration
        busy = true
        failure = ""
        Task { @MainActor in
            defer { busy = false }
            guard app.connectionGeneration == generation else { return }
            do { try await operation() }
            catch { failure = "Could not update the restore. Check the host and try again." }
        }
    }
}
