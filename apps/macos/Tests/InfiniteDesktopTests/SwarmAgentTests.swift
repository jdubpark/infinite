import Foundation
import XCTest
import InfiniteCore
@testable import InfiniteDesktop

final class SwarmAgentTests: XCTestCase {
    func testPlanLinksOnlyCurrentTaskOwnersAndRecordedDependencies() throws {
        let team = TeamRun(try JSON.parse(Data("""
        {
          "revision": 2,
          "tasks": [
            {"id":"start","title":"Start","status":"integrated","memberId":"prior"},
            {"id":"left","title":"First","status":"running","dependsOn":["start"],"memberId":"new"},
            {"id":"right","title":"Second","status":"pending","dependsOn":["start"]},
            {"id":"finish","title":"Finish","status":"pending","dependsOn":["left","right"]}
          ],
          "members": [
            {"revision":1,"role":"implementer","memberId":"prior","taskId":"start"},
            {"revision":2,"role":"implementer","memberId":"old","taskId":"left","status":"stopped"},
            {"revision":2,"role":"implementer","memberId":"new","taskId":"left","status":"running"},
            {"revision":2,"role":"implementer","memberId":"other","taskId":"right","status":"queued"}
          ]
        }
        """.utf8)))
        let plan = SwarmPlan(team: team, agents: SwarmAgent.roster(for: team, sessions: [:]))
        XCTAssertTrue(plan.canDraw)
        XCTAssertEqual(plan.columns.map { $0.map(\.id) }, [["start"], ["left", "right"], ["finish"]])
        XCTAssertEqual(plan.nodes.compactMap { $0.owner?.id }, ["new"])
        let task = try XCTUnwrap(plan.nodes.first { $0.id == "left" })
        XCTAssertEqual(plan.prerequisites(for: task).map(\.id), ["start"])
        XCTAssertEqual(plan.dependents(of: task).map(\.id), ["finish"])
        XCTAssertEqual(task.status, "running")
        XCTAssertEqual(task.owner?.state, .unknown)
    }

    func testIndependentAmbiguousAndCrossingPlansUseRowsWithoutLosingTasks() {
        let cases: [[[String]]] = [
            [[], [], [], []], [[], [], ["missing"], []], [[], [], ["b"], ["a"]],
            [[], ["a"], ["a", "b"], []], [["b"], ["a"], [], []]
        ]
        for edges in cases {
            let tasks = zip(["a", "b", "c", "d"], edges).map { id, parents in
                JSON.object(["id": .string(id), "dependsOn": .array(parents.map { .string($0) })])
            }
            let plan = SwarmPlan(team: TeamRun(.object(["tasks": .array(tasks)])), agents: [])
            XCTAssertFalse(plan.canDraw, "\(edges)")
            XCTAssertEqual(plan.nodes.map(\.id).sorted(), ["a", "b", "c", "d"])
        }
    }

    func testCancelledQuestionsDoNotDisplaceCurrentWork() {
        let cancelled = TeamRun(.object([
            "id": .string("cancelled"), "status": .string("cancelled"), "revision": .number(2),
            "members": .array([.object(["role": .string("project-manager"), "revision": .number(2),
                                       "sessionId": .string("absent"), "status": .string("waiting")])]),
            "decisions": .array([.object(["revision": .number(2), "question": .string("Which target?")])])
        ]))
        let working = TeamRun(.object(["id": .string("working"), "status": .string("implementing")]))
        let index = SwarmIndex(teams: [cancelled, working], sessions: [:])
        XCTAssertEqual(index.firstID, "working")
        XCTAssertTrue(index.attention.isEmpty)
        XCTAssertEqual(index.recent.first?.status, "Cancelled")
        XCTAssertEqual(index.recent.first?.active, 0)
    }

