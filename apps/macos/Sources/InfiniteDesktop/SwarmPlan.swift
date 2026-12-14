import InfiniteCore

struct SwarmPlan {
    struct Node: Identifiable {
        let id: String
        let title: String
        let status: String
        let dependsOn: [String]
        let owner: SwarmAgent?
    }

    let columns: [[Node]]
    var nodes: [Node] { columns.flatMap { $0 } }

    init(team: TeamRun, agents: [SwarmAgent]) {
        columns = team.taskColumns.filter { !$0.isEmpty }.map { column in
            column.map { task in
                let id = task["id"].string
                let memberID = task["memberId"].string
                let owner = agents.first {
                    !id.isEmpty && !memberID.isEmpty && $0.id == memberID &&
                    $0.role != "scout" && $0.assignment?["id"].string == id
                }
                return Node(id: id, title: task["title"].string, status: task["status"].string,
                            dependsOn: task["dependsOn"].array.map(\.string), owner: owner)
            }
        }
    }

    func prerequisites(for node: Node) -> [Node] {
        nodes.filter { node.dependsOn.contains($0.id) }
    }

    func dependents(of node: Node) -> [Node] {
        nodes.filter { $0.dependsOn.contains(node.id) }
    }

    var canDraw: Bool {
        guard (2...3).contains(columns.count), columns.allSatisfy({ $0.count <= 3 }),
              Set(nodes.map(\.id)).count == nodes.count else { return false }
        for (index, column) in columns.enumerated() {
            let parents = index == 0 ? [] : columns[index - 1].map(\.id)
            var lastParentRow = 0
            for task in column {
                let rows = task.dependsOn.compactMap { parents.firstIndex(of: $0) }
                guard !task.id.isEmpty, task.dependsOn.isEmpty == (index == 0),
                      rows.count == task.dependsOn.count, rows.allSatisfy({ $0 >= lastParentRow }) else { return false }
                lastParentRow = rows.max() ?? 0
            }
        }
        return true
    }
}
