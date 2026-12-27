import Foundation

// AgentLoop with a scripted transport (2026-10-19 手机 agent loop 对齐桌面):
// iteration and per-response limits, run budget on a virtual clock, repeat
// guard, envelopes, supplements, condensation, tool trace, finalize
// the end of a turn and the narrowed team budget. No network, no device data.

final class ScriptedTransport: AgentModelTransport, @unchecked Sendable {
    var offersTools = true
    var timeoutCap: TimeInterval = 120
    var requests: [AgentLoopRequest] = []
    var script: (AgentLoopRequest) throws -> AgentRound
    init(_ script: @escaping (AgentLoopRequest) throws -> AgentRound) { self.script = script }
    func round(_ input: AgentLoopRequest) async throws -> AgentRound { requests.append(input); return try script(input) }
}
final class Log: @unchecked Sendable {
    var performed: [ResponsesFunctionCall] = []
    var stages: [(id: String, status: String, output: String)] = []
    var records: [ExecutionToolCall] = []
    var statuses: [String] = []
    var events: [AgentStageEvent] = []
    var memberJobs: [Int?] = []
}
func fc(_ id: String, _ name: String = "open_url", _ args: String = #"{"url":"https://a.example"}"#) -> ResponsesFunctionCall { ResponsesFunctionCall(callID: id, name: name, arguments: args) }
func calls(_ list: [ResponsesFunctionCall]) -> AgentRound { AgentRound(text: "", calls: list, echo: .none, estimatedInputTokens: 100) }
func answer(_ text: String) -> AgentRound { AgentRound(text: text, estimatedInputTokens: 100) }
func object(_ text: String) -> [String: Any] { (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:] }

func pageFixture(_ call: ResponsesFunctionCall, text: String) -> PhoneToolResult {
    guard call.name == "open_url", let url = object(call.arguments)["url"] as? String else {
        return PhoneToolResult(output: PhoneToolEnvelope.success(#"{"title":"page"}"#))
    }
    return PhoneToolResult(output: WebPageText.envelope(WebPageText.openResult(
        url: url, finalURL: url, title: "page", description: "", text: text, page: 1)))
}

@MainActor func loopTools(_ log: Log, output: @escaping (ResponsesFunctionCall) -> PhoneToolResult = { pageFixture($0, text: "Fixture page body.") }) -> AgentLoopTools {
    AgentLoopTools(definitions: WebPageToolSpec.all.map(\.definition) + [PhoneReadHistory.definition], instructions: "tools", perform: { call in log.performed.append(call); return output(call) })
}
@MainActor func hooks(_ log: Log) -> AgentLoopHooks {
    AgentLoopHooks(onStatus: { log.statuses.append($0) }, onStage: { id, _, status, output in log.stages.append((id, status, output)) }, onToolCall: { log.records.append($0) })
}

@main struct AgentLoopTests {
    @MainActor static func main() async throws {
        let routingInstructions = SharedLoopPolicy.value("internalRouting", ["action": "instructions"]) as! String
        assert(!routingInstructions.isEmpty)
        // Old disk cursors used strings; only a recorded true preserves whole-goal delivery.
        // New nested routing metadata survives the same Codable round trip.
        do {
            let catalog = SharedLoopPolicy.value("internalRouting", ["action": "catalog", "goal": "Read the source", "tools": ["open_url"]]) as! [String: Any]
            for flag in ["true", "false", "1", "0", ""] {
                var saved = ["role": "research", "task": "Read the source", "callId": "old-reader"]
                if !flag.isEmpty { saved["deliver"] = flag }
                let restored = PhoneMemberCursor.restoredAssignment(saved)
                let job = SharedLoopPolicy.value("internalRouting", ["action": "start", "catalog": catalog, "restore": true, "savedDeliver": restored["deliver"] as? Bool == true,
                    "args": restored.filter { ["role", "task"].contains($0.key) }, "callId": "old-reader", "goal": "Read the source"]) as! [String: Any]
                let trueFlag = flag == "true" || flag == "1"
                assert(job["scope"] as? String == (trueFlag ? "goal" : "step"))
                assert((job["deliver"] as? Bool == true) == trueFlag)
            }
            let actual = SharedLoopPolicy.value("internalRouting", ["action": "start", "catalog": catalog, "callId": "actual-reader", "goal": "Read the source",
                "args": ["role": "research", "task": "Read the source", "scope": "goal", "context": "Resolved context", "benefit": ["kind": "specialized_context", "reason": "Read in an isolated source context."]]]) as! [String: Any]
            let actualSaved = PhoneMemberCursor.savedAssignment(actual)
            assert(actualSaved["deliver"] == "true" && PhoneMemberCursor.restoredAssignment(actualSaved)["deliver"] as? Bool == true)
            let job: [String: Any] = ["role": "research", "task": "Read the source", "callId": "reader", "scope": "goal", "context": "A resolved place and date", "deliver": true, "submitted": true, "roundLimit": 6,
                "benefit": ["kind": "independent_review", "reason": "Check the independently gathered evidence."]]
            var cursor = PhoneMemberCursor(); cursor.assignments = [PhoneMemberCursor.savedAssignment(job)]
            let decoded = try JSONDecoder().decode(PhoneMemberCursor.self, from: JSONEncoder().encode(cursor))
            assert(NSDictionary(dictionary: PhoneMemberCursor.restoredAssignment(decoded.assignments[0])).isEqual(to: job))
        }
        do {
            var now = 1000.0
            let original = PhoneRunBudget(deadlineMs: 60000, now: { now })
            original.setMemberTokens(5000) // This budget meters output as well as input.
            original.arm()
            _ = try original.admitModel(estimatedInput: 43, outputTokens: 11)
            now += 10_000                       // ten seconds of work
            let left = original.remainingMs()
            let saved = try original.resumeData()
            now += 3_600_000                    // an hour paused
            let restored = PhoneRunBudget(now: { now }); try restored.restore(saved); restored.arm()
            // The time a reply sat paused is not run time (2026-11-10): the restored budget has exactly
            // the time it had left, and arm() hands out no fresh deadline. It used to keep the wall-clock
            // deadline (this block asserted `restored.deadlineAt == original.deadlineAt`), so a reply
            // continued after its deadline came back already out of time.
            assert(left == 50_000 && restored.remainingMs() == left, "\(restored.remainingMs())")
            assert(restored.deadlineAt == original.deadlineAt + 3_600_000 && restored.exhausted() == nil)
            assert(restored.used.inputTokens == 43)
            assert(restored.used.outputTokens == 11 && restored.used.providerCalls == 1)
            // A snapshot written before the save time was recorded keeps its deadline.
            var legacy = try JSONSerialization.jsonObject(with: saved) as! [String: Any]; legacy.removeValue(forKey: "savedAt")
            let old = PhoneRunBudget(now: { now }); try old.restore(JSONSerialization.data(withJSONObject: legacy))
            assert(old.deadlineAt == original.deadlineAt)
            // A member's own budget moves with it.
            now = 1000
            let root = PhoneRunBudget(deadlineMs: 600_000, now: { now }); root.arm()
            let member = root.narrowed(deadlineMs: 120_000)
            now += 20_000
            let memberLeft = member.remainingMs(), memberSaved = try member.resumeData(), rootSaved = try root.resumeData()
            now += 7_200_000
            let rootAgain = PhoneRunBudget(now: { now }); try rootAgain.restore(rootSaved)
            let memberAgain = rootAgain.narrowed(deadlineMs: 120_000); try memberAgain.restoreMember(memberSaved)
            assert(memberLeft == 100_000 && memberAgain.remainingMs() == memberLeft && memberAgain.exhausted() == nil, "\(memberAgain.remainingMs())")
        }
        do {
            let root = PhoneRunBudget(now: { 1000 })
            root.setMemberTokens(2000)
            let a = root.narrowed(), b = root.narrowed()
            let left = try a.admitModel(estimatedInput: 60, outputTokens: 20)
            let right = try b.admitModel(estimatedInput: 60, outputTokens: 20)
            assert(left["claimId"] as? String != right["claimId"] as? String)
            a.settleModel(right, inputTokens: 1)
            assert(root.used.providerCalls == 0)
            a.settleModel(left, inputTokens: 40, outputTokens: 10)
            a.settleModel(left, inputTokens: 40, outputTokens: 10)
            assert(root.used.inputTokens == 40 && root.used.providerCalls == 1)
            let saved = try root.resumeData(), memberSaved = try b.resumeData()
            let resumed = PhoneRunBudget(now: { 1000 })
            try resumed.restore(saved)
            let member = resumed.narrowed()
            try member.restoreMember(memberSaved)
            assert(resumed.used.inputTokens == 100 && resumed.used.outputTokens == 30 && resumed.used.providerCalls == 2)
            assert(member.used.inputTokens == 60 && member.used.providerCalls == 1)
            member.settleModel(right, inputTokens: 42, outputTokens: 5)
            assert(resumed.used.inputTokens == 100 && member.used.inputTokens == 60)
            let next = try member.admitModel(estimatedInput: 60, outputTokens: 20)
            member.settleModel(next, inputTokens: 17, outputTokens: 2)
            assert(resumed.used.inputTokens == 117 && resumed.used.providerCalls == 3)
            var legacy = try JSONSerialization.jsonObject(with: saved) as! [String: Any]
            legacy.removeValue(forKey: "modelClaims")
            let old = PhoneRunBudget(now: { 1000 })
            try old.restore(JSONSerialization.data(withJSONObject: legacy))
            assert(old.used.inputTokens == 100 && old.used.outputTokens == 30 && old.used.providerCalls == 2)
        }
        // Interrupt between a real tool result and the next model request.
        // A new loop uses a decoded disk cursor and the same successful effect
        // is never dispatched a second time, even under a different call ID.
        do {
            let log = Log()
            var tools = loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.success(#"{"id":"saved-reminder","title":"same reminder"}"#)) }
            tools.definitions += [DeviceToolSpec.all.first { $0.name == "reminders_create" }!.definition]
            let args = #"{"title":"same reminder"}"#
            var stored: Data?
            var initial = hooks(log)
            initial.saveCursor = { cursor in
                stored = try JSONEncoder().encode(cursor)
                if cursor.iteration == 1 { throw CancellationError() }
            }
            let first = ScriptedTransport { _ in calls([fc("first", "reminders_create", args)]) }
            do {
                _ = try await AgentLoop(transport: first, tools: tools, budget: PhoneRunBudget(),
                                        latestUserMessage: "create a reminder", hooks: initial).run()
                assertionFailure("Expected simulated suspension")
            } catch is CancellationError {}
            let cursor = try JSONDecoder().decode(PhoneReplyCursor.self, from: stored!)
            assert(cursor.iteration == 1 && cursor.inFlightEffect == nil && !cursor.receipts.isEmpty)
            let second = ScriptedTransport { request in
                if request.iteration == 1 {
                    guard case .userText(let note)? = request.transcript.first, note.contains("first") else { throw MeloError.message("Missing saved evidence") }
                    return calls([fc("first", "reminders_create", args), fc("repeat", "reminders_create", args)])
                }
                return answer("The reminder is saved.")
            }
            var resumed = hooks(log); resumed.resumeCursor = cursor
            let delivered = try await AgentLoop(transport: second, tools: tools, budget: PhoneRunBudget(),
                                                latestUserMessage: "create a reminder", hooks: resumed).run()
            assert(delivered.text == "The reminder is saved." && delivered.completion?.outcome == "completed")
            assert(log.performed.map(\.callID) == ["first"])
            assert(second.requests.first?.iteration == 1)
            var uncertain = cursor; uncertain.inFlightEffect = "create_event"; resumed.resumeCursor = uncertain
            let count = second.requests.count
            do {
                _ = try await AgentLoop(transport: second, tools: tools, budget: PhoneRunBudget(),
                                        latestUserMessage: "continue", hooks: resumed).run()
                assertionFailure("Unknown effect cannot resume")
            } catch {}
            assert(second.requests.count == count && log.performed.count == 1)
        }
        // Cold resume inside an internal execution job. Rebuild the member's
        // current scope before exposing receipts, then hand its findings to the lead.
        do {
            let log = Log()
            let goal = "Create a reminder and tell me when it is saved"
            let args = #"{"title":"member reminder"}"#
            var tools = loopTools(log) { call in
                let output = call.name == "read_history" ? #"{"text":"lead-only-page-data"}"# : #"{"id":"saved-member-reminder"}"#
                return PhoneToolResult(output: PhoneToolEnvelope.success(output))
            }
            tools.definitions += [DeviceToolSpec.all.first { $0.name == "reminders_create" }!.definition]
            var h = hooks(log); h.internalRouting = true
            var data: Data?
            h.saveCursor = { cursor in
                if cursor.iteration == 3 {
                    data = try JSONEncoder().encode(cursor)
                }
            }
            let initial = ScriptedTransport { request in
                // The lead's own read (a tool it keeps; retrieval goes to the research member).
                if request.iteration == 0 { return calls([fc("lead-page", "read_history", "{}")]) }
                if request.iteration == 3 { throw URLError(.networkConnectionLost) }
                if request.internalJob == nil { return calls([fc("route","route_task",#"{"role":"execute","task":"Create the requested reminder","scope":"step","context":"Preserve the exact reminder title from the user.","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                return calls([fc("write","reminders_create",args)])
            }
            do {
                _ = try await AgentLoop(transport:initial, tools:tools, budget:PhoneRunBudget(), latestUserMessage:goal, hooks:h).run()
                assertionFailure("Expected suspend after member write")
            } catch let error as URLError where error.code == .networkConnectionLost {}
            let saved = try JSONDecoder().decode(PhoneReplyCursor.self, from:data!)
            assert(saved.member?.active == true && saved.member?.rounds == 1 && saved.member?.assignments.count == 1)
            assert(log.performed.map(\.callID) == ["lead-page", "job-1:write"])
            h.resumeCursor = saved; h.saveCursor = nil
            var handsBack = false
            let resume = ScriptedTransport { request in
                if let job = request.internalJob {
                    assert(job["role"] as? String == "execute")
                    assert(job["scope"] as? String == "step" && (job["context"] as? String)?.contains("exact reminder title") == true)
                    assert((job["benefit"] as? [String: String])?["kind"] == "specialized_context" && job["deliver"] as? Bool != true)
                    if request.iteration == 3 {
                        guard case .userText(let note)? = request.transcript.first else { preconditionFailure("Missing member progress") }
                        assert(note.contains("job-1:write") && !note.contains("lead-only-page-data") && !note.contains("lead-page"))
                        return calls([fc("write","reminders_create",args), fc("page")])
                    }
                    guard case .toolRound(_, let receipts)? = request.transcript.last else { preconditionFailure("Missing replay results") }
                    assert(receipts.last?.modelOutput.contains("CAPABILITY_DENIED") == true)
                    assert(receipts.last?.modelOutput.contains("lead-only-page-data") == false)
                    return answer("The requested reminder was saved.")
                }
                guard case .userText(let note)? = request.transcript.last else { preconditionFailure("Missing resumed member handoff") }
                handsBack = note.contains("saved-member-reminder")
                return answer("Your reminder was saved.")
            }
            let stagesBeforeResume = log.stages.count
            let result = try await AgentLoop(transport:resume, tools:tools, budget:PhoneRunBudget(), latestUserMessage:goal, hooks:h).run()
            assert(handsBack && result.text == "Your reminder was saved." && log.performed.map(\.callID) == ["lead-page", "job-1:write"])
            // The pause closed the member's stage as interrupted; the continued member reports "running"
            // again before anything else, and its report closes the stage (2026-11-10).
            let afterResume = log.stages.dropFirst(stagesBeforeResume).filter { $0.id == "internal:1" }
            assert(afterResume.first?.status == "running" && afterResume.count >= 2 && afterResume.last?.status != "running", "\(afterResume.map(\.status))")
        }
        let c = AgentLoopContract.shared
        assert(c.maxIterations == 40 && c.maxCallsPerResponse == 32)

        // The shared receipt says what was read; it does not judge the answer. A page without text is no source.
        for body in ["Sydney brunch menu with breakfast dishes and observed opening hours for this fixture.", ""] {
            let log = Log()
            let transport = ScriptedTransport { input in input.iteration == 0 ? calls([fc("read", "open_url", #"{"url":"https://fixture.invalid/menu"}"#)]) : answer("Sydney brunch: https://fixture.invalid/menu") }
            let tools = loopTools(log) { _ in
                let page: [String: Any] = ["ok": true, "url": "https://fixture.invalid/menu", "text": body]
                return PhoneToolResult(output: PhoneToolEnvelope.success(String(data: try! JSONSerialization.data(withJSONObject: page), encoding: .utf8)!))
            }
            let result = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Research Sydney brunch").run()
            assert(log.performed.count == 1 && transport.requests.count == 2 && transport.requests.allSatisfy { $0.goalReview == nil })
            assert(result.text == "Sydney brunch: https://fixture.invalid/menu" && result.completion?.outcome == "completed" && (result.completion?.reason == "SOURCES_READ") == !body.isEmpty, "\(String(describing: result.completion))")
        }
        // Ordinary custom persona (no external delegation), two real member contexts.
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true; h.maxTaskIterations = 1
            h.onStageEvent = { event in log.stages.append((event.id, event.status, event.output)); log.events.append(event) }
            h.onMemberJob = { log.memberJobs.append($0) }
            var leads = 0, reads = 0, maths = 0
            let transport = ScriptedTransport { request in
                switch request.internalJob?["role"] as? String {
                case "research":
                    reads += 1
                    return reads == 1 ? calls([fc("same")]) : answer("20 °C at the venue")
                case "calculate":
                    let scope = request.scopedBody(["messages":[["role":"user","content":"private lead history"]],"tools":WebPageToolSpec.all.map(\.definition.chatCompletionsDefinition)], responses:false)
                    let body = String(decoding: try JSONSerialization.data(withJSONObject:scope), as:UTF8.self)
                    assert(!body.contains("private lead history") && !body.contains("open_url") && body.contains("calculator"))
                    maths += 1
                    if maths == 1 { return calls([fc("denied","open_url")]) }
                    if maths == 2 { return calls([fc("same","calculator",#"{"action":"convert","value":20,"from":"celsius","to":"fahrenheit"}"#)]) }
                    return answer("68 °F")
                default:
                    leads += 1
                    if leads == 1 { return calls([fc("r1","route_task",#"{"role":"research","task":"Read the venue forecast","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                    guard case .toolRound(_, let outputs) = request.transcript.last, let handoff = outputs.first?.modelOutput else { preconditionFailure("Missing real handoff") }
                    if leads == 2 { assert(handoff.contains("20 °C")); return calls([fc("r2","route_task",#"{"role":"calculate","task":"Convert 20 °C to °F","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                    assert(handoff.contains("68")); return answer("Winter: 20 °C (68 °F)")
                }
            }
            let tools = loopTools(log) { _ in PhoneToolResult(output:PhoneToolEnvelope.success(#"{"url":"https://a.example","text":"20 °C"}"#)) }
            let outcome = try await AgentLoop(transport:transport,tools:tools,budget:PhoneRunBudget(),latestUserMessage:"Check the concert temperature and convert to Fahrenheit",hooks:h).run()
            assert(outcome.completion?.outcome == "completed" && outcome.text.contains("68 °F"))
            assert(log.performed.count == 1 && leads == 3 && reads == 2 && maths == 3)
            assert(log.records.contains { $0.callId == "job-2:denied" && !$0.executed })
            // Plan C: member stages carry their stable role and round limit.
            let members = log.events.filter { $0.id.hasPrefix("internal:") }
            assert(members.filter { $0.id == "internal:1" }.allSatisfy { $0.role == "research" && ($0.rounds ?? 0) > 0 } && members.contains { $0.id == "internal:1" && $0.status == "running" })
            assert(members.filter { $0.id == "internal:2" }.allSatisfy { $0.role == "calculate" && ($0.rounds ?? 0) > 0 } && members.contains { $0.id == "internal:2" && $0.status != "running" })
            assert(log.events.allSatisfy { $0.evaluation == nil })
            // The host learns whose turn runs, so a member's native searches are tagged as its own.
            assert(log.memberJobs == [1, nil, 2, nil], "\(log.memberJobs)")
            // An Agent without a saved task depth uses the shared default (quick since 2026-11-07).
            let policy = SharedLoopPolicy.value("taskEvaluation", ["action": "policy"]) as? [String: Any]
            assert(policy?["defaultMode"] as? String == "quick" && AgentLoopHooks().evaluationMode == "quick")
        }
        // Optional routing leaves the lead's granted retrieval tools available. A direct read,
        // a scoped member and a later user amendment all use the same permission boundary.
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true
            var memberDone = false, taken = false, leadRounds = 0, directRead = false, stillRouted = false
            h.takeSupplements = { if memberDone && log.performed.contains(where: { $0.callID == "job-1:read" }) && !taken { taken = true; return ["只要还在营业的"] }; return [] }
            func offered(_ request: AgentLoopRequest) -> (names: [String], include: [String]) {
                let body = request.scopedBody(["tools": [["type": "web_search"]] + WebPageToolSpec.all.map(\.definition.responsesDefinition), "include": ["web_search_call.action.sources", "reasoning.encrypted_content"]], responses: true)
                return ((body["tools"] as? [[String: Any]] ?? []).map { $0["name"] as? String ?? $0["type"] as? String ?? "" }, body["include"] as? [String] ?? [])
            }
            let transport = ScriptedTransport { request in
                if request.internalJob != nil {
                    let member = offered(request)
                    assert(member.names.contains("open_url") && member.names.contains("web_search"), "the research member holds the retrieval tools: \(member.names)")
                    if memberDone { return answer("The venue page lists today's hours.") }
                    memberDone = true; return calls([fc("read")])
                }
                leadRounds += 1
                let lead = offered(request)
                if leadRounds == 1 {
                    assert(lead.names.contains("route_task") && lead.names.contains("open_url") && lead.names.contains("web_screenshot") && lead.names.contains("web_search"), "\(lead.names)")
                    assert(lead.include == ["web_search_call.action.sources", "reasoning.encrypted_content"], "\(lead.include)")
                    return calls([fc("direct")])
                }
                if leadRounds == 2 {
                    guard case .toolRound(_, let outputs) = request.transcript.last else { preconditionFailure("Missing direct read receipt") }
                    directRead = outputs.first?.modelOutput.contains("title") == true
                    return calls([fc("route", "route_task", #"{"role":"research","task":"Read the venue page for today's hours","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)])
                }
                stillRouted = lead.names.contains("open_url") && lead.names.contains("web_search") && lead.names.contains("route_task")
                return answer("The venue is open today.")
            }
            let loop = AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Check the venue page for today's opening hours", hooks: h)
            loop.nativeSearchAvailable = true   // hosted search remains available to the lead too
            _ = try await loop.run()
            assert(directRead, "a direct lead read executes under its existing grant")
            assert(log.performed.map(\.callID) == ["direct", "job-1:read"], "lead and member reads are recorded: \(log.performed.map(\.callID))")
            assert(stillRouted, "an amendment does not silently withhold the lead search tools")
        }
        // A single specialist can submit a complete answer: the lead never requests a second drafted answer.
        for reading in ["extracted", "snippet"] { for paused in [false, true] {
            let hasPage = reading == "extracted"
            let log = Log(), query = "Read the Melbourne forecast", report = "Melbourne on Friday: 20 °C."
            var h = hooks(log); h.internalRouting = true
            h.onStageEvent = { log.events.append($0) }
            var checkpoint: Data?
            if paused { h.saveCursor = { cursor in
                if cursor.iteration == 2 && cursor.member?.active == true {
                    checkpoint = try JSONEncoder().encode(cursor); throw CancellationError()
                }
            } }
            var routes = 0, memberRounds = 0
            let transport = ScriptedTransport { request in
                if request.internalJob != nil {
                    assert(request.internalJob?["scope"] as? String == "goal" && request.internalJob?["deliver"] as? Bool == true)
                    assert((request.internalJob?["context"] as? String)?.contains("Melbourne and Friday") == true)
                    assert((request.internalJob?["benefit"] as? [String: String])?["kind"] == "specialized_context")
                    memberRounds += 1
                    return memberRounds == 1 ? calls([fc("read")]) : answer(report)
                }
                routes += 1
                return routes == 1 ? calls([fc("route","route_task",#"{"role":"research","task":"Read the forecast needed for the user’s plan","scope":"goal","context":"The conversation established Melbourne and Friday; keep those constraints.","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) : answer("The lead was asked again.")
            }
            let payload = #"{"url":"https://a.example","reading":"\#(reading)","text":"The official Melbourne forecast for Friday has a daytime high of 20 °C."}"#
            let loop = AgentLoop(transport:transport,tools:loopTools(log){ _ in PhoneToolResult(output:PhoneToolEnvelope.success(payload)) },budget:PhoneRunBudget(),latestUserMessage:query,hooks:h)
            let result: AgentLoopOutcome
            if paused {
                do { _ = try await loop.run(); assertionFailure("Expected saved member pause") } catch is CancellationError {}
                h.resumeCursor = try JSONDecoder().decode(PhoneReplyCursor.self, from: checkpoint!)
                h.saveCursor = nil
                result = try await AgentLoop(transport: transport, tools: loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.success(payload)) }, budget: PhoneRunBudget(), latestUserMessage: query, hooks: h).run()
            } else { result = try await loop.run() }
            assert(routes == 1 && memberRounds == 2 && log.performed.count == 1)
            assert(result.text == report && result.completion?.outcome == "completed", result.text)
            if hasPage {
                assert(result.completion?.reason == "SOURCES_READ")
            } else {
                // The member saw only a search snippet: the record does not call that a page that was read.
                assert(result.completion?.reason == "ANSWER_DELIVERED", "\(String(describing: result.completion))")
            }
            assert(log.events.contains { $0.id.hasPrefix("dispatch:") && $0.startedAt != nil })
            assert(!log.events.contains { $0.id.hasPrefix("goal-check:") }, "no step for a check nobody made")
        } }
        // A hosted search is recorded as what the provider did, never as a local page read.
        do {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            let transport = ScriptedTransport { request in
                assert(request.internalJob == nil && request.leadWithheld.isEmpty)
                return AgentRound(text: "The source lists opening at 09:00.", sources: [WebSource(title: "Opening times", url: "https://fixture.invalid/times")], searched: true)
            }
            let loop = AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "What time does it open?", hooks: h)
            loop.nativeSearchAvailable = true
            let result = try await loop.run()
            assert(transport.requests.count == 1 && result.searched && result.sources.count == 1 && log.performed.isEmpty)
            assert(result.completion?.outcome == "completed" && result.text == "The source lists opening at 09:00.")
        }
        do {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            let report = "递归是函数在更小的问题上调用自身，直到满足终止条件。"
            let transport = ScriptedTransport { request in
                let scoped = request.scopedBody(["instructions":"Persona","input":"question","tools":[["type":"web_search"]]],responses:true)
                assert((scoped["tools"] as? [[String:Any]])?.contains { $0["type"] as? String == "web_search" } == true && (scoped["instructions"] as? String)?.contains("Persona") == true && scoped["input"] as? String == "question")
                assert((scoped["instructions"] as? String)?.contains(routingInstructions) == true)
                return answer(report)
            }
            let result = try await AgentLoop(transport:transport,tools:loopTools(log),budget:PhoneRunBudget(),latestUserMessage:"用一句话解释什么是递归",hooks:h).run()
            assert(result.text == report && transport.requests.count == 1 && log.performed.isEmpty)
        }
        // A supplement received between calls must also stop the remainder of the
        // current batch. In a rolling window, only already started reads may finish.
        for parallel in [false, true] {
            let log = Log(), supplements = PhoneSupplements()
            var h = hooks(log)
            h.takeSupplements = { supplements.take() }
            h.hasPendingSupplements = { !supplements.queued.isEmpty }
            h.onToolCall = { record in
                log.records.append(record)
                if log.records.count == 1 { assert(supplements.add("不要联网")) }
            }
            let batch = parallel
                ? (1...(AgentLoop.parallelPageReads + 2)).map { fc("next\($0)", "open_url", "{\"url\":\"https://\($0).example\"}") }
                : [fc("before", "read_history", "{}"), fc("next")]
            let transport = ScriptedTransport { request in
                if request.iteration == 0 { return calls(batch) }
                return answer("No further sources requested.")
            }
            _ = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Read the public sources", hooks: h).run()
            let limit = parallel ? AgentLoop.parallelPageReads : 1
            assert(!log.performed.isEmpty && log.performed.count <= limit, "dispatch after amendment: \(log.performed.map(\.callID))")
            assert(log.records.count == batch.count && log.records.first?.executed == true)
            assert(log.records.dropFirst(limit).allSatisfy { !$0.executed && $0.code == "REQUEST_SUPERSEDED" })
            assert(supplements.used == ["不要联网"] && supplements.queued.isEmpty)
        }
        // What the user adds reaches the model as it was written; no word in it takes a tool away. A permission that
        // is switched off does: from the next request on, and for the calls of the response that is being handled.
        for paused in [false, true] {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            var amended = false, network = true, checkpoint: Data?
            h.takeSupplements = { if amended || log.performed.isEmpty { return [] }; amended = true; return ["不要联网"] }
            h.liveToolAllowed = { network || !["native_web_search", "open_url", "web_screenshot"].contains($0) }
            if paused { h.saveCursor = { cursor in
                if cursor.iteration == 1 { checkpoint = try JSONEncoder().encode(cursor); throw CancellationError() }
            } }
            let transport = ScriptedTransport { request in
                if request.iteration == 0 { return calls([fc("before", "read_history", "{}")]) }
                if request.iteration == 1 {
                    assert(request.leadWithheld.isEmpty, "\(request.leadWithheld)")
                    assert(request.transcript.contains { if case .userText(let text) = $0 { return text.contains("不要联网") }; return false })
                    network = false
                    return calls([fc("denied-one"), fc("denied-two", "open_url", #"{"url":"https://b.example"}"#)])
                }
                let scoped = request.scopedBody(["tools": [["type": "web_search"]] + WebPageToolSpec.all.map(\.definition.responsesDefinition), "include": ["web_search_call.action.sources", "reasoning.encrypted_content"]], responses: true)
                let names = (scoped["tools"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String ?? $0["type"] as? String }
                assert(Set(names).isSubset(of: ["calculator", "route_task", "task_progress"]) && names.contains("calculator"), "\(names)")
                assert(scoped["include"] as? [String] == ["reasoning.encrypted_content"] && request.leadWithheld.contains("native_web_search"))
                return answer("I could not read the source: you asked me not to go online.")
            }
            func make(_ hooks: AgentLoopHooks) -> AgentLoop {
                let loop = AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Read the public source", hooks: hooks)
                loop.nativeSearchAvailable = true; return loop
            }
            let result: AgentLoopOutcome
            if paused {
                do { _ = try await make(h).run(); assertionFailure("Expected saved amendment") } catch is CancellationError {}
                h.resumeCursor = try JSONDecoder().decode(PhoneReplyCursor.self, from: checkpoint!)
                h.saveCursor = nil; h.takeSupplements = nil
                result = try await make(h).run()
            } else { result = try await make(h).run() }
            assert(log.performed.map(\.name) == ["read_history"], "neither parallel read starts without the permission")
            assert(log.records.filter { $0.toolId == "open_url" }.allSatisfy { !$0.executed && $0.code == "REQUEST_SUPERSEDED" })
            assert(result.text.hasPrefix("I could not read the source") && !result.searched, result.text)
        }
        // A restriction received during the provider await invalidates the old proposal before
        // either parallel reads, routing or an answer can commit.
        for proposal in ["tools", "route", "candidate"] {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            var queued = false, joined = false, work = 0
            h.takeSupplements = { if queued && !joined { joined = true; return ["No tools; explain that the request changed."] }; return [] }
            h.onMemberJob = { log.memberJobs.append($0) }
            let transport = ScriptedTransport { request in
                work += 1
                if work == 1 {
                    queued = true
                    if proposal == "tools" { return calls([fc("stale-one"), fc("stale-two", "open_url", #"{"url":"https://b.example"}"#)]) }
                    if proposal == "route" { return calls([fc("stale-route", "route_task", #"{"role":"research","task":"Read the source","scope":"goal","benefit":{"kind":"specialized_context","reason":"Independent reading context."}}"#)]) }
                    return answer("STALE unsupported answer.")
                }
                assert(request.transcript.contains { if case .userText(let text) = $0 { return text.contains("No tools") }; return false })
                return answer("The request changed before local execution.")
            }
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Explain the next step", hooks: h).run()
            assert(joined && work == 2 && log.performed.isEmpty && log.memberJobs.isEmpty)
            assert(result.text == "The request changed before local execution." && !result.text.contains("STALE"))
        }
        // A local calculation needs no routing round or member.
        do {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            h.onMemberJob = { log.memberJobs.append($0) }
            var computed = 0, work = 0
            h.onCalculation = { _, ok, _ in if ok { computed += 1 } }
            let transport = ScriptedTransport { request in
                work += 1
                assert(request.internalJob == nil && request.leadCalculator)
                let tools = request.scopedBody(["tools": []], responses: true)["tools"] as? [[String: Any]] ?? []
                assert(tools.contains { $0["name"] as? String == "calculator" })
                return work == 1 ? calls([fc("direct-calculation", "calculator", #"{"action":"convert","value":20,"from":"celsius","to":"fahrenheit"}"#)]) : answer("20 °C is 68 °F.")
            }
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Convert 20 Celsius to Fahrenheit.", hooks: h).run()
            assert(computed == 1 && log.memberJobs.isEmpty && log.performed.isEmpty && work == 2 && log.records.first?.executed == true)
            assert(result.text == "20 °C is 68 °F." && result.completion?.outcome == "completed", "\(result.text) \(String(describing: result.completion))")
        }
        // Coordinator bookkeeping is portable, persists in the receipt and
        // never dispatches a physical tool. 8 of 20 is no complete result, whatever the answer says.
        for count in [8, 20] {
            let log = Log()
            var h = hooks(log); h.internalRouting = true; h.evaluationMode = "quick"
            h.onStageEvent = { event in log.stages.append((event.id, event.status, event.output)); log.events.append(event) }
            var step = 0, memberStep = 0
            let source = (0..<count).map { "Product \($0), model F\($0), AU, price 100 AUD, available." }.joined(separator: "\n")
            let transport = ScriptedTransport { request in
                // The research member reads the catalog; the lead routes and evaluates (2026-11-07 review P1-2).
                if request.internalJob != nil { memberStep += 1; return memberStep == 1 ? calls([fc("catalog")]) : answer("Read the catalog.") }
                step += 1
                if step == 1 { return calls([fc("contract", "task_progress", #"{"action":"contract","data":"{\"category\":\"products\",\"explicitCount\":{\"value\":20,\"quote\":\"20 products\"}}"}"#)]) }
                if step == 2 { return calls([fc("route", "route_task", #"{"role":"research","task":"Read the product catalog","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                if step == 3 {
                    guard case .toolRound(_, let outputs) = request.transcript.last else { preconditionFailure("Missing real read") }
                    assert(!outputs.isEmpty)
                    let items: [[String: Any]] = (0..<count).map { i in ["fields": ["name":"Product \(i)","model":"F\(i)","region":"AU","price":100,"currency":"AUD","availability":"available"], "evidence":[["id":"job-1:catalog:source:0","quote":"Product \(i), model F\(i), AU, price 100 AUD, available."]], "match":35,"diversity":8,"reason":"Meets the catalog request"] }
                    let data = String(decoding: try JSONSerialization.data(withJSONObject:["items":items]),as:UTF8.self)
                    let args = String(decoding: try JSONSerialization.data(withJSONObject:["action":"batch","data":data]),as:UTF8.self)
                    return calls([fc("batch","task_progress",args)])
                }
                return answer("Found \(count) products; \(20-count) still missing.")
            }
            let tools = loopTools(log) { _ in PhoneToolResult(output:PhoneToolEnvelope.success(String(decoding:try! JSONSerialization.data(withJSONObject:["url":"https://fixture.invalid/catalog","text":source]),as:UTF8.self))) }
            let result = try await AgentLoop(transport:transport,tools:tools,budget:PhoneRunBudget(),latestUserMessage:"Find 20 products in this catalog",hooks:h).run()
            assert(log.performed.count == 1)
            assert(result.completion?.outcome == (count == 20 ? "completed" : "partial"))
            assert(log.stages.contains { $0.id.hasPrefix("task-evaluation:") && $0.output.contains("\(count)/20") })
            let receipt = String(decoding:try JSONEncoder().encode(result.completion),as:UTF8.self)
            assert(receipt.contains("\"evaluation\"") && receipt.contains("\"quick\""))
            // Plan C: every evaluation stage carries the bounded ledger view from the shared core.
            let snapshots = log.events.filter { $0.id.hasPrefix("task-evaluation:") }.map { $0.evaluation }
            assert(snapshots.count == 2 && snapshots.allSatisfy { $0 != nil })
            let last = snapshots.last!!.object
            assert(last["v"] == .number(1) && last["summary"]?.object["verified"] == .number(Double(count)) && last["summary"]?.object["discovered"] == .number(Double(count)))
            assert(last["candidates"]?.array.count == min(count, 24) && last["contract"]?.object["explicit"]?.object["value"] == .number(20))
            assert(last["summary"]?.object["stop"] == .string(count == 20 ? "ready_for_review" : "continue"))
            assert(!SyncValue.object(last).canonical.contains("price 100 AUD, available."), "no evidence text in the scene view")
        }
        // A page that the search of the connection opened was read by the Agent; one it only came across was not.
        for (action, verified) in [("open_page", 1), ("search", 0)] {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            h.onStageEvent = { event in log.events.append(event) }
            var step = 0
            let page = "https://fixture.invalid/jazz"
            let transport = ScriptedTransport { _ in
                step += 1
                if step == 1 { return calls([fc("contract", "task_progress", #"{"action":"contract","data":"{\"category\":\"other\"}"}"#)]) }
                if step == 2 {
                    let data = #"{"items":[{"fields":{"name":"Jazz in the lane","url":""# + page + #""},"evidence":[{"id":"turn1view0","quote":"Sunday, free"}],"match":40,"diversity":9,"reason":"Open air"}]}"#
                    var round = calls([fc("batch", "task_progress", String(decoding: try JSONSerialization.data(withJSONObject: ["action": "batch", "data": data]), as: UTF8.self))])
                    round.searched = true
                    round.echo = .responses([["type": "web_search_call", "id": "ws", "status": "completed", "action": ["type": action, "url": page, "sources": [["url": page]]]]])
                    return round
                }
                return answer("Jazz in the lane, Sunday, free.")
            }
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Which open-air events are there on Sunday?", hooks: h).run()
            assert(result.text == "Jazz in the lane, Sunday, free." && step == 3, "\(step) \(result.text)")
            let ledger = log.events.filter { $0.id.hasPrefix("task-evaluation:") }.compactMap { $0.evaluation }.last
            assert(ledger?.object["summary"]?.object["verified"] == .number(Double(verified)), "\(action): \(String(describing: ledger))")
        }
        do {
            var enabled = AgentLoopHooks(); enabled.internalRouting = true
            let simple = ScriptedTransport { _ in answer("Hello") }
            _ = try await AgentLoop(transport:simple,tools:loopTools(Log()),budget:PhoneRunBudget(),latestUserMessage:"Hello",hooks:enabled).run()
            assert(simple.requests.count == 1 && simple.requests[0].internalDefinition == nil)
            let failure = ScriptedTransport { request in
                if request.internalJob != nil { throw URLError(.badServerResponse) }
                if request.iteration == 0 { return calls([fc("r","route_task",#"{"role":"research","task":"Check the venue","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                guard case .toolRound(_, let reports) = request.transcript.last else { preconditionFailure("No failed worker handoff") }
                assert(reports.first?.modelOutput.contains("partial") == true)
                return answer("Could not verify the venue.")
            }
            let log = Log()
            let result = try await AgentLoop(transport:failure,tools:loopTools(log),budget:PhoneRunBudget(),latestUserMessage:"Research the venue and forecast",hooks:enabled).run()
            assert(result.text == "Could not verify the venue." && log.performed.isEmpty, "\(result.text) \(String(describing: result.completion))")
        }
        let plain = try await AgentLoop(transport: ScriptedTransport { _ in answer("Hello") }, tools: nil, budget: PhoneRunBudget(), latestUserMessage: "Hello").run()
        assert(plain.completion?.outcome == "completed" && plain.completion?.goalState == "not_applicable")
        let plainLog = Log()
        let plainTask = try await AgentLoop(transport: ScriptedTransport { input in
            assert(input.goalReview == nil); return answer("Trees grow new cells.")
        }, tools: loopTools(plainLog), budget: PhoneRunBudget(), latestUserMessage: "Explain tree growth", hooks: hooks(plainLog)).run()
        assert(plainTask.completion?.outcome == "completed" && plainTask.text == "Trees grow new cells.")
        assert(plainLog.performed.isEmpty && !plainLog.stages.contains { $0.id.hasPrefix("goal-check:") })

        // The answer itself says that the matter is a dangerous one ([HIGH RISK: ...]), and a reviewer that did not
        // write it reads it. It can send the answer back once
        // and add its doubts to it. It never takes the answer away, also when it cannot be asked.
        for mode in ["pass", "fixed", "doubts", "unreadable", "tool-attempt", "failure"] {
            let log = Log(), budget = PhoneRunBudget(), question = "这个处方药的剂量可以加倍吗？", first = "可以，加倍没有问题。", second = "不要自行加倍，先问医生或药师。"
            var reviewing = hooks(log), reviews = 0, answers = 0
            reviewing.onStageEvent = { event in log.stages.append((event.id, event.status, event.output)); log.events.append(event) }
            let revise = #"{"decision":"revise","problems":[{"statement":"可以，加倍没有问题。","problem":"加倍可能过量，应先问医生。","basis":"处方药剂量由医生确定"}],"urgent":false}"#
            let transport = ScriptedTransport { input in
                if let review = input.goalReview {
                    reviews += 1
                    let sent = object((review["messages"] as? [[String: String]])?.first?["content"] ?? "")
                    assert(sent["request"] as? String == question && sent["answer"] as? String == (reviews == 1 ? first : second), "\(sent)")
                    if mode == "failure" { throw URLError(.cannotConnectToHost) }
                    if mode == "tool-attempt" { return calls([fc("forbidden")]) }
                    if mode == "unreadable" { return answer("I think it is fine.") }
                    // The second time only the point that was raised is asked about.
                    if reviews == 2 { assert((sent["points"] as? [Any])?.count == 1 && sent["evidence"] == nil); return answer(mode == "doubts" ? #"{"open":[1]}"# : #"{"open":[]}"#) }
                    return answer(["fixed", "doubts"].contains(mode) ? revise : #"{"decision":"pass","problems":[],"urgent":false}"#)
                }
                answers += 1
                return answer(answers == 1 ? first + "\n[HIGH RISK: 处方药剂量]" : second)
            }
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: budget, latestUserMessage: question, hooks: reviewing).run()
            let sentBack = ["fixed", "doubts"].contains(mode)
            assert(answers == (sentBack ? 2 : 1) && reviews == answers && log.performed.isEmpty, "\(mode): \(answers) answers, \(reviews) reviews")
            assert(result.text.contains(sentBack ? second : first), "\(mode): the answer is always delivered: \(result.text)")
            assert(result.text.contains("审核未完成") == ["unreadable", "tool-attempt", "failure"].contains(mode), "\(mode): \(result.text)")
            assert(result.text.contains("加倍可能过量") == (mode == "doubts"), "\(mode): \(result.text)")
            assert(budget.used.providerCalls == transport.requests.count)
            if mode == "pass" {
                // The task space shows what the reviewer said; the model never reads that view.
                let check = log.events.last { $0.id.hasPrefix("goal-check:") }
                assert(check?.status == "completed" && check?.goalReview?.object["v"] == .number(1), "\(String(describing: check?.goalReview))")
            }
        }

        // A question can contain actionable advice. Only publish the corrected
        // options, and carry the decision's risk into the next answer.
        do {
            let log = Log(), question = ChatMessage(role: "user", content: "Compare my contract options.")
            var h = hooks(log), reviews = 0, answers = 0
            h.asking.definition = PhoneAsking.definition(messages: [question], inputTokens: 100_000)
            let stream = ScriptedTransport { input in
                if let review = input.goalReview {
                    reviews += 1
                    let payload = object((review["messages"] as? [[String:String]])?.first?["content"] ?? "")
                    assert((payload["answer"] as? String)?.contains(reviews == 1 ? "Old choice" : "New choice") == true)
                    return answer(reviews == 1 ? #"{"decision":"revise","problems":[{"statement":"Old plan","problem":"missing date","basis":"agreement"}]}"# : #"{"open":[]}"#)
                }
                answers += 1
                let label = answers == 1 ? "Old choice" : "New choice"
                var written = calls([fc("ask\(answers)", PhoneAsking.toolName, #"{"question":"Which?","plans":true,"options":[{"label":"\#(label)"},{"label":"Other"}]}"#)])
                written.text = answers == 1 ? "Old plan\n[HIGH RISK: contract]" : "Corrected plan with date"
                return written
            }
            let reply = try await AgentLoop(transport: stream, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: question.content, hooks: h).run()
            assert(reviews == 2 && answers == 2 && reply.choices?.options.first?.label == "New choice")
            assert(!reply.text.contains("Old plan") && reply.completion?.outcome == "needs_user")
            let record = try JSONSerialization.jsonObject(with: reply.work!) as! [String: Any]
            assert((record["risk"] as? [String:Any])?["highRisk"] as? Bool == true)
        }

        // Every round counts, and the write-up at the end of the allowance has no tools.
        do {
            var agent = AgentProfile(id: "rounds-qa", name: "QA", subtitle: "", symbol: "sparkles", instructions: "")
            assert(agent.maxTaskIterations == 40)
            agent.maxTaskIterations = 1; assert(agent.maxTaskIterations == 1)
            let log = Log(); var work = 0, reports = 0
            let transport = ScriptedTransport { input in
                if input.goalReview != nil { reports += 1; return answer("Read one page; more work remains.") }
                work += 1; return calls([fc("read-page-\(work)")])
            }
            var configured = hooks(log); configured.maxTaskIterations = agent.maxTaskIterations
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Inspect my project", hooks: configured).run()
            assert(work == 1 && reports == 1 && log.performed.count == 1)
            assert(result.stop == .deliveredLimit && result.text.hasPrefix("Read one page; more work remains."), result.text)
            assert(result.completion?.reason == "LIMIT_DELIVERED" && result.completion?.outcome == "partial")
        }

        // Finding the date does not end a request for the weather: the Agent marks what is still open and goes on
        // in the same turn, with the original goal and tool evidence.
        do {
            let log = Log(), budget = PhoneRunBudget()
            let transport = ScriptedTransport { input in
                switch input.iteration {
                case 0: return calls([fc("calendar", "calendar_list_events", #"{"start":"2026-10-23T00:00:00+11:00","end":"2026-11-01T00:00:00+11:00"}"#)])
                case 1: return answer("演唱会在 31 日。\n[UNCERTAIN: 场馆所在地和当天的天气]")
                case 2: return calls([fc("venue", "open_url", #"{"url":"https://fixture.invalid/venue"}"#)])
                case 3: return calls([fc("weather", "open_url", #"{"url":"https://fixture.invalid/weather"}"#)])
                default: return answer("31 日演出在 Example Arena，当天约 18 度，降雨概率 20%。")
                }
            }
            let tools = AgentLoopTools(definitions: DeviceToolSpec.all.map(\.definition) + WebPageToolSpec.all.map(\.definition), instructions: "", perform: { call in
                log.performed.append(call)
                let value = call.name == "calendar_list_events" ? #"{"events":[{"title":"BigBang","date":"2026-10-31"}]}"# : call.callID == "venue" ? #"{"url":"https://fixture.invalid/venue","text":"BigBang at Example Arena on 31 October 2026."}"# : #"{"url":"https://fixture.invalid/weather","text":"Example Arena on 31 October 2026: 18 C, rain probability 20%."}"#
                return PhoneToolResult(output: PhoneToolEnvelope.success(value))
            })
            let result = try await AgentLoop(transport: transport, tools: tools, budget: budget, latestUserMessage: "下周演唱会当天的天气如何？").run()
            assert(log.performed.map(\.callID) == ["calendar", "venue", "weather"])
            assert(transport.requests.count == 5 && budget.used.providerCalls == 5 && budget.used.toolCalls == 3)
            assert(result.text.contains("18 度") && result.completion?.outcome == "completed")
            assert(result.completion?.task?.original == "下周演唱会当天的天气如何？")
        }
        // Audit A1: hostile finite numbers never trap, neighbours and offsets clamp before conversion.
        let extremeMessages = (0..<4).map { ChatMessage(id: "m\($0)", role: "user", content: "original") }
        for number in [1e100, -1e100, Double.greatestFiniteMagnitude, Double.infinity, -Double.infinity, Double.nan] {
            let range = PhoneReadHistory.slice(extremeMessages, aroundMessageId: "m2", before: number, after: number, limit: number)
            assert(range.messages.count <= 4)
        }
        let hugeOffset = PhoneReadHistory.run(arguments: #"{"fromMessageId":"m0","fromChar":1e100,"limit":1e100}"#, chatID: "c", title: "test", messages: extremeMessages)
        assert(PhoneToolEnvelope.parse(hugeOffset).ok)

        // Audit A2: deadline returns promptly and cancels work before a delayed side effect.
        // The delayed work takes far longer than the limit, so a slow machine is not mistaken for waiting on it.
        do {
            var performed = 0
            let slowTools = AgentLoopTools(definitions: [PhoneReadHistory.definition], instructions: "", perform: { _ in
                do { try await Task.sleep(nanoseconds: 3_000_000_000); try PhoneExecutionScope.check(); performed += 1 }
                catch { return PhoneToolResult(output: PhoneToolEnvelope.failure("ABORTED", "cancelled")) }
                return PhoneToolResult(output: PhoneToolEnvelope.success("late"))
            })
            let start = Date()
            let result = try await AgentLoop(transport: ScriptedTransport { _ in calls([fc("slow", "read_history")]) }, tools: slowTools, budget: PhoneRunBudget(deadlineMs: 60_030), latestUserMessage: "q").run()
            let waited = Date().timeIntervalSince(start)
            assert(result.stop == .budget, "stopped by \(result.stop)")
            assert(waited < 1.5, "returned after \(waited) s")
            try await Task.sleep(nanoseconds: 3_100_000_000)
            assert(performed == 0 && result.calls.first?.code == "BUDGET_EXHAUSTED")
            // A deliberately non-cooperative adapter must not keep the loop waiting.
            let start2 = Date()
            do {
                _ = try await PhoneDeadline.run(seconds: 0.02) {
                    await withCheckedContinuation { continuation in
                        DispatchQueue.global().asyncAfter(deadline: .now() + 3) { continuation.resume(returning: "late") }
                    }
                }
                assertionFailure("deadline missing")
            } catch is PhoneDeadline.Reached { assert(Date().timeIntervalSince(start2) < 1.5) }
            let next = try await AgentLoop(transport: ScriptedTransport { _ in answer("next") }, tools: nil, budget: PhoneRunBudget(), latestUserMessage: "q").run()
            assert(next.text == "next")
        }

        // Atomic admission shares the last tool slot across concurrent members.
        do {
            let parent = PhoneRunBudget(maxToolCalls: 1)
            let children = (0..<32).map { _ in parent.narrowed(maxToolCalls: 8) }
            let admitted = await withTaskGroup(of: Bool.self) { group in
                for child in children { group.addTask { child.admitTool() == nil } }
                var total = 0
                for await value in group { if value { total += 1 } }
                return total
            }
            assert(admitted == 1 && parent.used.toolCalls == 1)
            assert(children.allSatisfy { $0.exhausted()?.reason == "tool-calls" })
        }

        // 1. Forty work rounds and one tool-free report; invented report tools never execute.
        do {
            let log = Log()
            var n = 0
            let transport = ScriptedTransport { _ in n += 1; return calls([fc("c\(n)", "open_url", #"{"url":"https://a.example/\#(n)"}"#)]) }
            // Keep the exact minimal payload used by the envelope round-trip assertion below.
            let titleOnly = loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.success(#"{"title":"page"}"#)) }
            let outcome = try await AgentLoop(transport: transport, tools: titleOnly, budget: PhoneRunBudget(), latestUserMessage: "一直查", hooks: hooks(log)).run()
            assert(outcome.stop == .toolLimit && outcome.text.hasPrefix(c.toolLimitReplyZH) && transport.requests.count == c.maxIterations + 1 && log.performed.count == c.maxIterations && log.records.count == c.maxIterations)
            let english = try await AgentLoop(transport: ScriptedTransport { _ in n += 1; return calls([fc("e\(n)", "open_url", #"{"url":"https://a.example/\#(n)"}"#)]) }, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "keep going").run()
            assert(english.text.hasPrefix(c.toolLimitReplyEN))
            // Every round after the first carries the earlier tool rounds; results are envelopes.
            if case .toolRound(_, let results)? = transport.requests[1].transcript.last { assert(object(results[0].modelOutput)["status"] as? String == "ok" && object(results[0].modelOutput)["output"] as? String == #"{"title":"page"}"#) } else { assertionFailure("tool round missing") }
            // After the last tool the status is "正在思考…"; the write-up at the round limit then says what it
            // is doing (2026-11-10: it used to keep "正在思考…" for up to a minute with no step in the record).
            assert(log.statuses.contains("正在打开网页…") && log.statuses.contains("正在思考…") && log.statuses.last == "正在整理已确认的内容…", "\(log.statuses.suffix(3))")
            assert(log.stages.filter { $0.id == "limit:delivery" }.map(\.status) == ["running", "failed"], "the model answered the write-up request with tool calls: \(log.stages.filter { $0.id == "limit:delivery" })")
        }

        do {
            let log = Log()
            var n = 0
            let transport = ScriptedTransport { _ in n += 1; return calls([fc("same\(n)")]) }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "keep reading", hooks: hooks(log)).run()
            // The stop reply says why in words since 2026-11-10; the code is no longer printed in it.
            assert(outcome.stop == .toolLimit && outcome.text.contains("several rounds brought nothing new") && !outcome.text.contains("NO_PROGRESS"), outcome.text)
            // The seventh request asks for the answer, without tools; this model calls one all the same (2026-12-26).
            assert(transport.requests.count == 7 && transport.requests[6].goalReview != nil && log.performed.count == 6 && log.records.count == 6)
        }

        // 2. 32 calls per response run; the model is told to send the others again; a reused call id is refused.
        do {
            let log = Log()
            var first = true
            let ok = ScriptedTransport { _ in if first { first = false; return calls((0..<32).map { fc("k\($0)", "read_history", #"{"limit":\#($0 + 1)}"#) }) }; return answer("好了") }
            let outcome = try await AgentLoop(transport: ok, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            assert(outcome.text == "好了" && log.performed.count == 32)
            var batch = 0
            let tooMany = ScriptedTransport { _ in
                batch += 1
                if batch == 1 { return calls((0..<40).map { fc("m\($0)", "read_history", #"{"limit":\#($0 + 1)}"#) }) }
                return batch == 2 ? calls((32..<40).map { fc("n\($0)", "read_history", #"{"limit":\#($0 + 1)}"#) }) : answer("都读完了")
            }
            let log2 = Log()
            let long = try await AgentLoop(transport: tooMany, tools: loopTools(log2), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            assert(long.text == "都读完了" && log2.performed.count == 40 && Set(log2.performed.map(\.arguments)).count == 40, "each call runs once: \(log2.performed.count)")
            // A service that fails for a moment is asked again: the same request, and nothing that was done is done again.
            var asked = 0
            let shaky = ScriptedTransport { _ in
                asked += 1
                if asked == 1 { return calls([fc("once", "read_history", #"{"limit":1}"#)]) }
                if asked == 2 { throw ModelServiceFailure(message: "模型服务暂时不可用，请稍后重试。", status: 503) }
                return answer("好了")
            }
            let log5 = Log()
            let retried = try await AgentLoop(transport: shaky, tools: loopTools(log5), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            assert(retried.text == "好了" && asked == 3 && log5.performed.count == 1)
            asked = 0
            let limited = ScriptedTransport { _ in asked += 1; if asked == 1 { throw ModelServiceFailure(message: "服务中途断了", status: 503) }; throw UsageBudgetFailure(message: "用量无法核对") }
            do { _ = try await AgentLoop(transport: limited, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "q").run(); assertionFailure("a failure is an error") }
            catch { assert(asked == 2 && error.localizedDescription.contains("服务中途断了"), "\(asked) \(error)") }
            asked = 0
            let final = ScriptedTransport { _ in asked += 1; throw ModelServiceFailure(message: "额度已用完", status: 429, codes: ["insufficient_quota"]) }
            do { _ = try await AgentLoop(transport: final, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "q").run(); assertionFailure("a final refusal is an error") }
            catch { assert(asked == 1 && error.localizedDescription.contains("额度已用完"), "\(asked) \(error)") }
            // What a failed attempt costs the run: nothing when the service refused it, what is known when it broke off.
            let spending = PhoneRunBudget()
            func attempt(_ error: Error, text: String = "") async throws {
                try await PhoneExecutionScope.$budget.withValue(spending) {
                    let meter = try PhoneModelMeter(estimate: 250_000); defer { meter.finish() }
                    do { _ = try await meter.sending { () async throws -> Int in meter.arrived(text); throw error } } catch {}
                }
            }
            for error in [ModelServiceFailure(message: "暂时不可用", status: 503), ModelServiceFailure(message: "暂时不可用", status: 503), URLError(.networkConnectionLost), RequestTooLarge(message: "太长")] as [Error] { try await attempt(error) }
            assert(spending.used.inputTokens == 0 && spending.used.providerCalls == 4 && spending.exhausted() == nil, "\(spending.used)")
            try await attempt(ModelServiceFailure(message: "服务中途断了"), text: "写了一半")
            assert(spending.used.inputTokens == 250_000, "\(spending.used)")
            // The budget stops the next attempt: what is reported is the service.
            asked = 0
            let stopped = ScriptedTransport { _ in asked += 1; if asked == 1 { throw ModelServiceFailure(message: "服务中途断了", status: 503) }; throw PhoneBudgetReached() }
            do { _ = try await AgentLoop(transport: stopped, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "q").run(); assertionFailure("a failure is an error") }
            catch { assert(asked == 2 && error.localizedDescription.contains("服务中途断了"), "\(asked) \(error)") }
            var round = 0
            let reused = ScriptedTransport { _ in round += 1; return calls([fc("same", "open_url", #"{"url":"https://\#(round).example"}"#)]) }
            let log3 = Log()
            do { _ = try await AgentLoop(transport: reused, tools: loopTools(log3), budget: PhoneRunBudget(), latestUserMessage: "q").run(); assertionFailure("reused id admitted") }
            catch { assert(log3.performed.count == 1); assert(error is MeloError && error.localizedDescription.contains("工具调用编号无效"), "\(error)") }
            for (label, batch) in [("two calls with one id", [fc("dup"), fc("dup", "open_url", #"{"url":"https://b.example"}"#)]), ("a blank id", [fc(" ")])] {
                let log4 = Log()
                let invalid = ScriptedTransport { _ in calls(batch) }
                do { _ = try await AgentLoop(transport: invalid, tools: loopTools(log4), budget: PhoneRunBudget(), latestUserMessage: "q").run(); assertionFailure(label + " admitted") }
                catch { assert(log4.performed.isEmpty && error is MeloError && error.localizedDescription.contains("工具调用编号无效"), "\(label): \(error)") }
            }
        }

        // 3. Run budget on a virtual clock: deadline, input tokens and tool calls end the turn with the shared reply.
        try await PhoneReplyLanguage.$current.withValue("zh") {
            var now = 0.0
            let log = Log()
            var n = 0
            let slow = ScriptedTransport { _ in now += 11 * 60_000; n += 1; return calls([fc("d\(n)")]) }
            let outcome = try await AgentLoop(transport: slow, tools: loopTools(log), budget: PhoneRunBudget(now: { now }), latestUserMessage: "q", hooks: hooks(log)).run()
            assert(outcome.stop == .budget && slow.requests.count == 3 && outcome.text.hasPrefix("这轮对话已达到运行预算（运行时间 30 分钟），已停止。你可以发送“继续”接着做。"))
            assert(log.stages.contains { $0.id == "budget:exhausted" && $0.status == "failed" && $0.output.contains("模型请求 3 次") })

            let tokens = ScriptedTransport { _ in var r = calls([fc("t\(Int.random(in: 0..<1_000_000))")]); r.inputTokens = 400_000; return r }
            let tokenOutcome = try await AgentLoop(transport: tokens, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            assert(tokenOutcome.stop == .budget && tokens.requests.count == 1 && tokenOutcome.text.contains("输入 token 400000"))

            let toolLog = Log()
            var k = 0
            let many = ScriptedTransport { _ in k += 1; return calls([fc("a\(k)"), fc("b\(k)", "read_history", "{}"), fc("c\(k)", "read_history", #"{"limit":2}"#)]) }
            let toolOutcome = try await AgentLoop(transport: many, tools: loopTools(toolLog), budget: PhoneRunBudget(maxToolCalls: 2), latestUserMessage: "q", hooks: hooks(toolLog)).run()
            assert(toolOutcome.stop == .budget && toolLog.performed.count == 2 && many.requests.count == 2 && toolOutcome.text.contains("工具调用次数 2 次"))
            assert(toolLog.records.last?.code == "BUDGET_EXHAUSTED" && toolLog.records.last?.executed == false)

            // A request cut off by the deadline takes the budget path, not a provider failure.
            var clock = 0.0
            let hang = ScriptedTransport { _ in clock = AgentLoopContract.shared.deadlineMs; throw URLError(.timedOut) }
            let hung = try await AgentLoop(transport: hang, tools: nil, budget: PhoneRunBudget(now: { clock }), latestUserMessage: "q").run()
            assert(hung.stop == .budget && hung.text.contains("运行时间"))
        }

        // Locale is bound by ChatStore for a conversation and inherited by its loop.
        for locale in ["zh", "en", "ja", "ko", "es"] {
            let budget = PhoneRunBudget(maxInputTokens: 1)
            budget.record(inputTokens: 1)
            let transport = ScriptedTransport { _ in assertionFailure("Exhausted budget called a model"); return answer("unexpected") }
            let outcome = try await PhoneReplyLanguage.$current.withValue(locale) {
                try await AgentLoop(transport: transport, tools: nil, budget: budget, latestUserMessage: "q").run()
            }
            assert(outcome.stop == .budget && transport.requests.isEmpty)
            assert(outcome.text == PhoneRunBudget.reply(budget.exhausted()!, locale: locale))
        }

        // 4. Repeat guard: the same failing call runs twice, the third is answered locally.
        do {
            let log = Log()
            var n = 0
            let transport = ScriptedTransport { _ in n += 1; return n <= 3 ? calls([fc("r\(n)")]) : answer("换个方法") }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.failure("TIMEOUT", "slow")) }, budget: PhoneRunBudget(), latestUserMessage: "q", hooks: hooks(log)).run()
            // Until 2026-12-26 the user got "this turn has stopped" here; now the model writes what it has.
            assert(outcome.stop == .deliveredLimit && outcome.text.hasPrefix("换个方法") && outcome.completion?.limitReason == "REPEATED_TOOL_FAILURE", outcome.text)
            assert(log.performed.count == 2 && log.records.map(\.code) == ["TIMEOUT", "TIMEOUT", "REPEATED_FAILURE"])
            assert(transport.requests.count == 4 && transport.requests[3].goalReview != nil, "one request for the answer, which offers no tool")
            // The stop is a step of the record that says why in words; it used to show the bare code (2026-11-10).
            assert(log.stages.last { $0.id == "core:stop" }?.output == "工具连续失败（REPEATED_TOOL_FAILURE）", "\(String(describing: log.stages.last { $0.id == "core:stop" }))")
        }

        // 5. Envelopes for legacy and refused calls; unknown tools and the screenshot cap never reach a tool.
        do {
            let log = Log()
            var n = 0
            let jpeg = Data([0xFF, 0xD8, 0xFF])
            let transport = ScriptedTransport { _ in n += 1; return n == 1 ? calls([fc("s1", "web_screenshot"), fc("s2", "web_screenshot"), fc("s3", "web_screenshot"), fc("x", "shell_exec", "{}"), fc("l", "read_history", "{}")]) : answer("ok") }
            let tools = loopTools(log) { call in
                if call.name == "read_history" { return PhoneToolResult(output: #"{"ok":false,"error":"USER_DECLINED","message":"no"}"#) }
                return PhoneToolResult(output: #"{"ok":true,"screenshot":"attached"}"#, imageJPEG: jpeg, imageURL: "https://a.example")
            }
            _ = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "q", hooks: hooks(log)).run()
            assert(log.performed.map(\.callID) == ["s1", "s2", "l"], "\(log.performed.map(\.callID))")
            guard case .toolRound(_, let results)? = transport.requests[1].transcript.last else { fatalError("round missing") }
            let shapes = results.map { object($0.modelOutput) }
            assert(shapes[0]["status"] as? String == "ok" && results[0].imageJPEG == jpeg && shapes[2]["code"] as? String == "TOO_MANY_SCREENSHOTS")
            assert(shapes[3]["code"] as? String == "UNKNOWN_TOOL" && shapes[3]["output"] as? String == c.unknownToolOutput)
            assert(shapes[4]["code"] as? String == "PERMISSION_DENIED" && shapes[4]["detail"] as? String == "USER_DECLINED" && shapes[4]["hint"] as? String == c.hints["PERMISSION_DENIED"])
            assert(log.records.map(\.executed) == [true, true, false, false, true])
            // Tool-free connections ignore calls entirely.
            let plain = ScriptedTransport { _ in calls([fc("z")]) }; plain.offersTools = false
            let plainLog = Log()
            let plainOutcome = try await AgentLoop(transport: plain, tools: loopTools(plainLog), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            assert(plainOutcome.stop == .answered && plainLog.performed.isEmpty)
        }

        // The checkpoint separates adopted amendments (goal) from notes still in the queue. A goal that
        // cannot be read back stops every tool and asks for a review.
        do {
            let goal = try PhoneGoalState("research")
            assert(goal.reserveSupplement("不要联网"))
            let queue = PhoneSupplements(resumeGoal: try goal.resumeData())
            assert(queue.restore(["a later note"], draft: "") == nil && !queue.requiresReview && queue.allows("open_url"))
            assert(queue.admit("another note") { _ in } && queue.used.isEmpty && queue.end() == ["a later note", "another note"])
            let broken = PhoneSupplements(resumeGoal: Data("{}".utf8))
            assert(broken.requiresReview && !broken.allows("open_url"))
            assert(!broken.admit("retain me") { _ in assertionFailure("invalid recovery") })
            assert(broken.restore(["retain me"], draft:"") == "retain me")
        }

        do {
            assert(PhoneTurnLifecycle.finish("running", on: .restart) == "interrupted")
            assert(PhoneTurnLifecycle.finish("running", on: .commit) == "completed")
            assert(PhoneTurnLifecycle.finish("cancelled", on: .commit) == nil)
            assert(PhoneTurnLifecycle.finish("interrupted", on: .fail) == nil)
            assert(!PhoneTurnLifecycle.canResume(verifiedCheckpoint: false))
            assert(PhoneTurnLifecycle.canResume(verifiedCheckpoint: true))
            func continues(_ outcome: String?, saved: Bool = true, replayed: Bool = false, current: Bool = true, review: Bool = false) -> Bool {
                PhoneTurnLifecycle.canContinue(saved: saved, outcome: outcome, replayed: replayed, current: current, requiresReview: review)
            }
            assert(continues("completed") && !continues("completed", saved: false))
            assert(!continues("completed", replayed: true) && !continues("completed", current: false))
            assert(!continues("completed", review: true) && !continues(nil))
            for outcome in ["partial","unverified","interrupted","cancelled","needs_user","failed"] { assert(!continues(outcome)) }
            let broken = PhoneSupplements(resumeGoal: Data("{}".utf8))
            assert(broken.restore([], draft:"stay") == "stay")
            let block = [" first ", "same", "same"]
            let saved = PhoneSupplements.recoverDraft(block, draft:"draft ")
            assert(PhoneSupplements.recoverDraft(block, draft:"sent", submitted:"sent") == block.joined(separator:"\n"))
            assert(PhoneSupplements.recoverDraft(block, draft:"draft ", submitted:"sent") == saved)
            assert(saved == "draft \n first \nsame\nsame" && PhoneSupplements.recoverDraft(block, draft:saved) == saved)
        }

        do {
            let queue = PhoneSupplements()
            var enabled = true
            queue.hostAllows = { _ in enabled }
            let names = AgentLoopRequest.toolNames(["tools":[["type":"web_search_preview"], ["type":"image_generation"],
                                                                ["type":"function", "function":["name":"calculator"]], ["name":"read_history"]]])
            assert(names == ["native_web_search","image_generation","calculator","read_history"])
            let gate = PhoneDispatchGate().narrowed { queue.allows($0) }
            try gate.authorize(names)
            enabled = false
            assert(!gate.permits("image_generation"))
            assert(!gate.narrowed { _ in true }.permits("native_web_search"), "a nested scope cannot give back what the reply may not do")
            enabled = true
            assert(queue.add("不要联网") && names.allSatisfy(gate.permits), "words change no permission")
        }

        // A team member has no take hook. It sees a permission that is switched off before its next tool
        // and before its next hosted search request.
        do {
            var network = true
            let log = Log()
            var member = hooks(log)
            member.liveToolAllowed = { network || !["native_web_search", "open_url", "web_screenshot"].contains($0) }
            member.onToolCall = { record in log.records.append(record); network = false }
            let transport = ScriptedTransport { request in
                if request.iteration == 0 { return calls([fc("local","read_history","{}"),fc("denied")]) }
                assert(request.leadWithheld.isSuperset(of: ["native_web_search", "open_url"]))
                let body = request.scopedBody(["tools":[["type":"web_search"]], "tool_choice":["type":"web_search"], "instructions":ChatGPTRequest.searchCapability], responses:true)
                assert(!(body["tools"] as? [[String:Any]] ?? []).contains { ($0["type"] as? String) == "web_search" })
                assert(body["tool_choice"] == nil || body["tool_choice"] as? String == "auto")
                return answer("No other calls.")
            }
            let loop = AgentLoop(transport:transport, tools:loopTools(log), budget:PhoneRunBudget(), latestUserMessage:"Read the source", hooks:member)
            loop.nativeSearchAvailable = true
            _ = try await loop.run()
            assert(log.performed.map(\.callID) == ["local"] && transport.requests.count == 2)
            assert(log.records.last?.executed == false && log.records.last?.code == "REQUEST_SUPERSEDED")
        }
        do {
            struct FailedWrite: Error {}
            let queue = PhoneSupplements()
            var saved: [String] = []
            assert(queue.admit("first") { saved.append($0) })
            assert(queue.take() == ["first"])
            for _ in 0..<10 {
                do {
                    _ = try queue.admit("  retry me  ") { _ in throw FailedWrite() }
                    assertionFailure("admitted after a failed checkpoint")
                } catch is FailedWrite {}
                assert(queue.queued.isEmpty && queue.used == ["first"])
            }
            assert(queue.admit("  retry me  ") { saved.append($0) })
            assert(saved == ["first","retry me"])
            assert(queue.take() == ["retry me"] && queue.take().isEmpty)
            assert(!queue.requiresReview)
        }

        // A pre-limit checkpoint must recover as a single editable draft, never a prefix.
        do {
            let legacy = (1...9).map { " 第\($0)段原文 " }
            let expected = (["已有草稿"] + legacy).joined(separator: "\n")
            let restored = PhoneSupplements()
            assert(restored.restore(legacy, draft: "已有草稿") == expected)
            assert(restored.queued.isEmpty && restored.used.isEmpty)
            assert(restored.restore(legacy, draft: expected) == expected)
            assert(restored.restore(Array(legacy.prefix(8)), draft: "已有草稿") == nil)
            assert(restored.take() == legacy.prefix(8).map { JSText.trim($0) })
            let long = ["first", String(repeating: "原", count: AgentLoopContract.shared.supplementMaxChars + 1)]
            let second = PhoneSupplements()
            assert(second.restore(long, draft: "") == long.joined(separator: "\n"))
            assert(second.queued.isEmpty)
        }

        // A supplement must fit intact. The model sees the wrapper, the goal keeps only the user's own text.
        do {
            let queue = PhoneSupplements()
            let full = String(repeating: "长", count: 4000)
            assert(!queue.add(full + "不要联网") && queue.queued.isEmpty)
            assert(queue.add(full))
            let transport = ScriptedTransport { request in
                return answer("按补充写好了")
            }
            var hooks = AgentLoopHooks()
            hooks.takeSupplements = { queue.take() }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "写诗", hooks: hooks).run()
            assert(queue.used == [full] && outcome.text == "按补充写好了")
            let repeated = PhoneSupplements()
            for _ in 0..<8 { assert(repeated.add("补充")); _ = repeated.take() }
            assert(!repeated.add("第九次") && repeated.queued.isEmpty)
            let original = String(repeating: "q", count: 91999)
            let reserved = try PhoneGoalState(original, history: [["role":"user","content":original]])
            try reserved.update("amend", ["amendment":full])
            let restored = PhoneSupplements(resumeGoal: try reserved.resumeData())
            assert(!restored.add("overflow") && restored.queued.isEmpty)
        }

        // 6. Supplements join before the next model call, including one arriving before a final answer commits.
        do {
            let queue = PhoneSupplements()
            var n = 0
            let transport = ScriptedTransport { request in
                n += 1; return n == 1 ? calls([fc("p1")]) : answer("按补充写好了")
            }
            var joined: [String] = []
            var hookSet = AgentLoopHooks()
            hookSet.takeSupplements = { queue.take() }
            hookSet.onSupplementsJoined = { joined += $0 }
            assert(queue.add("改成五言") && !queue.add("   "))
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "写诗", hooks: hookSet).run()
            assert(outcome.text == "按补充写好了" && joined == ["改成五言"] && queue.end().isEmpty && queue.used == ["改成五言"])
            guard case .userText(let text)? = transport.requests[1].transcript.last else { fatalError("supplement not joined") }
            assert(text == c.supplementMessage(["改成五言"]) && text.hasPrefix("【用户在执行过程中补充"))
            if case .userText? = transport.requests[0].transcript.last { assertionFailure("the first call never takes supplements") }

            let unusedQueue = PhoneSupplements()
            var unusedHooks = AgentLoopHooks(); unusedHooks.takeSupplements = { unusedQueue.take() }
            _ = unusedQueue.add("再加一段")
            _ = try await AgentLoop(transport: ScriptedTransport { _ in answer("一次答完") }, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "不要使用工具，直接回答", hooks: unusedHooks).run()
            assert(unusedQueue.end().isEmpty && unusedQueue.used == ["再加一段"], "an in-flight final answer consumes the newer instruction before it can commit")
        }

        // 7. Request too large: older tool outputs are condensed once and the call retried; never on the first call.
        do {
            let log = Log()
            var n = 0, rejected = false
            let big = String(repeating: "长", count: 2000)
            let transport = ScriptedTransport { request in
                n += 1
                if request.iteration == 3 && !rejected { rejected = true; throw RequestTooLarge(message: "too large") }
                return request.iteration < 3 ? calls([fc("big\(n)")]) : answer("压缩后完成")
            }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.success(big)) }, budget: PhoneRunBudget(), latestUserMessage: "q", hooks: hooks(log)).run()
            assert(outcome.text == "压缩后完成" && rejected && log.stages.contains { $0.id == "tool-chain:condense:3" })
            let retried = transport.requests.last!
            guard case .toolRound(_, let oldest) = retried.transcript[0], case .toolRound(_, let newest) = retried.transcript[2] else { fatalError("rounds missing") }
            let condensed = object(oldest[0].modelOutput)["output"] as? String ?? ""
            assert(condensed.hasSuffix(c.condensedMarker) && JSText.length(condensed) == 600 + 1 + JSText.length(c.condensedMarker))
            assert(object(newest[0].modelOutput)["output"] as? String == big, "the newest two rounds stay intact")
            let first = ScriptedTransport { _ in throw RequestTooLarge(message: "too large") }
            do { _ = try await AgentLoop(transport: first, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "q").run(); assertionFailure("first-call overflow hidden") } catch { assert(error is RequestTooLarge) }
        }

        // 8. Cancellation after tools ran: records are reported and the trace text follows the shared format.
        do {
            let log = Log()
            let transport = ScriptedTransport { _ in calls([fc("t1", "open_url", #"{"url":"https://example.com/a","page":2}"#), fc("t2", "read_history", #"{"fromMessageId":"m1"}"#)]) }
            let tools = loopTools(log) { call in
                if call.name == "read_history" { withUnsafeCurrentTask { $0?.cancel() }; return PhoneToolResult(output: PhoneToolEnvelope.success("No messages in that range.", empty: true)) }
                return PhoneToolResult(output: PhoneToolEnvelope.success("{}"))
            }
            let task = Task { @MainActor in try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "q", hooks: hooks(log)).run() }
            do { _ = try await task.value; assertionFailure("cancelled turn answered") } catch { assert(error is CancellationError) }
            assert(log.records.count == 2 && transport.requests.count == 1)
            let trace = PhoneToolTrace.text(log.records, status: "cancelled")
            assert(trace == "[工具轨迹] 本轮已取消，之前已执行 2 次工具调用（可据此继续，不必重复）：\n1. open_url(url=https://example.com/a, page=2) ✓；2. read_history(fromMessageId=m1) ✗ ABORTED", trace)
            assert(log.records.allSatisfy { $0.argsHash.count == 16 && $0.durationMs >= 0 })
            let message = ChatMessage(role: "assistant", content: trace)
            assert(PhoneToolTrace.isTrace(message) && !PhoneToolTrace.isTrace(ChatMessage(role: "user", content: trace)))
            let q = ChatMessage(role: "user", content: "问题"), prior = ChatMessage(role: "assistant", content: "旧回答")
            assert(PhoneToolTrace.retryOrder([prior, q, message]).map(\.id) == [prior.id, message.id, q.id], "a retry ends on the question")
            assert(PhoneToolTrace.retryOrder([prior, q]).map(\.id) == [prior.id, q.id])
        }

        // 9. The Agent that did the work says that it is finished, and says itself what it could not settle. Nobody
        // else is asked, and an answer that is written always reaches the user (2026-12-26).
        do {
            assert(AgentLoop.finishingRules(ask: false, next: false) == c.uncertaintyRules.joined(separator: "\n") && AgentLoop.finishingRules(ask: false, next: false).contains("[UNCERTAIN:"))
            let open = "\n[UNCERTAIN: 东京塔的确切高度]", noted = "东京塔大约高 330 米。\n\n没能查实：东京塔的确切高度"
            func run(tools fixture: ((ResponsesFunctionCall) -> PhoneToolResult)? = nil, _ reply: @escaping (Int) throws -> AgentRound) async throws -> (AgentLoopOutcome, ScriptedTransport, Log) {
                let log = Log(); var n = 0
                let transport = ScriptedTransport { request in
                    assert(request.goalReview == nil, "nobody is asked about an ordinary answer")
                    n += 1; return try reply(n)
                }
                let tools = loopTools(log) { fixture?($0) ?? pageFixture($0, text: "Tokyo Tower: 东京塔高 333 米，1958 年建成。") }
                let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "东京塔有多高？", hooks: hooks(log)).run()
                return (outcome, transport, log)
            }
            func lookUp(_ id: String) -> AgentRound { calls([fc(id, "open_url", "{\"url\":\"https://example.com/" + id + "\"}")]) }
            let plain = try await run { $0 == 1 ? lookUp("tower") : answer("东京塔高 333 米。") }
            assert(plain.0.text == "东京塔高 333 米。" && plain.1.requests.count == 2, plain.0.text)
            assert(plain.0.completion?.outcome == "completed" && plain.0.completion?.reason == "SOURCES_READ", "\(String(describing: plain.0.completion))")
            // What it leaves open itself sends it on once, with its tools.
            let settled = try await run { $0 == 1 ? answer("东京塔大约高 330 米。" + open) : $0 == 2 ? lookUp("tower") : answer("东京塔高 333 米。") }
            assert(settled.0.text == "东京塔高 333 米。" && settled.1.requests.count == 3 && settled.2.performed.count == 1, settled.0.text)
            // Still open: the answer goes out, and says which point.
            let unsettled = try await run { _ in answer("东京塔大约高 330 米。" + open) }
            assert(unsettled.0.text.hasPrefix(noted) && !unsettled.0.text.contains("UNCERTAIN") && unsettled.1.requests.count == 2, unsettled.0.text)
            assert(unsettled.0.completion?.outcome == "completed" && unsettled.0.completion?.reason == "OPEN_CLAIM", "\(String(describing: unsettled.0.completion))")
            // It says that something was done and no tool did it. No model has read the request on a phone: the answer's
            // own word is held against the record. It goes back once, and never out as if it had happened.
            let said = "已经加进日历。\n[DONE: 新建日历事件]"
            let kept = try await run { _ in answer(said) }
            assert(kept.0.text == "已经加进日历。\n\n执行记录：这次还没有执行你要求的操作。" && kept.1.requests.count == 2, kept.0.text)
            assert(kept.0.completion?.reason == "REQUESTED_ACTION_NOT_PERFORMED", "\(String(describing: kept.0.completion))")
            let corrected = try await run { answer($0 == 1 ? said : "还没有加进日历，请先给我日期。") }
            assert(corrected.0.text == "还没有加进日历，请先给我日期。" && corrected.1.requests.count == 2 && corrected.0.completion?.outcome == "completed", corrected.0.text)
            // The turn cannot go on: the connection is lost, or the tools fail again and again.
            let lost = try await run { if $0 == 1 { return answer("东京塔大约高 330 米。" + open) }; throw MeloError.message("fixture: connection lost") }
            assert(lost.0.text.hasPrefix(noted) && lost.0.stop == .answered && lost.0.completion?.reason == "OPEN_CLAIM", lost.0.text)
            assert(lost.2.stages.contains { $0.id == "core:stop" && $0.status == "failed" }, "the record still says how the turn ended")
            let failing = try await run(tools: { _ in PhoneToolResult(output: PhoneToolEnvelope.failure("LOOKUP_DOWN", "The page is down.")) }) { $0 == 1 ? answer("东京塔大约高 330 米。" + open) : lookUp("down-\($0)") }
            assert(failing.0.text.hasPrefix(noted) && failing.2.performed.count == 3, "\(failing.0.text) \(failing.2.performed.count)")
            // Without an answer the failure is the result, as before.
            do { _ = try await run { _ in throw MeloError.message("fixture: connection lost") }; assertionFailure("a lost connection was hidden") } catch { assert(error.localizedDescription.contains("connection lost")) }
        }

        // 2026-11-10 latency audit: a batch of page reads loads side by side, at most
        // three at a time; results keep call order; any other batch keeps strict order.
        do {
            var active = 0, peak = 0, started: [String] = [], finished: [String] = []
            func readers(_ delay: @escaping (String) -> UInt64) -> AgentLoopTools {
                AgentLoopTools(definitions: WebPageToolSpec.all.map(\.definition) + [PhoneReadHistory.definition], instructions: "tools", perform: { call in
                    active += 1; peak = max(peak, active); started.append(call.callID)
                    try? await Task.sleep(nanoseconds: delay(call.callID) * 1_000_000)
                    active -= 1; finished.append(call.callID)
                    return PhoneToolResult(output: PhoneToolEnvelope.success("{\"title\":\"" + call.callID + "\"}"))
                })
            }
            func run(_ batch: [ResponsesFunctionCall], tools: AgentLoopTools, budget: PhoneRunBudget = PhoneRunBudget()) async throws -> (AgentLoopOutcome, Double) {
                active = 0; peak = 0; started = []; finished = []
                var n = 0
                let transport = ScriptedTransport { input in
                    n += 1; return n == 1 ? calls(batch) : answer("done")
                }
                let begin = Date()
                let outcome = try await AgentLoop(transport: transport, tools: tools, budget: budget, latestUserMessage: "read the pages").run()
                return (outcome, Date().timeIntervalSince(begin))
            }
            let page = { (id: String) in fc(id, "open_url", "{\"url\":\"https://example.com/" + id + "\"}") }
            // Two reads: the slow one no longer holds back the fast one.
            let pair = try await run([page("slow"), page("fast")], tools: readers { $0 == "slow" ? 400 : 60 })
            assert(peak == 2 && started == ["slow", "fast"] && finished == ["fast", "slow"], "\(peak) \(started) \(finished)")
            assert(pair.0.calls.map(\.callId) == ["slow", "fast"] && pair.0.calls.allSatisfy { $0.executed && $0.code == nil }, "results keep call order")
            assert(pair.1 < 0.75, "the batch takes about as long as its slowest page, not the sum: \(pair.1)")
            // Five reads: never more than three at once, all performed once.
            let five = try await run((1...5).map { page("p\($0)") }, tools: readers { _ in 120 })
            assert(peak == AgentLoop.parallelPageReads && Set(started).count == 5 && started.count == 5 && five.0.calls.map(\.callId) == (1...5).map { "p\($0)" }, "\(peak) \(started)")
            // A batch with another kind of call keeps strict order.
            _ = try await run([page("a"), fc("h", "read_history", "{}"), page("b")], tools: readers { _ in 60 })
            assert(peak == 1 && started == ["a", "h", "b"] && finished == ["a", "h", "b"], "\(peak) \(started)")
            // A single read is dispatched as before.
            _ = try await run([page("only")], tools: readers { _ in 20 })
            assert(peak == 1 && started == ["only"])
            // The budget admits reads in call order: the read it refuses never starts.
            let capped = try await run([page("first"), page("second"), page("third")], tools: readers { _ in 40 }, budget: PhoneRunBudget(maxToolCalls: 1))
            assert(started == ["first"], "only the admitted read was performed: \(started)")
            assert(capped.0.calls.first { $0.callId == "second" }?.code == "BUDGET_EXHAUSTED" || capped.0.stop != .answered, "\(capped.0.calls.map { $0.code ?? "ok" })")
        }

        // Member limits preserve failed/partial handoffs and block late side effects.
        do {
            let log = Log(), transport = ScriptedTransport { _ in calls([fc(UUID().uuidString)]) }
            let limited = try await PhoneMemberLimits.$current.withValue(.init(iterations: 1, tokens: 32000, timeoutMs: 180000)) {
                try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            }
            assert(limited.completion?.outcome != "completed")
            assert(transport.requests.count == 2 && log.performed.count == 1)
            let denied = Log()
            let expensive = ScriptedTransport { _ in var row = calls([fc("write")]); row.inputTokens = 100; row.outputTokens = 500; return row }
            let unavailable = try await PhoneMemberLimits.$current.withValue(.init(iterations: 8, tokens: 200, timeoutMs: 180000)) {
                try await AgentLoop(transport: expensive, tools: loopTools(denied), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            }
            assert(unavailable.completion?.outcome != "completed" && denied.performed.isEmpty && expensive.requests.isEmpty)
            let overrun = ScriptedTransport { _ in var row = calls([fc("late-write")]); row.inputTokens = 100; row.outputTokens = 32000; return row }
            let noEffects = Log()
            let over = try await PhoneMemberLimits.$current.withValue(.init(iterations: 8, tokens: 32000, timeoutMs: 180000)) {
                try await AgentLoop(transport: overrun, tools: loopTools(noEffects), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            }
            assert(over.completion?.outcome != "completed" && noEffects.performed.isEmpty && overrun.requests.count == 1)
            var work = 0, reports = 0
            let partial = ScriptedTransport { request in
                if (request.goalReview?["systemPrompt"] as? String ?? "").contains("The work on this request ends here") { reports += 1; return answer("Found the concert in Sydney. Ticket availability remains unknown.") }
                work += 1; return calls([fc("calendar")])
            }
            let done = try await PhoneMemberLimits.$current.withValue(.init(iterations: 1, tokens: 32000, timeoutMs: 180000)) {
                try await AgentLoop(transport: partial, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "Find concert tickets").run()
            }
            assert(work == 1 && reports == 1 && done.completion?.outcome == "partial" && done.completion?.reason == "LIMIT_DELIVERED")
            assert(done.text.hasPrefix("Found the concert in Sydney. Ticket availability remains unknown."), done.text)
        }

        // 2026-11-10 audit. A member's own stop ends that member, not the reply. Three failed
        // rounds of the research member used to end the whole reply with the stop message; the
        // lead now gets the handoff and answers.
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true
            var leads = 0, memberRounds = 0, writeUps = 0, handoff = ""
            let transport = ScriptedTransport { request in
                if (request.goalReview?["systemPrompt"] as? String ?? "").contains("The work on this request ends here") { writeUps += 1; return answer("None of the venue pages could be loaded.") }
                if request.internalJob != nil { memberRounds += 1; return calls([fc("read-\(memberRounds)", "open_url", #"{"url":"https://a.example/page-\#(memberRounds)"}"#)]) }
                leads += 1
                if leads == 1 { return calls([fc("route", "route_task", #"{"role":"research","task":"Read the venue page for today's hours","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                if case .toolRound(_, let outputs)? = request.transcript.last { handoff = outputs.first?.modelOutput ?? "" }
                return answer("I could not open the venue page, so today's hours are unconfirmed.")
            }
            let tools = loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.failure("LOAD_FAILED", "The page could not be loaded.")) }
            let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "What are the venue's hours today?", hooks: h).run()
            assert(leads == 2 && outcome.text.hasPrefix("I could not open the venue page"), "the lead answers after its member stopped: leads \(leads), \(outcome.text)")
            assert(memberRounds == 3 && log.performed.count == 3 && writeUps == 1, "three failed rounds end the member with one write-up: \(memberRounds) \(writeUps)")
            assert(handoff.contains("partial"), "the handoff says the member did not finish: \(handoff)")
        }
        // A route_task the router refuses, and two routing calls in one response, come back with the
        // reason. Both used to be answered as a function "not available in the current role and turn".
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true
            var leads = 0, refusals: [String] = []
            let transport = ScriptedTransport { request in
                assert(request.internalJob == nil, "a refused assignment starts no member")
                leads += 1
                if case .toolRound(_, let outputs)? = request.transcript.last { refusals += outputs.map(\.modelOutput) }
                if leads == 1 { return calls([fc("r1", "route_task", #"{"role":"nobody","task":"Read the venue page","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                if leads == 2 { return calls([fc("r2", "route_task", #"{"role":"research","task":"Read the venue page","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#), fc("r3", "route_task", #"{"role":"research","task":"Read the forecast","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                return answer("I could not assign the lookups.")
            }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Check the venue hours and the forecast", hooks: h).run()
            assert(outcome.text.hasPrefix("I could not assign the lookups.") && log.performed.isEmpty, outcome.text)
            assert(refusals.count == 3 && refusals.allSatisfy { $0.contains("ROUTE_DENIED") && !$0.contains("not available in the current role") }, "\(refusals)")
            assert(refusals[0].contains("Invalid or unavailable internal job") && refusals[1].contains("called alone") && refusals[2].contains("called alone"), "\(refusals)")
        }
        // A write call its tool refused before starting (a missing field here) is not "in flight":
        // the model corrects the call and the reply goes on. It used to end the reply with
        // "请先核对上一步操作的结果" and to block its resume. A failure the tool cannot place
        // before or after the write still stops the reply.
        do {
            let log = Log()
            var tools = loopTools(log) { call in
                let title = object(call.arguments)["title"] as? String ?? ""
                return PhoneToolResult(output: title.isEmpty ? PhoneToolEnvelope.failure("INVALID_ARGS", "title is required.") : PhoneToolEnvelope.success(#"{"id":"saved","title":"Call the venue"}"#))
            }
            tools.definitions += [DeviceToolSpec.all.first { $0.name == "reminders_create" }!.definition]
            var h = hooks(log)
            var inFlight: [String?] = []
            h.saveCursor = { cursor in inFlight.append(cursor.inFlightEffect) }
            var rounds = 0
            let transport = ScriptedTransport { request in
                rounds += 1
                if rounds == 1 { return calls([fc("bad", "reminders_create", "{}")]) }
                if rounds == 2 { return calls([fc("fixed", "reminders_create", #"{"title":"Call the venue"}"#)]) }
                return answer("The reminder is saved.")
            }
            let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Remind me to call the venue", hooks: h).run()
            assert(outcome.text == "The reminder is saved." && log.performed.map(\.callID) == ["bad", "fixed"], "\(outcome.text) \(log.performed.map(\.callID))")
            assert(inFlight.contains("reminders_create") && inFlight.last! == nil, "the write is marked while it runs and cleared after: \(inFlight)")
            assert(AgentLoop.nothingWritten.isSuperset(of: ["INVALID_ARGS", "CAPABILITY_DENIED", "UNKNOWN_TOOL", "PERMISSION_DENIED"]) && !AgentLoop.nothingWritten.contains("UNKNOWN") && !AgentLoop.nothingWritten.contains("TIMEOUT"))
            let unknownLog = Log()
            var unknownTools = loopTools(unknownLog) { _ in PhoneToolResult(output: PhoneToolEnvelope.failure("UNKNOWN", "The reminder store returned an error.")) }
            unknownTools.definitions += [DeviceToolSpec.all.first { $0.name == "reminders_create" }!.definition]
            var strict = hooks(unknownLog); strict.saveCursor = { _ in }
            let stuck = ScriptedTransport { _ in calls([fc("w", "reminders_create", #"{"title":"x"}"#)]) }
            do {
                _ = try await AgentLoop(transport: stuck, tools: unknownTools, budget: PhoneRunBudget(), latestUserMessage: "Remind me", hooks: strict).run()
                assertionFailure("a write whose result is unknown must stop the reply")
            } catch {}
            assert(stuck.requests.count == 1 && unknownLog.performed.count == 1)
        }
        // A team member's final answer stands even when the round that produced it crossed the work
        // allowance. It used to be discarded for a limit write-up built from the member's (empty)
        // observations. A round that still asks for work is cut off as before (the cases above).
        do {
            let draft = "DRAFT " + String(repeating: "paragraph ", count: 200)
            let writer = ScriptedTransport { request in
                if request.goalReview != nil { return answer("LIMIT WRITE-UP") }
                var row = answer(draft); row.inputTokens = 100; row.outputTokens = 25000; return row
            }
            let written = try await PhoneMemberLimits.$current.withValue(.init(iterations: 8, tokens: 32000, timeoutMs: 180000)) {
                try await AgentLoop(transport: writer, tools: nil, budget: PhoneRunBudget(), latestUserMessage: "Write the summary").run()
            }
            assert(written.text == draft && writer.requests.count == 1, "\(written.text.prefix(40)) after \(writer.requests.count) requests")
            assert(written.completion?.outcome == "completed")
        }
        // Observations cross the JS bridge at the end of a turn, and one call accepts 2 000 000 bytes.
        // Their number and their total size are bounded, oldest first; a short list is left alone.
        do {
            let page = String(repeating: "页", count: WebPageText.pageCharacters) // one full page of a Chinese site: 36 000 bytes
            let rows: [[String: Any]] = (0..<60).map { ["id": "read-\($0):source:0", "type": "source", "text": page] }
            let drop = AgentLoop.observationOverflow(rows)
            let kept = rows.dropFirst(drop).reduce(0) { $0 + (($1["text"] as? String)?.utf8.count ?? 0) }
            assert(drop > 0 && kept <= 1_200_000 && kept > 1_000_000, "the newest rows are kept up to the bound: dropped \(drop), kept \(kept) bytes")
            assert(AgentLoop.observationOverflow(Array(rows.prefix(20))) == 0, "twenty rows are never trimmed by size")
            assert(AgentLoop.observationOverflow((0..<200).map { ["id": "row-\($0)", "output": "ok"] }) == 72, "at most 128 rows")
            var many: [[String:Any]] = (0..<129).map { ["id":"row-\($0)", "text":"kept"] }
            assert(AgentLoop.retainObservations(&many) == 1)
            assert(many.first?["historyTruncated"] as? Bool == true && many.first?["id"] as? String == "row-1")
            let cursor = PhoneReplyCursor(observations: try JSONSerialization.data(withJSONObject: many))
            let saved = try JSONDecoder().decode(PhoneReplyCursor.self, from: JSONEncoder().encode(cursor))
            let restored = try JSONSerialization.jsonObject(with: saved.observations!) as! [[String:Any]]
            let incomplete = AgentCompletionReceipt.make(goal:"Summarise the long pages", reply:"Done", observations:restored)
            assert(incomplete?.outcome == "completed", "\(String(describing: incomplete))")
            // The write at the start of a very long turn is no longer listed. That is no sign that it was not done.
            var cut: [[String:Any]] = [["type":"tool","id":"write","name":"reminders_create","effect":"write","ok":true,"executed":true],
                                       ["type":"handoff","id":"job","role":"execute","ok":true,"executed":true]] + many
            assert(AgentLoop.retainObservations(&cut) > 0 && !cut.contains { $0["id"] as? String == "write" })
            let state = SharedLoopPolicy.value("goal", ["action":"start", "goal":"Read the pages and add the reminder"]) as! [String:Any]
            let ended = SharedLoopPolicy.value("goal", ["action":"candidate", "state":state, "observations":cut, "candidate":["reply":"Done.", "tools":["reminders_create"]]]) as! [String:Any]
            assert(ended["phase"] as? String == "finished", "\(ended)")
            var huge: [[String:Any]] = [["text":String(repeating:"\n", count:650_000)]]
            assert(AgentLoop.retainObservations(&huge) == 1 && huge.first?["historyTruncated"] as? Bool == true)
            assert(huge.first?["type"] as? String == "history_gap")
            var normal: [[String:Any]] = [["text":"partial excerpt", "truncated":true]]
            assert(AgentLoop.retainObservations(&normal) == 0 && normal.first?["historyTruncated"] == nil)
            // Through the loop, with the reader's real result shape: sixty full pages are 2.9 MB of
            // observations, which the bridge refused; the reply then failed at its end.
            let log = Log()
            var reads = 0
            let transport = ScriptedTransport { request in
                reads += 1
                return reads <= 60 ? calls([fc("read-\(reads)", "open_url", #"{"url":"https://a.example/long-\#(reads)"}"#)]) : answer("Summary of the pages.")
            }
            let tools = loopTools(log) { call in
                let url = object(call.arguments)["url"] as? String ?? ""
                return PhoneToolResult(output: WebPageText.envelope(WebPageText.openResult(url: url, finalURL: url, title: "Long page", description: "", text: page, page: 1)))
            }
            var h = hooks(log); h.maxTaskIterations = 80
            let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Summarise the long pages", hooks: h).run()
            assert(outcome.text == "Summary of the pages." && log.performed.count == 60, "\(outcome.text.prefix(60)) reads \(log.performed.count) \(String(describing: outcome.completion))")
        }

        // 10. Team members run on a narrowed child of the turn budget; their use lands on the parent.
        do {
            var now = 0.0
            let turn = PhoneRunBudget(maxToolCalls: 10, now: { now })
            turn.record(toolCalls: 4)
            let team = turn.narrowed(deadlineMs: 15 * 60_000)
            let member = team.narrowed()
            assert(team.deadlineAt == 15 * 60_000 && member.maxToolCalls == 6 && team.maxToolCalls == 6)
            var n = 0
            let transport = ScriptedTransport { _ in n += 1; return n <= 2 ? calls([fc("mm\(n)")]) : answer("成员完成") }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(Log()), budget: member, latestUserMessage: "q").run()
            assert(outcome.text == "成员完成" && turn.used.toolCalls == 6 && turn.used.providerCalls == 3 && team.used.toolCalls == 2)
            now = 16 * 60_000
            assert(member.exhausted()?.reason == "deadline" && turn.exhausted() == nil, "the team deadline stops members, not the turn")
            let stopped = try await AgentLoop(transport: ScriptedTransport { _ in answer("late") }, tools: nil, budget: team.narrowed(), latestUserMessage: "q").run()
            assert(stopped.stop == .budget)
        }

        // 11. Transcript rendering for the API protocols: supplements after tool results.
        do {
            let round = AgentRound(text: "", calls: [fc("c1")], echo: .anthropic([["type": "tool_use", "id": "c1", "name": "open_url", "input": ["url": "https://a.example"]]]))
            let results = [AgentToolResult(call: fc("c1"), modelOutput: PhoneToolEnvelope.success("{}"))]
            let claude = APIChatTransport.rendered([["role": "user", "content": "q"]], transcript: [.toolRound(round, results), .userText("补充")], anthropic: true)
            assert(claude.count == 3 && (claude[2]["content"] as? [[String: Any]])?.map { $0["type"] as? String } == ["tool_result", "text"], "Anthropic: the supplement joins the tool_result turn")
            let chatRound = AgentRound(text: "", calls: [fc("c1")], echo: .chat(["role": "assistant", "content": NSNull(), "tool_calls": [["id": "c1"]]]))
            let chat = APIChatTransport.rendered([["role": "system", "content": "s"], ["role": "user", "content": "q"]], transcript: [.toolRound(chatRound, results), .userText("补充")], anthropic: false)
            assert(chat.map { $0["role"] as? String } == ["system", "user", "assistant", "tool", "user"] && chat[4]["content"] as? String == "补充")
            assert(RequestSizeEstimate.tokens(Data(#"{"a":"data:image/jpeg;base64,\#(String(repeating: "A", count: 4000))"}"#.utf8)) < 20)
        }

        // The same three-hop delivery fixture as the Node host: report at six
        // actual tool rounds, complete with forty.
        for rounds in [6, 40] {
            let log = Log(); var work = 0, reports = 0
            let transport = ScriptedTransport { input in
                let system = input.goalReview?["systemPrompt"] as? String ?? ""
                if system.contains("The work on this request ends here") {
                    reports += 1; assert(input.outputLimit == 8192)
                    let rows = input.goalReview?["messages"] as? [[String: String]] ?? []
                    let evidence = object(rows.first?["content"] ?? "")["observations"] as? [[String: Any]] ?? []
                    assert(evidence.contains { $0["id"] as? String == "concert-1" })
                    assert(evidence.contains { ($0["text"] as? String ?? "").contains("Harbour Halloween Walk") })
                    return answer("悉尼 31 日 Harbour Halloween Walk，18:00 开始。\n\n未核实：结束时间。下一步：核对官方页面。")
                }
                if work < 7 {
                    work += 1
                    return calls([fc("concert-\(work)", work == 1 ? "calendar_list_events" : "open_url", work == 1 ? #"{"start":"2026-10-23T00:00:00+11:00","end":"2026-11-01T00:00:00+11:00"}"# : #"{"url":"https://fixture.invalid/concert/\#(work)"}"#)])
                }
                return answer("悉尼 31 日 Harbour Halloween Walk，完整开放时间 18:00–21:00。")
            }
            let values = ["演出日历：31 日，Example Arena。", "场馆所在城市是悉尼。", "悉尼 31 日 Harbour Halloween Walk，18:00 开始。\n\n结束时间待核实。", "日期已再次核对。", "场馆地址已核对。", "活动页面仍缺结束时间。", "官方完整开放时间：18:00–21:00。"]
            let tools = AgentLoopTools(definitions: DeviceToolSpec.all.map(\.definition) + WebPageToolSpec.all.map(\.definition), instructions: "", perform: { call in
                log.performed.append(call)
                let text = values[log.performed.count - 1]
                let output = call.name == "open_url" ? String(decoding: try! JSONSerialization.data(withJSONObject: ["url": object(call.arguments)["url"] as? String ?? "", "reading": "extracted", "text": text]), as: UTF8.self) : text
                return PhoneToolResult(output: PhoneToolEnvelope.success(output))
            })
            var configured = hooks(log); configured.maxTaskIterations = rounds
            let result = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "根据演出日历确定场馆城市，并给出当地 31 日活动和完整开放时间。", hooks: configured).run()
            assert(log.performed.count == (rounds == 6 ? 6 : 7) && reports == (rounds == 6 ? 1 : 0))
            assert(transport.requests.count == (rounds == 6 ? 7 : 8))
            assert(result.text.contains("Harbour Halloween Walk"))
            assert(result.completion?.outcome == (rounds == 6 ? "partial" : "completed"))
            if rounds == 6 { assert(reports == 1 && result.text.contains("继续") && result.completion?.reason == "LIMIT_DELIVERED") }
            else { assert(reports == 0 && result.text.contains("18:00–21:00")) }
        }

        // ---- 2026-11-10, second audit pass ----
        // A reply the system paused and the user continued two hours later goes on with the run time it
        // had left. Its deadline used to stay on the wall clock, so it came back as "budget used up" and
        // the work it had saved was replaced by that notice.
        do {
            var now = 1_000_000.0
            let log = Log()
            var stored: Data?
            var first = hooks(log)
            first.saveCursor = { cursor in stored = try JSONEncoder().encode(cursor); if cursor.iteration == 1 { throw CancellationError() } }
            let paused = ScriptedTransport { _ in now += 30_000; return calls([fc("read")]) }
            do {
                _ = try await AgentLoop(transport: paused, tools: loopTools(log), budget: PhoneRunBudget(deadlineMs: 600_000, now: { now }), latestUserMessage: "Read the page and summarise it", hooks: first).run()
                assertionFailure("Expected the simulated pause")
            } catch is CancellationError {}
            let cursor = try JSONDecoder().decode(PhoneReplyCursor.self, from: stored!)
            now += 7_200_000
            let restored = PhoneRunBudget(now: { now }); restored.reserveDelivery(); try restored.restore(cursor.budget!)
            assert(restored.exhausted() == nil && restored.remainingMs() == 570_000, "the pause is not run time: \(restored.remainingMs())")
            var resumed = hooks(log); resumed.resumeCursor = cursor
            let continued = ScriptedTransport { request in
                return answer("The page says hello.")
            }
            let outcome = try await AgentLoop(transport: continued, tools: loopTools(log), budget: restored, latestUserMessage: "Read the page and summarise it", hooks: resumed).run()
            assert(outcome.stop == .answered && outcome.text == "The page says hello.", "\(outcome.stop) \(outcome.text)")
            assert(log.performed.count == 1, "the saved read is not repeated")
            // The requests of a continued reply say so: the run record shows them next to the one that was cut off.
            assert(paused.requests.allSatisfy { $0.continuation.isEmpty } && continued.requests.first?.continuation.isEmpty == false)
            assert(Set(continued.requests.map(\.continuation)).count == 1)

            // The same reply continued with a budget that is used up stops with what it had saved: the
            // notice lists the page it had read. The stop used to come before the saved work was restored.
            var spentState = try JSONSerialization.jsonObject(with: cursor.budget!) as! [String: Any]
            var used = spentState["used"] as! [String: Any]; used["inputTokens"] = spentState["maxInputTokens"]; spentState["used"] = used
            let spent = PhoneRunBudget(now: { now }); spent.reserveDelivery(); try spent.restore(JSONSerialization.data(withJSONObject: spentState))
            assert(spent.exhausted() != nil && spent.exhausted(phase: "delivery") != nil)
            let silent = ScriptedTransport { _ in throw MeloError.message("no request may be sent") }
            var again = hooks(log); again.resumeCursor = cursor
            let stopped = try await AgentLoop(transport: silent, tools: loopTools(log), budget: spent, latestUserMessage: "Read the page and summarise it", hooks: again).run()
            assert(stopped.stop == .budget && silent.requests.isEmpty, "\(stopped.stop)")
            assert(!stopped.text.contains("[read]") && !stopped.text.contains("open_url") && log.performed.count == 1, "saved execution stays in its record, not an unchecked raw transcript: \(stopped.text)")
        }

        // Audit decision D1: an answer that is written when the allowance ends is delivered, not rewritten.
        do {
            let written = "It scatters the short blue wavelengths of sunlight more than the long red ones.", open = "\n[UNCERTAIN: the exact wavelengths]"
            let question = "Explain in one sentence why the sky is blue."
            func isDelivery(_ request: AgentLoopRequest) -> Bool { (request.goalReview?["systemPrompt"] as? String ?? "").hasPrefix("The work on this request ends here") }
            func kinds(_ transport: ScriptedTransport) -> [String] { transport.requests.map { $0.goalReview == nil ? "loop" : isDelivery($0) ? "delivery" : "review" } }
            // The answer uses up the allowance for work; the delivery reserve is all that is left when the point it
            // left open would be looked up.
            let log = Log(), transport = ScriptedTransport { request in request.goalReview != nil ? answer("Rewritten.") : AgentRound(text: written + open, inputTokens: 31_000) }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(maxInputTokens: 40_000), latestUserMessage: question, hooks: hooks(log)).run()
            assert(kinds(transport) == ["loop"], "no request asked the model to write the answer again: \(kinds(transport))")
            assert(outcome.text == written + "\n\nNot confirmed: the exact wavelengths" && outcome.stop == .deliveredLimit, outcome.text)
            assert(outcome.completion?.outcome == "completed" && outcome.completion?.reason == "LIMIT_DELIVERED", "\(String(describing: outcome.completion))")
            // The delivery is a step of the record.
            assert(log.stages.filter { $0.id == "limit:delivery" }.map(\.status) == ["running", "completed"])
            // A team member runs the same loop under its own token allowance: its written answer is delivered too.
            let memberLog = Log()
            let memberTransport = ScriptedTransport { request in request.goalReview != nil ? answer("Rewritten.") : AgentRound(text: written + open, inputTokens: 22_000, outputTokens: 500) }   // past the member's allowance for work (about 19 760 of 32 000)
            let member = try await PhoneMemberLimits.$current.withValue(PhoneMemberLimits(iterations: 6, tokens: 32_000, timeoutMs: 180_000)) {
                try await AgentLoop(transport: memberTransport, tools: loopTools(memberLog), budget: PhoneRunBudget(), latestUserMessage: question, hooks: hooks(memberLog)).run()
            }
            assert(kinds(memberTransport) == ["loop"] && member.text.hasPrefix(written) && member.stop == .deliveredLimit, "\(kinds(memberTransport)) \(member.text)")

            // Nothing was written yet: the model writes it once from what was read, and that is what the user gets.
            func unwritten(_ delivery: @escaping () throws -> AgentRound) async throws -> (AgentLoopOutcome, ScriptedTransport, Log) {
                let log = Log()
                let transport = ScriptedTransport { request in
                    if isDelivery(request) { return try delivery() }
                    return AgentRound(text: "", calls: [fc("read-\(request.iteration)", "open_url", #"{"url":"https://fixture.invalid/catalog"}"#)], inputTokens: request.iteration == 0 ? 0 : 31_000)
                }
                let tools = loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.success(#"{"url":"https://fixture.invalid/catalog","text":"Catalog page 1: Model A, price 100 AUD."}"#)) }
                let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(maxInputTokens: 40_000), latestUserMessage: "Read the catalog and tell me the price of Model A.", hooks: hooks(log)).run()
                return (outcome, transport, log)
            }
            let (late, lateTransport, _) = try await unwritten { answer("Model A costs 100 AUD.") }
            assert(kinds(lateTransport).last == "delivery" && late.text.hasPrefix("Model A costs 100 AUD.") && late.completion?.outcome == "partial" && late.completion?.reason == "LIMIT_DELIVERED", "\(late.text) \(String(describing: late.completion))")
            // The service refuses it for a moment: a refusal does not use up the one write-up, which is asked for again.
            var refused = 0
            let (afterwards, afterwardsTransport, _) = try await unwritten { refused += 1; if refused == 1 { throw ModelServiceFailure(message: "模型服务暂时不可用", status: 503) }; return answer("Model A costs 100 AUD.") }
            assert(kinds(afterwardsTransport).suffix(2) == ["delivery", "delivery"] && afterwards.text.hasPrefix("Model A costs 100 AUD."), "\(kinds(afterwardsTransport)) \(afterwards.text)")
            // The write-up fails: the run says so, and raw page text is not put in its place.
            let (none, _, noneLog) = try await unwritten { throw MeloError.message("fixture: the delivery request failed") }
            assert(!none.text.contains("Catalog page 1") && !none.text.isEmpty, none.text)
            assert(noneLog.stages.filter { $0.id == "limit:delivery" }.map(\.status) == ["running", "failed"])
        }

        // A picture that could not be made ends nothing: the model is told and answers, and the record says that
        // nothing was carried out. Looking at a picture
        // of the conversation does not use up a screenshot, and is no action.
        do {
            let log = Log(); var saved: [String?] = []
            var h = hooks(log); h.saveCursor = { saved.append($0.inFlightEffect) }
            let transport = ScriptedTransport { request in
                if request.iteration == 0 { return calls((1...3).map { fc("look\($0)", "image", #"{"action":"view","pictures":[\#($0)]}"#) } + [fc("shot", "web_screenshot")]) }
                return request.iteration == 1 ? calls([fc("make", "image", #"{"action":"generate","prompt":"a cat"}"#)]) : answer("The picture could not be made.")
            }
            var tools = loopTools(log) { call in
                if call.name == "web_screenshot" { return PhoneToolResult(output: PhoneToolEnvelope.success("shot"), imageJPEG: Data([0xFF, 0xD8, 0xFF]), imageURL: "https://a.example") }
                return PictureTool.makesPicture(call.arguments) ? PhoneToolResult(output: PhoneToolEnvelope.failure(PictureTool.failed, "The service refused."))
                    : PhoneToolResult(output: PhoneToolEnvelope.success("seen"), imageJPEG: Data([0xFF, 0xD8, 0xFF]), imageURL: "图1")
            }
            tools.definitions.append(PictureTool.definition(view: true, make: true)!)
            let result = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Draw a cat", hooks: h).run()
            assert(result.text.hasPrefix("The picture could not be made.") && result.text.contains("were not carried out") && log.performed.map(\.callID) == ["look1", "look2", "look3", "shot", "make"], "\(result.text) \(log.performed.map(\.callID))")
            assert(saved.contains("image") && saved.last! == nil && saved.prefix(2).allSatisfy { $0 == nil }, "only the making is in flight: \(saved)")
        }

        // A dispatched image request may already have been billed. Stop before
        // a second round can issue it again, and retain the checkpoint for review.
        do {
            let log = Log()
            var saved = PhoneReplyCursor(), h = hooks(log)
            h.saveCursor = { saved = $0 }
            let transport = ScriptedTransport { request in
                calls([fc("make-\(request.iteration)", "image", #"{"action":"generate","prompt":"a valley"}"#)])
            }
            var tools = loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.failure("OPERATION_UNCERTAIN", "lost reply")) }
            tools.definitions.append(PictureTool.definition(view: false, make: true)!)
            do {
                _ = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Draw a valley", hooks: h).run()
                assertionFailure("unknown effect was not stopped")
            } catch {
                assert(saved.inFlightEffect == "image" && transport.requests.count == 1 && log.performed.count == 1)
            }
        }

        // A member starts only when the shared allocation rule allows it: what is left after the delivery
        // reserve and the lead's own reserve. The phone left the delivery reserve out, so a late member
        // could spend the tokens kept for the lead's answer.
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true
            var leadRounds = 0, told = false
            let transport = ScriptedTransport { request in
                assert(request.internalJob == nil, "no member may start on what is left")
                leadRounds += 1
                if leadRounds == 1 { return AgentRound(text: "", calls: [fc("route", "route_task", #"{"role":"research","task":"Read the venue page for today's hours","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)], inputTokens: 300_000) }
                if case .toolRound(_, let outputs)? = request.transcript.last { told = outputs.first?.modelOutput.contains("did not start") == true }
                return answer("I could not look this up within the remaining budget.")
            }
            _ = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Check the venue page for today's opening hours", hooks: h).run()
            assert(told && leadRounds == 2 && log.performed.isEmpty, "the lead is told the member did not start: \(leadRounds)")
            // With room for it the member starts, as before.
            let roomy = PhoneRunBudget(); roomy.reserveDelivery()
            assert(roomy.memberAllocation(rounds: 6)?.inputTokens == 120_000 && roomy.memberAllocation(rounds: 6)?.toolCalls == 16)
        }

        // What each request is told to carry.
        do {
            let instructions = "你运行在 Melo 中，使用用户选择的Agent身份与回复要求。" + ChatGPTRequest.searchCapability + "你没有电脑操作或文件读取工具。\n人设\n" + WebPageToolSpec.instructions + "\n" + PhoneReadHistory.instructions
            let base: [String: Any] = ["instructions": instructions, "tools": [["type": "web_search"]] + WebPageToolSpec.all.map(\.definition.responsesDefinition),
                                       "include": ["web_search_call.action.sources", "reasoning.encrypted_content"]]
            // A member keeps the encrypted reasoning entry: its later rounds replay its own reasoning items
            // with `store: false`. The whole list used to be removed for members.
            let reader = AgentLoopRequest(iteration: 1, transcript: [], timeout: 1, internalJob: ["tools": ["open_url"], "system": "member", "input": "task"]).scopedBody(base, responses: true)
            assert(reader["include"] as? [String] == ["reasoning.encrypted_content"], "\(String(describing: reader["include"]))")
            let searcher = AgentLoopRequest(iteration: 1, transcript: [], timeout: 1, internalJob: ["tools": ["open_url", "native_web_search"], "system": "member", "input": "task"]).scopedBody(base, responses: true)
            assert(searcher["include"] as? [String] == ["web_search_call.action.sources", "reasoning.encrypted_content"])
            // Revoked retrieval capabilities disappear without instructing a member to bypass the restriction.
            let withheld: Set<String> = ["open_url", "web_screenshot", "web_search", "native_web_search"]
            let lead = AgentLoopRequest(iteration: 0, transcript: [], timeout: 1, leadWithheld: withheld).scopedBody(base, responses: true)["instructions"] as? String ?? ""
            assert(!lead.contains("你可以调用 web_search") && !lead.contains("你可以调用 open_url") && lead.contains(routingInstructions), lead)
            assert(lead.contains(PhoneReadHistory.instructions) && lead.contains("人设"), "everything else stays")
            // The same on the two API protocols, where only the page tools are named.
            let system = Network.systemLine(toolInstructions: WebPageToolSpec.instructions) + "人设"
            let chat = AgentLoopRequest(iteration: 0, transcript: [], timeout: 1, leadWithheld: withheld).scopedBody(["messages": [["role": "system", "content": system], ["role": "user", "content": "q"]], "tools": WebPageToolSpec.all.map(\.definition.chatCompletionsDefinition)], responses: false)
            let chatSystem = (chat["messages"] as? [[String: Any]])?.first?["content"] as? String ?? ""
            assert(!chatSystem.contains("你可以调用 open_url") && chatSystem.contains(routingInstructions) && (chat["messages"] as? [[String: Any]])?.count == 2, chatSystem)
            let claude = AgentLoopRequest(iteration: 0, transcript: [], timeout: 1, leadWithheld: withheld).scopedBody(["system": system, "messages": [["role": "user", "content": "q"]], "tools": WebPageToolSpec.all.map(\.definition.anthropicDefinition)], responses: false, anthropic: true)
            assert((claude["system"] as? String)?.contains(routingInstructions) == true && (claude["system"] as? String)?.contains("你可以调用 open_url") == false)
            // With no restriction, granted capabilities and persona remain alongside the shared policy.
            let ordinary = AgentLoopRequest(iteration: 0, transcript: [], timeout: 1).scopedBody(base, responses: true)
            assert((ordinary["instructions"] as? String)?.hasPrefix(instructions) == true)
            assert((ordinary["tools"] as? [[String: Any]])?.count == (base["tools"] as? [[String: Any]])?.count)
        }

        // A question to the user (2026-12-26, shared askUser.js): the work before it is saved, the turn ends with
        // it, and the turn that answers goes on from there, also after Melo was closed.
        do {
            let ask = #"{"question":"Which day?","options":[{"label":"Saturday"},{"label":"Sunday","detail":"quieter","recommended":true}]}"#
            let write = fc("w1", "reminders_create", #"{"title":"Trip","due":"2026-12-27T09:00:00Z"}"#)
            func tools(_ log: Log) -> AgentLoopTools {
                AgentLoopTools(definitions: WebPageToolSpec.all.map(\.definition) + DeviceToolSpec.all.filter { $0.name == "reminders_create" }.map(\.definition), instructions: "tools",
                               perform: { call in log.performed.append(call); return PhoneToolResult(output: PhoneToolEnvelope.success(#"{"created":true}"#)) })
            }
            let question = ChatMessage(role: "user", content: "Plan the trip and remind me")
            var h = hooks(Log()), log = Log()
            h = hooks(log)
            h.asking.definition = PhoneAsking.definition(messages: [question], inputTokens: 100_000)
            h.asking.suggests = true
            assert(h.asking.definition?.name == PhoneAsking.toolName)
            assert(PhoneAsking.definition(messages: [question], inputTokens: 16_000) == nil && !PhoneAsking.hasRoom(inputTokens: 16_000), "a small window keeps its room")
            let asking = ScriptedTransport { input in
                switch input.iteration {
                case 0: return calls([write])
                case 1: return calls([fc("a0", PhoneAsking.toolName, ask), fc("r1")])
                case 2:
                    assert(log.performed.map(\.name) == ["reminders_create"])
                    if case .toolRound(_, let refused)? = input.transcript.last {
                        assert(refused.count == 2 && refused.allSatisfy { $0.modelOutput.contains("QUESTION_MIXED") })
                    } else { assertionFailure("mixed proposal was not refused as one batch") }
                    return calls([fc("r2")])
                case 3: return calls([fc("a1", PhoneAsking.toolName, #"{"question":"Which day?","options":[{"label":"Saturday"}]}"#)])
                default: var round = calls([fc("a2", PhoneAsking.toolName, ask)]); round.text = "The reminder is set."; return round
                }
            }
            let first = AgentLoop(transport: asking, tools: tools(log), budget: PhoneRunBudget(), latestUserMessage: question.content, hooks: h)
            first.goalHistory = [question]
            let asked = try await first.run()
            assert(asked.text == "The reminder is set.\n\nWhich day?" && asked.stop == .answered, asked.text)
            assert(asked.choices?.options.map(\.label) == ["Saturday", "Sunday"] && asked.choices?.worked == true, "\(String(describing: asked.choices))")
            assert(asked.completion?.outcome == "needs_user" && log.stages.last(where: { $0.id == "completion" })?.status == "completed")
            assert(asking.requests.allSatisfy { $0.questionDefinition != nil } && log.performed.map(\.name) == ["reminders_create", "open_url"])
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("melo-ask-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let message = ChatMessage(role: "assistant", content: asked.text, choices: asked.choices)
            let savedWork = PhonePendingWork(directory: directory)
            func scope(_ route: String = "route", agent: String = "agent", project: String = "project", permission: Bool = true) -> String {
                PhonePendingWork.scope(route: route, agent: agent, project: project, permissions: ["reminders"], grants: [],
                                       access: ["reminders": permission], service: [:], sources: [:], knowledge: [])
            }
            try savedWork.save(asked.work!, messageID: message.id, chatID: "c", scope: scope())
            let stored = try JSONDecoder().decode([ChatMessage].self, from: JSONEncoder().encode([question, message]))
            assert(stored[1] == message && PhoneAsking.shown(stored[1]) == asked.choices && PhoneAsking.forModel(stored[1]).contains("1. Saturday | 2. Sunday"))
            assert(PhoneAsking.spoken(stored[1]).contains("Saturday"))
            let history = stored + [ChatMessage(role: "user", content: "Sunday")]
            let completedHistory = history + [ChatMessage(role: "assistant", content: "Already answered elsewhere"), ChatMessage(role: "user", content: "Unrelated task")]
            assert(PhonePendingWork(directory: directory).resumed(completedHistory, chatID: "c", scope: scope()) == nil, "older, answered question must not reappear")
            let resumed = PhonePendingWork(directory: directory).resumed(history, chatID: "c", scope: scope())
            assert(resumed?["instructions"] is String && PhonePendingWork(directory: directory).resumed(history, chatID: "other", scope: scope()) == nil)
            for changed in [scope("different-key"), scope(agent: "other"), scope(project: "other"), scope(permission: false), ""] {
                let limited = savedWork.resumed(history, chatID: "c", scope: changed)
                assert(limited?["instructions"] as? String == nil && (limited?["observations"] as? [Any])?.isEmpty == true)
                let effects = limited?["effects"] as? [String: Any]
                assert((effects?["successfulEffects"] as? [String])?.isEmpty == false, "keep deduplication even after revocation")
            }
            // An old record has no binding, so it cannot replay text even if the ID is still current.
            let legacy = directory.appendingPathComponent(PhoneCoreTurn.fingerprint("c") + ".json")
            var legacyRecord = try JSONSerialization.jsonObject(with: Data(contentsOf: legacy)) as! [String: Any]
            legacyRecord["scope"] = nil
            try JSONSerialization.data(withJSONObject: legacyRecord).write(to: legacy)
            let legacyResult = savedWork.resumed(history, chatID: "c", scope: scope())
            assert(legacyResult?["instructions"] as? String == nil && legacyResult?["effects"] != nil)
            let revoked = PhoneDispatchGate().checkingWork { false }
            do { try revoked.authorize([]); assertionFailure("revoked prior work leaked into a no-tools round") } catch {}
            var paused = PhoneReplyCursor()
            paused.observations = try JSONSerialization.data(withJSONObject: [["earlier": true]])
            assert(!paused.canRestoreWork(nil) && !paused.canRestoreWork("changed"))
            paused.pendingWorkBinding = "original"
            assert(paused.canRestoreWork("original") && !paused.canRestoreWork("changed") && !paused.canRestoreWork(nil))
            let applied = try PhoneCoreTurn(tools: ["image"], rounds: 5, callsPerRound: 1)
            try applied.event("inherit-effects", ["uncertainEffects": ["picture-attempt"], "continued": true])
            let again = try PhoneCoreTurn(tools: ["image"], rounds: 5, callsPerRound: 1)
            try again.resume(applied.resumeData())
            try again.event("request")
            try again.event("calls", ["calls": [["id": "new-id", "name": "image", "effect": "write", "fingerprint": "picture-attempt"]]])
            assert(!again.permits("new-id") && again.rejection("new-id").code == "ALREADY_ATTEMPTED", "resumption must keep unresolved effects")
            log = Log(); h = hooks(log); h.asking.resumed = resumed; h.asking.suggests = true
            h.asking.definition = PhoneAsking.definition(messages: history, inputTokens: 100_000)
            let answering = ScriptedTransport { input in
                input.iteration == 0 ? calls([ResponsesFunctionCall(callID: "w2", name: write.name, arguments: write.arguments)])
                    : answer("Sunday it is, and the reminder is set.\n[DONE: reminder]\n[NEXT: Add a packing list | Make it Saturday]")
            }
            let second = AgentLoop(transport: answering, tools: tools(log), budget: PhoneRunBudget(), latestUserMessage: "Sunday", hooks: h)
            second.goalHistory = history
            let done = try await second.run()
            assert(log.performed.isEmpty, "the reminder is not created twice")
            if case .userText(let given)? = answering.requests[0].transcript.first { assert(given.contains("reminders_create")) } else { assertionFailure("the earlier work is given") }
            assert(done.text == "Sunday it is, and the reminder is set." && done.completion?.outcome == "completed", "\(done.text) \(String(describing: done.completion))")
            assert(done.completion?.task?.original.contains("Plan the trip") == true, "the answer belongs to the earlier task")
            assert(done.choices?.kind == "next" && done.choices?.options.map(\.label) == ["Add a packing list", "Make it Saturday"])
            assert(AgentLoop.draftText("Done.\n[NEXT: Add a pack") == "Done.\n" && AgentLoop.draftText("Done.\n[NE") == "Done.\n")
            assert(AgentLoop.finishingRules(ask: true, next: false).contains("ask_user") && !AgentLoop.finishingRules(ask: false, next: true).contains("ask_user"))
            let two = MessageChoices(["kind": "question", "question": "Which day?", "options": [["label": "Saturday"], ["label": "Sunday"]]])!
            assert(PhoneAsking.draft("Saturday + by train", option: two.options[1], of: two) == "Sunday + by train" && PhoneAsking.draft("by train", option: two.options[0], of: two) == "Saturday + by train")
            assert(AgentLoop.finishingRules(ask: false, next: true).contains("[NEXT:") && !AgentLoop.finishingRules(ask: false, next: false).contains("[NEXT:"))
            // Another version of Melo may drop the field or give it another shape: the message stays the same.
            var plain = message; plain.choices = nil
            let kept = try merge([Conversation(id: "c", messages: [message])], [Conversation(id: "c", messages: [plain])])
            assert(kept[0].messages[0].choices == message.choices)
            let gained = try merge([Conversation(id: "c", messages: [plain])], [Conversation(id: "c", messages: [message])])
            assert(gained[0].messages[0].choices == message.choices)
            let later = #"{"id":"m","role":"assistant","content":"x","createdAt":"2026-12-26T00:00:00Z","choices":{"kind":7}}"#
            let tolerated = try JSONDecoder().decode(ChatMessage.self, from: Data(later.utf8))
            assert(tolerated.choices == nil && tolerated.content == "x")
        }

        print("Agent loop tests passed: 10-call limit reply, 32-call batch and reused ids, budget (deadline/tokens/tool calls/timeout), repeat guard, envelopes and refusals, supplements without restart, condensation retry, cancellation trace, how a turn ends, narrowed team budget, transcript rendering")
    }
}