    func testScoutNeverInheritsAnImplementationTaskWithTheSameID() throws {
        let team = TeamRun(try JSON.parse(Data("""
        {
          "revision": 3,
          "tasks": [{"id": "search", "title": "Change the index", "instructions": "Edit"}],
          "discovery": {"revision": 3, "tasks": [
            {"id": "search", "title": "Inspect the index", "memberId": "reader", "instructions": "Read"}
          ]},
          "members": [
            {"memberId": "reader", "revision": 3, "role": "scout", "taskId": "search"},
            {"memberId": "other", "revision": 3, "role": "scout", "taskId": "search", "title": "Find examples"}
          ]
        }
        """.utf8)))
        let agents = SwarmAgent.roster(for: team, sessions: [:])
        XCTAssertEqual(agents.map(\.title), ["Inspect the index", "Find examples"])
        XCTAssertEqual(agents.first?.assignment?["instructions"].string, "Read")
        XCTAssertNil(agents.last?.assignment)
    }

    func testRosterProjectsCurrentMembersInHostOrderWithObservedDetails() throws {
        let team = TeamRun(try JSON.parse(Data("""
        {
          "id": "run", "revision": 2, "provider": "codex", "status": "implementing",
          "updatedAt": "2026-01-02T00:00:00.000Z",
          "tasks": [{ "id": "catalog", "title": "Index the catalog" }],
          "members": [
            { "memberId": "z", "sessionId": "worker", "role": "implementer", "revision": 2,
              "title": "implementer: catalog", "taskId": "catalog", "status": "running",
              "lastActivityAt": "2026-01-01T00:00:01.000Z", "modelProfile": { "label": "Codex 6.3 Astra" } },
            { "memberId": "prior", "sessionId": "prior-session", "role": "scout", "revision": 1,
              "title": "Prior revision", "status": "running" },
            { "memberId": "a", "sessionId": "missing", "role": "project-manager", "revision": 2,
              "title": "Plan the changes", "status": "reported", "reportedAt": "2026-01-01T00:00:04.000Z" },
            { "memberId": "l", "sessionId": "laptop", "role": "reviewer", "revision": 2,
              "title": "Review the changes", "status": "waiting" }
          ]
        }
        """.utf8)))
        let session = AgentSession(value: try JSON.parse(Data("""
        {
          "id": "worker", "status": "running", "executionLocation": "cloud",
          "attention": { "state": "working", "now": "Editing the index", "lastActivityAt": "2026-01-01T00:00:03.000Z" }
        }
        """.utf8)))
        let laptop = AgentSession(value: try JSON.parse(Data("""
        {
          "id": "laptop", "status": "running", "executionLocation": "laptop",
          "teamModelProfile": { "label": "Claude Fable" }, "attention": { "state": "idle" }
        }
        """.utf8)))
        let roster = SwarmAgent.roster(for: team, sessions: [session.id: session, laptop.id: laptop])

        XCTAssertEqual(roster.map(\.id), ["z", "a", "l"])
        XCTAssertEqual(roster.map(\.location), ["cloud", nil, "laptop"])
        XCTAssertEqual(roster.map(\.model), ["Codex 6.3 Astra", "Codex", "Claude Fable"])
        XCTAssertEqual(roster.map(\.state), [.working, .reported, .waiting])
        XCTAssertEqual(roster.map(\.session), [session, nil, laptop])
        XCTAssertEqual(roster.map(\.title), ["Index the catalog", "Plan the changes", "Review the changes"])
        XCTAssertEqual(roster.map(\.role), ["implementer", "project-manager", "reviewer"])
        XCTAssertEqual(roster.first?.activity, "Editing the index")
        XCTAssertEqual(roster.map(\.lastActivityAt), ["2026-01-01T00:00:03.000Z", "2026-01-01T00:00:04.000Z", ""])
    }

