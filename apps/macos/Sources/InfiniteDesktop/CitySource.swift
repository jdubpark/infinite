import SwiftUI
import InfiniteCore

@MainActor final class CitySource {
    let access: CityAccess
    let binding: CityLibraryScope
    let source: String
    let path: String
    let line: Int?

    init(access: CityAccess, binding: CityLibraryScope, brief: JSON) throws {
        self.access = access
        self.binding = binding
        source = brief["source"].string
        let parts = source.split(separator: ":", omittingEmptySubsequences: false)
        let location = String(parts.first ?? "")
        path = location == "." ? "" : location.hasSuffix("/") ? String(location.dropLast()) : location
        line = parts.count == 2 ? Int(parts[1]) : nil
        guard !source.isEmpty, access.projectID.utf8.count <= 80, CitySnapshot.validProjectID(access.projectID),
              path.isEmpty || CitySnapshot.relativePath(path, area: true) else { throw DesktopError("Check the saved repository path.") }
        _ = try LocalFiles.components(path)
    }

    func read() async throws -> CityExcerpt {
        guard access.matches(binding), let client = access.app.client else { throw DesktopError("Reconnect to this project.") }
        let result: CityExcerpt
        if path.isEmpty || source.hasSuffix("/") {
            let page = try await FileTransfer(client: client, projectID: access.projectID).list(path: path)
            let names = page.entries.prefix(200).compactMap { entry -> String? in
                guard !entry.name.hasPrefix("."), !entry.name.contains("/"), CitySnapshot.relativePath(entry.name, area: false) else { return nil }
                return entry.name + (entry.isDirectory ? "/" : "")
            }
            result = CityExcerpt(lines: names, first: 1, selected: nil, partial: page.nextCursor != nil || names.count < page.total)
        } else {
            var query = URLComponents()
            query.queryItems = [
                URLQueryItem(name: "path", value: path), URLQueryItem(name: "offset", value: "0"),
                URLQueryItem(name: "length", value: String(FileTransfer.chunkBytes))
            ]
            guard let encoded = query.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B") else {
                throw DesktopError("Check the file path.")
            }
            let data = try await client.request("/projects/\(access.projectID)/file?\(encoded)")
            result = try CityExcerpt.read(data, line: line, limit: FileTransfer.chunkBytes)
        }
        try Task.checkCancellation()
        guard access.matches(binding), try await access.scope() == binding else { throw DesktopError("The checkout changed.") }
        return result
    }
}

struct CitySourceSheet: View {
    @ObservedObject var app: AppModel
    let link: CitySource
    @Environment(\.dismiss) private var dismiss
    @State private var excerpt: CityExcerpt?
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(link.source).font(.headline).textSelection(.enabled).lineLimit(2)
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            Text(app.projectName(link.access.projectID) + " · Current checkout").foregroundStyle(.secondary)
            Divider()
            if failed {
                Text("Couldn’t preview this source. Check that the path still exists and the host can read it.")
            } else if let excerpt {
                if link.line != nil && excerpt.selected == nil {
                    Text("The linked line is outside this preview.").foregroundStyle(Palette.attention)
                } else if excerpt.partial {
                    Text("Showing part of this source.").foregroundStyle(.secondary)
                }
                if excerpt.lines.isEmpty { Text("No visible entries.").foregroundStyle(.secondary) }
                ScrollView([.horizontal, .vertical]) {
                    LazyVStack(alignment: .leading, spacing: 3) {
                        ForEach(Array(excerpt.lines.enumerated()), id: \.offset) { offset, line in
                            let row = offset + excerpt.first
                            HStack(alignment: .top) {
                                Text(String(row)).frame(width: 46, alignment: .trailing).foregroundStyle(.secondary)
                                Text(verbatim: line).textSelection(.enabled)
                            }.padding(.vertical, 2)
                                .background(row == excerpt.selected ? Palette.attention.opacity(0.21) : Color.clear)
                        }
                    }.font(.system(.callout, design: .monospaced))
                }
            } else {
                ProgressView("Reading source…")
            }
            Spacer(minLength: 0)
        }.padding(20).frame(width: 614, height: 458, alignment: .topLeading)
            .task {
                do { excerpt = try await link.read() }
                catch { failed = true }
            }
            .onChange(of: link.access.current && app.isOwner) { _, valid in if !valid { dismiss() } }
    }
}
