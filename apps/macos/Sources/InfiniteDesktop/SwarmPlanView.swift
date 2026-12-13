import SwiftUI

struct SwarmPlanView: View {
    let plan: SwarmPlan
    let showsActivity: Bool
    let inspect: (String) -> Void

    var body: some View {
        if plan.canDraw {
            ViewThatFits(in: .horizontal) {
                diagram.frame(minWidth: 640, idealWidth: 640, maxWidth: .infinity)
                rows
            }
        } else {
            rows
        }
    }

    private var diagram: some View {
        HStack(alignment: .center, spacing: 32) {
            ForEach(plan.columns.indices, id: \.self) { index in
                VStack(spacing: 8) {
                    ForEach(plan.columns[index]) { node in
                        diagramNode(node)
                            .anchorPreference(key: SwarmPlanNodeBounds.self, value: .bounds) { [node.id: $0] }
                    }
                }
                .frame(minWidth: 0, maxWidth: .infinity)
            }
        }
        .backgroundPreferenceValue(SwarmPlanNodeBounds.self) { bounds in
            GeometryReader { geometry in
                Canvas { context, _ in
                    var links = Path()
                    for (left, right) in zip(plan.columns, plan.columns.dropFirst()) {
                        for task in right {
                            guard let destination = bounds[task.id] else { continue }
                            let end = geometry[destination]
                            for parent in left where task.dependsOn.contains(parent.id) {
                                guard let source = bounds[parent.id] else { continue }
                                let start = geometry[source]
                                let middle = (start.maxX + end.minX) / 2
                                links.move(to: CGPoint(x: start.maxX, y: start.midY))
                                links.addCurve(
                                    to: CGPoint(x: end.minX, y: end.midY),
                                    control1: CGPoint(x: middle, y: start.midY),
                                    control2: CGPoint(x: middle, y: end.midY)
                                )
                            }
                        }
                    }
                    context.stroke(links, with: .color(Palette.secondary.opacity(0.72)), lineWidth: 1)
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    private func diagramNode(_ node: SwarmPlan.Node) -> some View {
        let activity = workingActivity(for: node)
        let needsInput = node.owner?.state.needsInput == true
        return task(node, prerequisites: prerequisiteText(for: node), activity: activity) {
            HStack(spacing: 8) {
                SwarmTaskGlyph(node: node)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: node.title).font(.system(size: 13, weight: .medium))
                        .foregroundStyle(Palette.text).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    if activity.isEmpty || node.status != "running" {
                        Text(verbatim: node.status.capitalizedFirst).font(.system(size: 12))
                            .foregroundStyle(Palette.secondary).lineLimit(1)
                    }
                    if !activity.isEmpty {
                        Text(verbatim: activity).font(.system(size: 12)).foregroundStyle(Palette.secondary)
                            .lineLimit(1).truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .frame(minHeight: 48)
            .overlay {
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(needsInput ? Palette.attention : Palette.line, lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
    }

    private var rows: some View {
        let nodes = plan.nodes
        return LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(nodes.indices, id: \.self) { index in
                row(nodes[index])
            }
        }
    }

    private func row(_ node: SwarmPlan.Node) -> some View {
        let prerequisites = prerequisiteText(for: node)
        let activity = workingActivity(for: node)
        let detail = [activity, prerequisites].filter { !$0.isEmpty }.joined(separator: " · ")
        let title = Text(verbatim: node.title).font(.system(size: 13, weight: .medium)).foregroundStyle(Palette.text)
        let subtitle = Text(verbatim: detail).font(.system(size: 12)).foregroundStyle(Palette.secondary).lineLimit(1)
        return task(node, prerequisites: prerequisites, activity: activity) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                SwarmTaskGlyph(node: node)
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        title.lineLimit(1)
                        if !detail.isEmpty { subtitle }
                    }
                    .fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 4) {
                        title.lineLimit(2)
                        if !detail.isEmpty { subtitle }
                    }
                    .frame(minHeight: 40, alignment: .leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Text(verbatim: node.status.capitalizedFirst).font(.system(size: 12)).foregroundStyle(Palette.secondary)
                    .lineLimit(1).layoutPriority(1)
            }
            .padding(.vertical, 4)
            .frame(minHeight: 32)
        }
    }

    private func prerequisiteText(for node: SwarmPlan.Node) -> String {
        let titles = plan.prerequisites(for: node).map(\.title).filter { !$0.isEmpty }
        return titles.isEmpty ? "" : "After " + titles.joined(separator: ", ")
    }

    private func workingActivity(for node: SwarmPlan.Node) -> String {
        guard showsActivity, let owner = node.owner, owner.state == .working else { return "" }
        return owner.activity
    }

    private func task<Content: View>(
        _ node: SwarmPlan.Node, prerequisites: String, activity: String, @ViewBuilder content: () -> Content
    ) -> some View {
        let owner = node.owner
        let agentName = owner.flatMap { $0.title == node.title ? nil : $0.title } ?? ""
        let agentState = owner.map { "Agent state " + $0.state.rawValue } ?? ""
        let status = node.status.isEmpty ? "" : "Task status " + node.status
        let details = [node.title, status, agentName, agentState, activity, prerequisites].filter { !$0.isEmpty }
        return Group {
            if let owner {
                Button { inspect(owner.id) } label: {
                    content().contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            } else {
                content().accessibilityElement(children: .ignore)
            }
        }
        .help(details.joined(separator: "\n"))
        .accessibilityLabel(Text(verbatim: details.joined(separator: ", ")))
    }
}

struct SwarmTaskGlyph: View {
    let node: SwarmPlan.Node

    var body: some View {
        if let owner = node.owner, owner.state.needsInput {
            SwarmAgentGlyph(state: owner.state)
        } else {
            let icon = taskIcon(node.status)
            SwarmStatusSymbol(name: icon.name, color: icon.color)
        }
    }
}

private struct SwarmPlanNodeBounds: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] { [:] }

    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue(), uniquingKeysWith: { current, _ in current })
    }
}