    func testRosterDistinguishesObservedRuntimeStateFromMembership() {
        let cases: [(String, String?, String?, SwarmAgent.State)] = [
            ("running", nil, nil, .unknown),
            ("waiting", nil, nil, .waiting),
            ("queued", nil, nil, .queued),
            ("unavailable", nil, nil, .fault),
            ("running", "starting", "working", .queued),
            ("running", "running", "turn-finished", .waiting),
            ("waiting", "recording-error", "working", .fault),
            ("running", "exited", "needs-you", .stopped),
            ("stopped", "running", "working", .stopped),
            ("future-status", "running", "working", .unknown),
        ]
        for (memberStatus, sessionStatus, attention, expected) in cases {
            let team = makeTeam(memberStatus: memberStatus)
            let sessions = sessionStatus.map { status in
                ["worker": AgentSession(value: .object([
                    "id": .string("worker"), "status": .string(status),
                    "attention": .object(["state": .string(attention ?? "")])
                ]))]
            } ?? [:]
            let row = SwarmAgent.roster(for: team, sessions: sessions).first
            XCTAssertEqual(row?.state, expected, "\(memberStatus), \(sessionStatus ?? "no session"), \(attention ?? "no attention")")
            XCTAssertNil(row?.location)
        }
    }

    func testInputRequestsDoNotRequireAnOpenProviderPrompt() {
        let team = makeTeam(memberStatus: "running")
        let session = AgentSession(value: .object([
            "id": .string("worker"), "status": .string("running"),
            "attention": .object(["state": .string("needs-you"), "source": .string("lifecycle"),
                                  "now": .string("Input requested in the session")])
        ]))
        let sessions = [session.id: session]
        let row = SwarmAgent.roster(for: team, sessions: sessions).first
        XCTAssertEqual(row?.state, .input)
        XCTAssertEqual(row?.activity, session.now)
        XCTAssertEqual(SwarmIndex(teams: [team], sessions: sessions).attention.first?.requests, 1)
    }

    func testRosterUsesCurrentPromptOwnershipAndLetsEscalationOverrideDelegation() {
        let session = AgentSession(value: .object([
            "id": .string("worker"), "status": .string("running"),
            "attention": .object([
                "state": .string("needs-you"), "now": .string("Respond in the session"),
                "prompt": .object(["id": .number(7), "kind": .string("permission"), "delegable": .bool(true),
                                   "title": .string("Run the integration suite?")])
            ])
        ]))
        let reviewing = permissionDecision(promptID: 7, status: "reviewing")
        let escalated = permissionDecision(promptID: 7, status: "escalated")
        let priorPrompt = permissionDecision(promptID: 6, status: "reviewing")
        let cases: [(String, [JSON], Int, SwarmAgent.State)] = [
            ("active review despite exhausted budget", [reviewing], 1, .inReview),
            ("escalation supersedes review", [reviewing, escalated], 5, .prompt),
            ("review of another prompt", [priorPrompt], 1, .prompt),
            ("eligibility alone does not mean a review started", [], 1, .prompt),
        ]
        for (reason, decisions, budget, expected) in cases {
            let team = makeTeam(memberStatus: "waiting", fields: [
                "permissions": .object(["mode": .string("coordinator"), "maxDecisions": .number(Double(budget))]),
                "lineup": .object(["coordinator": .object(["tier": .string("strong")])]),
                "permissionDecisions": .array(decisions)
            ])
            let row = SwarmAgent.roster(for: team, sessions: [session.id: session]).first
            XCTAssertEqual(row?.state, expected, reason)
            XCTAssertEqual(row?.activity == "Run the integration suite?", expected == .prompt, reason)
        }
    }

    private func permissionDecision(promptID: Double, status: String) -> JSON {
        .object(["targetSessionId": .string("worker"), "promptId": .number(promptID), "status": .string(status)])
    }

    private func makeTeam(memberStatus: String, fields: [String: JSON] = [:]) -> TeamRun {
        var value = fields
        value["revision"] = .number(1)
        value["status"] = .string("implementing")
        value["members"] = .array([.object([
            "memberId": .string("agent"), "sessionId": .string("worker"), "role": .string("implementer"),
            "revision": .number(1), "status": .string(memberStatus)
        ])])
        return TeamRun(.object(value))
    }
}
