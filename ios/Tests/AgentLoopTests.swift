import Foundation

// AgentLoop with a scripted transport (2026-10-19 手机 agent loop 对齐桌面):
// iteration and per-response limits, run budget on a virtual clock, repeat
// guard, envelopes, supplements, condensation, tool trace, finalize
// verification and the narrowed team budget. No network, no device data.

final class ScriptedTransport: AgentModelTransport, @unchecked Sendable {
    var offersTools = true
    var timeoutCap: TimeInterval = 120
    var requests: [AgentLoopRequest] = []
    var completions: [(system: String, messages: [ChatMessage])] = []
    var script: (AgentLoopRequest) throws -> AgentRound
    var completeReply: (String, [ChatMessage]) -> String = { _, _ in "" }
    init(_ script: @escaping (AgentLoopRequest) throws -> AgentRound) { self.script = script }
    func round(_ input: AgentLoopRequest) async throws -> AgentRound { requests.append(input); return try script(input) }
    func complete(system: String, messages: [ChatMessage], timeout: TimeInterval) async throws -> String { completions.append((system, messages)); return completeReply(system, messages) }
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
        do {
            let history = [ChatMessage(role:"user",content:"Edit these images")]
            let original = PhoneSupplements(history:history)
            let policy = original.restrictions(adding:"不要再使用工具")
            let restored = PhoneSupplements(history:history, restrictions:policy)
            assert(!restored.allows("image_generation") && !restored.allows("web_search"))
            assert(restored.restore([],draft:"") == nil)
            let second = PhoneSupplements(history:history, restrictions:restored.restrictions())
            assert(!second.allows("image_generation") && !second.allows("web_search"))
            assert(PhoneSupplements(history:history).allows("image_generation"))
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
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"create reminder","kind":"external_effect","status":"met","evidenceIds":["first"]}]}"#) }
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
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"save the reminder","kind":"external_effect","status":"met","evidenceIds":["job-1:write"]}]}"#) }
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

        // The shared receipt reads actual page text, never a successful tool flag.
        for body in ["Sydney brunch menu with breakfast dishes and observed opening hours for this fixture.", "Distant stars and galaxies have different spectra and their light is redshifted.", ""] {
            let log = Log()
            let transport = ScriptedTransport { input in
                if input.goalReview != nil {
                    let good = body.hasPrefix("Sydney")
                    let report: [String: Any] = ["decision": good ? "complete" : "partial", "reasonType": good ? "fulfilled" : "unavailable", "requirements": [["text": "Research Sydney brunch", "kind": "external_fact", "status": good ? "met" : "missing", "evidenceIds": good ? ["read:source:0"] : []]]]
                    return answer(String(decoding: try JSONSerialization.data(withJSONObject: report), as: UTF8.self))
                }
                return input.iteration == 0 ? calls([fc("read", "open_url", #"{"url":"https://fixture.invalid/menu"}"#)]) : answer("Sydney brunch: https://fixture.invalid/menu")
            }
            let tools = loopTools(log) { _ in
                let page: [String: Any] = ["ok": true, "url": "https://fixture.invalid/menu", "text": body]
                return PhoneToolResult(output: PhoneToolEnvelope.success(String(data: try! JSONSerialization.data(withJSONObject: page), encoding: .utf8)!))
            }
            let result = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Research Sydney brunch").run()
            assert(log.performed.count == 1 && transport.requests.count == 3 && transport.requests.last?.goalReview != nil && transport.completions.isEmpty)
            assert(result.completion?.outcome == (body.hasPrefix("Sydney") ? "completed" : "partial"))
            assert(result.completion?.goalState == (body.hasPrefix("Sydney") ? "supported" : "unverified"))
        }
        // Ordinary custom persona (no external delegation), two real member contexts.
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true; h.maxTaskIterations = 1
            h.onStageEvent = { event in log.stages.append((event.id, event.status, event.output)); log.events.append(event) }
            h.onMemberJob = { log.memberJobs.append($0) }
            var leads = 0, reads = 0, maths = 0
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"forecast and conversion","kind":"external_fact","status":"met","evidenceIds":["job-1:same","job-2:same"]}]}"#) }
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
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"venue hours","kind":"external_fact","status":"met","evidenceIds":["job-1:read"]}]}"#) }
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
        // A single specialist can submit a complete candidate. One lead check sees
        // its actual observations; the lead never requests a second drafted answer.
        for reading in ["extracted", "snippet"] { for paused in [false, true] {
            let hasPage = reading == "extracted"
            let log = Log(), query = "Read the Melbourne forecast", report = "Melbourne on Friday: 20 °C."
            let fallback = "I found a search snippet but could not verify the forecast on the page."
            var h = hooks(log); h.internalRouting = true
            h.onStageEvent = { log.events.append($0) }
            var checkpoint: Data?
            if paused { h.saveCursor = { cursor in
                if cursor.iteration == 2 && cursor.member?.active == true {
                    checkpoint = try JSONEncoder().encode(cursor); throw CancellationError()
                }
            } }
            var routes = 0, memberRounds = 0, reviews = 0
            let transport = ScriptedTransport { request in
                if let review = request.goalReview {
                    reviews += 1
                    let rows = review["messages"] as? [[String: String]]
                    let payload = object(rows?.first?["content"] ?? "")
                    assert(payload["candidate"] as? String == (hasPage ? report : fallback))
                    let evidence = payload["observations"] as? [[String: Any]] ?? []
                    for id in ["job-1:read", "job-1:read:source:0"] {
                        assert(evidence.contains { $0["id"] as? String == id && $0["reading"] as? String == reading }, id)
                    }
                    return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"forecast","kind":"external_fact","status":"met","evidenceIds":["job-1:read"]}]}"#)
                }
                if request.internalJob != nil {
                    assert(request.internalJob?["scope"] as? String == "goal" && request.internalJob?["deliver"] as? Bool == true)
                    assert((request.internalJob?["context"] as? String)?.contains("Melbourne and Friday") == true)
                    assert((request.internalJob?["benefit"] as? [String: String])?["kind"] == "specialized_context")
                    memberRounds += 1
                    return memberRounds == 1 ? calls([fc("read")]) : answer(report)
                }
                routes += 1
                return routes == 1 ? calls([fc("route","route_task",#"{"role":"research","task":"Read the forecast needed for the user’s plan","scope":"goal","context":"The conversation established Melbourne and Friday; keep those constraints.","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) : answer(fallback)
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
            assert(routes == (hasPage ? 1 : 2) && reviews == 1 && memberRounds == 2 && log.performed.count == 1)
            if hasPage {
                assert(result.text == report && result.completion?.outcome == "completed")
            } else {
                // The lead's fallback is checked above. The fake checker then
                // cites the snippet's parent as proof. Reject that verdict.
                assert(result.text.contains("The result could not be checked") && !result.text.contains("20 °C"), result.text)
                assert(result.completion?.outcome == "unverified" && result.completion?.reason == "GOAL_EVIDENCE_INVALID",
                       "\(String(describing: result.completion))")
            }
            assert(log.events.contains { $0.id.hasPrefix("dispatch:") && $0.startedAt != nil })
            assert(log.events.contains { $0.id.hasPrefix("goal-check:") && $0.status == "running" })
        } }
        // A direct lead hosted-search receipt reaches the ordinary original-goal check. Provider
        // citations stay provider observations, never fabricated local page reads.
        do {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            var reviewed = false
            let transport = ScriptedTransport { request in
                if let review = request.goalReview {
                    let rows = (review["messages"] as? [[String: String]]) ?? []
                    let payload = object(rows.first?["content"] ?? "")
                    let observations = payload["observations"] as? [[String: Any]] ?? []
                    assert(observations.contains { $0["id"] as? String == "hosted-search:0" && $0["executed"] as? Bool == true })
                    assert(observations.contains { $0["reading"] as? String == "provider" && $0["url"] as? String == "https://fixture.invalid/times" })
                    reviewed = true
                    return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"opening time","kind":"external_fact","status":"met","evidenceIds":["hosted-search:0:source:0"]}]}"#)
                }
                assert(request.internalJob == nil && request.textMemberInstruction == nil && request.leadWithheld.isEmpty)
                return AgentRound(text: "The source lists opening at 09:00.", sources: [WebSource(title: "Opening times", url: "https://fixture.invalid/times")], searched: true)
            }
            let loop = AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "What time does it open?", hooks: h)
            loop.nativeSearchAvailable = true
            let result = try await loop.run()
            assert(reviewed && transport.requests.count == 2 && result.searched && result.sources.count == 1 && log.performed.isEmpty)
            assert(result.completion?.outcome == "completed" && result.text == "The source lists opening at 09:00.")
        }
        do {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            let report = "递归是函数在更小的问题上调用自身，直到满足终止条件。"
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"定义","kind":"response","status":"met","evidenceIds":[]}]}"#) }
                assert(request.textMemberInstruction == nil)
                let scoped = request.scopedBody(["instructions":"Persona","input":"question","tools":[["type":"web_search"]]],responses:true)
                assert((scoped["tools"] as? [[String:Any]])?.contains { $0["type"] as? String == "web_search" } == true && (scoped["instructions"] as? String)?.contains("Persona") == true && scoped["input"] as? String == "question")
                assert((scoped["instructions"] as? String)?.contains(routingInstructions) == true)
                return answer(report)
            }
            let result = try await AgentLoop(transport:transport,tools:loopTools(log),budget:PhoneRunBudget(),latestUserMessage:"用一句话解释什么是递归",hooks:h).run()
            assert(result.text == report && transport.requests.count == 2 && log.performed.isEmpty)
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
                if request.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"source","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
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
        // A later restriction narrows the direct lead too, including native search and the
        // parallel-read admission boundary. Resuming its checkpoint cannot restore a revoked grant.
        for restriction in ["不要联网", "No tools"] { for paused in [false, true] {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            var amended = false, checkpoint: Data?
            h.takeSupplements = { if amended || log.performed.isEmpty { return [] }; amended = true; return [restriction] }
            if paused { h.saveCursor = { cursor in
                if cursor.iteration == 1 { checkpoint = try JSONEncoder().encode(cursor); throw CancellationError() }
            } }
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"public source","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
                if request.iteration == 0 { return calls([fc("before", "read_history", "{}")]) }
                if request.iteration == 1 {
                    let scoped = request.scopedBody(["tools": [["type": "web_search"]] + WebPageToolSpec.all.map(\.definition.responsesDefinition), "include": ["web_search_call.action.sources", "reasoning.encrypted_content"]], responses: true)
                    let names = (scoped["tools"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String ?? $0["type"] as? String }
                    assert(restriction == "No tools" ? names.isEmpty : Set(names).isSubset(of: ["calculator", "route_task", "task_progress"]) && names.contains("calculator"), "\(restriction): \(names)")
                    assert(scoped["include"] as? [String] == ["reasoning.encrypted_content"])
                    assert(request.leadWithheld.contains("native_web_search"))
                    return calls([fc("denied-one"), fc("denied-two", "open_url", #"{"url":"https://b.example"}"#)])
                }
                return answer("UNSUPPORTED source summary.")
            }
            func make(_ hooks: AgentLoopHooks) -> AgentLoop {
                let loop = AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Read the public source", hooks: hooks)
                loop.nativeSearchAvailable = true; return loop
            }
            let result: AgentLoopOutcome
            if paused {
                do { _ = try await make(h).run(); assertionFailure("Expected saved restriction") } catch is CancellationError {}
                h.resumeCursor = try JSONDecoder().decode(PhoneReplyCursor.self, from: checkpoint!)
                h.saveCursor = nil; h.takeSupplements = nil
                result = try await make(h).run()
            } else { result = try await make(h).run() }
            assert(log.performed.map(\.name) == ["read_history"], "neither forbidden parallel read starts")
            assert(log.records.filter { $0.toolId == "open_url" }.allSatisfy { !$0.executed && $0.code == "CAPABILITY_DENIED" })
            assert(!result.text.contains("UNSUPPORTED") && !result.searched)
        } }
        // A restriction received during the provider await invalidates the old proposal before
        // either parallel reads, routing, a candidate or a completion verdict can commit.
        for proposal in ["tools", "route", "candidate", "check"] {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            var queued = false, joined = false, work = 0
            h.takeSupplements = { if queued && !joined { joined = true; return ["No tools; explain that the request changed."] }; return [] }
            h.onMemberJob = { log.memberJobs.append($0) }
            let transport = ScriptedTransport { request in
                if request.goalReview != nil {
                    if proposal == "check" && !joined { queued = true }
                    return answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"explanation","kind":"response","status":"met","evidenceIds":[]}]}"#)
                }
                work += 1
                if work == 1 {
                    if proposal != "check" { queued = true }
                    if proposal == "tools" { return calls([fc("stale-one"), fc("stale-two", "open_url", #"{"url":"https://b.example"}"#)]) }
                    if proposal == "route" { return calls([fc("stale-route", "route_task", #"{"role":"research","task":"Read the source","scope":"goal","benefit":{"kind":"specialized_context","reason":"Independent reading context."}}"#)]) }
                    return answer("STALE unsupported answer.")
                }
                assert(request.leadWithheld.contains("open_url"))
                assert(request.transcript.contains { if case .userText(let text) = $0 { return text.contains("No tools") }; return false })
                return answer("The request changed before local execution.")
            }
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Explain the next step", hooks: h).run()
            assert(joined && work == 2 && log.performed.isEmpty && log.memberJobs.isEmpty)
            assert(result.text == "The request changed before local execution." && !result.text.contains("STALE"))
        }
        // A granted local calculation needs no routing round or member. Explicit no-tools
        // restrictions still deny a model that attempts the same call anyway.
        for denied in [false, true] {
            let log = Log(); var h = hooks(log); h.internalRouting = true
            h.onMemberJob = { log.memberJobs.append($0) }
            var computed = 0, work = 0
            h.onCalculation = { _, ok, _ in if ok { computed += 1 } }
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(denied
                    ? #"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"answer","kind":"response","status":"met","evidenceIds":[]}]}"#
                    : #"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"unit conversion","kind":"external_fact","status":"met","evidenceIds":["direct-calculation"]}]}"#) }
                work += 1
                assert(request.internalJob == nil && request.leadCalculator == !denied)
                let body = request.scopedBody(["tools": []], responses: true)
                let tools = body["tools"] as? [[String: Any]] ?? []
                assert(tools.contains { $0["name"] as? String == "calculator" } == !denied)
                return work == 1 ? calls([fc("direct-calculation", "calculator", #"{"action":"convert","value":20,"from":"celsius","to":"fahrenheit"}"#)]) : answer(denied ? "No tool was executed." : "20 °C is 68 °F.")
            }
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: denied ? "No tools; explain the conversion." : "Convert 20 Celsius to Fahrenheit.", hooks: h).run()
            assert(computed == (denied ? 0 : 1) && log.memberJobs.isEmpty && log.performed.isEmpty && work == 2)
            assert(log.records.first?.executed == !denied)
            if denied { assert(log.records.first?.code == "CAPABILITY_DENIED") }
            else { assert(result.text == "20 °C is 68 °F." && result.completion?.outcome == "completed", "\(result.text) \(String(describing: result.completion))") }
        }
        // Coordinator bookkeeping is portable, persists in the receipt and
        // never dispatches a physical tool. A dishonest 8/20 complete verdict
        // cannot bypass the shared hard quantity gate on the phone either.
        for count in [8, 20] {
            let log = Log()
            var h = hooks(log); h.internalRouting = true; h.evaluationMode = "quick"
            h.onStageEvent = { event in log.stages.append((event.id, event.status, event.output)); log.events.append(event) }
            var step = 0, memberStep = 0
            let source = (0..<count).map { "Product \($0), model F\($0), AU, price 100 AUD, available." }.joined(separator: "\n")
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"complete","evaluationValid":true,"reasonType":"fulfilled","requirements":[{"text":"20 products","kind":"external_fact","status":"met","evidenceIds":["job-1:catalog:source:0"]}]}"#) }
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
        do {
            var enabled = AgentLoopHooks(); enabled.internalRouting = true
            let simple = ScriptedTransport { _ in answer("Hello") }
            _ = try await AgentLoop(transport:simple,tools:loopTools(Log()),budget:PhoneRunBudget(),latestUserMessage:"Hello",hooks:enabled).run()
            assert(simple.requests.count == 1 && simple.requests[0].internalDefinition == nil)
            let retryTransport = ScriptedTransport { request in
                assert(request.internalDefinition == nil && request.internalJob == nil)
                return answer("Using the supplied text.")
            }
            let retry = AgentLoop(transport:retryTransport,tools:loopTools(Log()),budget:PhoneRunBudget(),latestUserMessage:"继续",hooks:enabled)
            retry.goalHistory = [ChatMessage(role:"user",content:"只依据提供的正文回答"),ChatMessage(role:"assistant",content:"待补充"),ChatMessage(role:"user",content:"继续")]
            _ = try await retry.run()
            let failure = ScriptedTransport { request in
                if request.internalJob != nil { throw URLError(.badServerResponse) }
                if request.iteration == 0 { return calls([fc("r","route_task",#"{"role":"research","task":"Check the venue","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                if request.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"venue","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
                guard case .toolRound(_, let reports) = request.transcript.last else { preconditionFailure("No failed worker handoff") }
                assert(reports.first?.modelOutput.contains("partial") == true)
                return answer("Could not verify the venue.")
            }
            let log = Log()
            let result = try await AgentLoop(transport:failure,tools:loopTools(log),budget:PhoneRunBudget(),latestUserMessage:"Research the venue and forecast",hooks:enabled).run()
            assert(result.text.contains("venue") && !result.text.contains("Could not verify the venue.") && log.performed.isEmpty && result.completion?.outcome != "completed")
        }
        let plain = try await AgentLoop(transport: ScriptedTransport { _ in answer("Hello") }, tools: nil, budget: PhoneRunBudget(), latestUserMessage: "Hello").run()
        assert(plain.completion?.outcome == "completed" && plain.completion?.goalState == "not_applicable")
        let plainLog = Log()
        let plainTask = try await AgentLoop(transport: ScriptedTransport { input in
            input.goalReview == nil ? answer("Trees grow new cells.") : answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"Explain tree growth","kind":"response","status":"met","evidenceIds":[]}]}"#)
        }, tools: loopTools(plainLog), budget: PhoneRunBudget(), latestUserMessage: "Explain tree growth", hooks: hooks(plainLog)).run()
        assert(plainTask.completion?.outcome == "completed")
        assert(plainLog.stages.contains { $0.id.hasPrefix("goal-check:") && $0.status == "completed" })
        assert(plainLog.performed.isEmpty)
        // Review 2026-11-07: each check stage carries what it judged, for the task space only.
        let reviewLog = Log()
        var reviewHooks = hooks(reviewLog)
        reviewHooks.onStageEvent = { event in reviewLog.stages.append((event.id, event.status, event.output)); reviewLog.events.append(event) }
        let reviewTransport = ScriptedTransport { input in
            input.goalReview == nil ? answer("Trees grow new cells.") : answer(#"{"decision":"complete","reasonType":"self_contained","reason":"Answered from general knowledge.","requirements":[{"text":"Explain tree growth","kind":"response","status":"met","evidenceIds":[]}]}"#)
        }
        _ = try await AgentLoop(transport: reviewTransport, tools: loopTools(reviewLog), budget: PhoneRunBudget(), latestUserMessage: "Explain tree growth", hooks: reviewHooks).run()
        let checkStage = reviewLog.events.last { $0.id.hasPrefix("goal-check:") }
        let review = checkStage?.goalReview?.object ?? [:]
        assert(checkStage?.status == "completed" && review["v"] == .number(1) && review["decision"] == .string("deliver") && review["reason"] == .string("SELF_CONTAINED_ANSWER"), "\(String(describing: checkStage?.goalReview))")
        let judged = review["requirements"]?.array.first?.object ?? [:]
        assert(judged["text"] == .string("Explain tree growth") && judged["kind"] == .string("response") && judged["status"] == .string("met") && judged["evidenceIds"]?.array.isEmpty == true)
        assert(reviewTransport.requests.allSatisfy { !String(describing: $0.transcript).contains("SELF_CONTAINED_ANSWER") }, "the view never reaches the model")

        // Zero-tool local work enters the same checker; reviews do not spend
        // the configured work rounds, and the final report is tool-free.
        do {
            var agent = AgentProfile(id: "rounds-qa", name: "QA", subtitle: "", symbol: "sparkles", instructions: "")
            assert(agent.maxTaskIterations == 40)
            agent.maxTaskIterations = 1; assert(agent.maxTaskIterations == 1)
            let log = Log(); var work = 0, checks = 0, reports = 0
            let transport = ScriptedTransport { input in
                let system = input.goalReview?["systemPrompt"] as? String ?? ""
                if system.contains("execution allowance is ending") { reports += 1; return answer("Read one page; more work remains.") }
                if input.goalReview != nil {
                    checks += 1
                    return answer(#"{"decision":"continue","reasonType":"lookup_missing","nextStep":"Read the available page","requirements":[{"text":"inspect the task","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#)
                }
                work += 1
                return work == 1 ? answer("Which directory?") : calls([fc("read-page")])
            }
            var configured = hooks(log); configured.maxTaskIterations = agent.maxTaskIterations
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Inspect my project", hooks: configured).run()
            assert(work == 2 && checks == 2 && reports == 1 && log.performed.count == 1)
            assert(result.stop == .deliveredLimit && !result.text.contains("Read one page; more work remains.") && result.text.contains("inspect the task"))
            assert(result.completion?.reason == "LIMIT_DELIVERED" && result.completion?.outcome == "partial")
        }

        // Calendar discovery must not terminate a weather request: one bounded
        // check resumes the same turn, with the original goal and tool evidence.
        do {
            let log = Log(), budget = PhoneRunBudget()
            let transport = ScriptedTransport { input in
                switch input.iteration {
                case 0: return calls([fc("calendar", "calendar_list_events", #"{"start":"2026-10-23T00:00:00+11:00","end":"2026-11-01T00:00:00+11:00"}"#)])
                case 1: return answer("演唱会已找到，请告诉我场馆地址。")
                case 2:
                    assert(input.goalReview != nil)
                    return answer(#"{"decision":"continue","reasonType":"lookup_missing","reason":"还缺公开场馆和天气","nextStep":"查场馆后查当天预报","requirements":[{"text":"演唱会当天天气","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#)
                case 3: assert(input.repairing); return calls([fc("venue", "open_url", #"{"url":"https://fixture.invalid/venue"}"#)])
                case 4: return calls([fc("weather", "open_url", #"{"url":"https://fixture.invalid/weather"}"#)])
                case 5: return answer("31 日演出在 Example Arena，当天约 18 度，降雨概率 20%。")
                default:
                    assert(input.goalReview != nil)
                    return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"演唱会当天天气","kind":"external_fact","status":"met","evidenceIds":["weather:source:0"]}]}"#)
                }
            }
            let tools = AgentLoopTools(definitions: DeviceToolSpec.all.map(\.definition) + WebPageToolSpec.all.map(\.definition), instructions: "", perform: { call in
                log.performed.append(call)
                let value = call.name == "calendar_list_events" ? #"{"events":[{"title":"BigBang","date":"2026-10-31"}]}"# : call.callID == "venue" ? #"{"url":"https://fixture.invalid/venue","text":"BigBang at Example Arena on 31 October 2026."}"# : #"{"url":"https://fixture.invalid/weather","text":"Example Arena on 31 October 2026: 18 C, rain probability 20%."}"#
                return PhoneToolResult(output: PhoneToolEnvelope.success(value))
            })
            let result = try await AgentLoop(transport: transport, tools: tools, budget: budget, latestUserMessage: "下周演唱会当天的天气如何？").run()
            assert(log.performed.map(\.callID) == ["calendar", "venue", "weather"])
            assert(transport.requests.count == 7 && budget.used.providerCalls == 7 && budget.used.toolCalls == 3)
            assert(result.text.contains("18 度") && result.completion?.outcome == "completed")
            assert(result.completion?.task?.original == "下周演唱会当天的天气如何？" && result.completion?.task?.corrections == 1)
        }
        // "limit": the check sends the same answer back until the correction allowance is used up. The
        // answer comes in again unchanged, so its verdict is applied again without a check request
        // (shared goal.js, merged from codex/reply-latency-20261109): one request where there were three.
        // "limit-reworded": an answer whose wording changes is checked every time, three requests.
        for mode in ["ambiguity", "invalid", "tool-attempt", "failure", "limit", "limit-reworded"] {
            let log = Log(), budget = PhoneRunBudget()
            var checks = 0, answers = 0
            let limited = mode.hasPrefix("limit")
            let transport = ScriptedTransport { input in
                if input.goalReview != nil {
                    checks += 1
                    if mode == "failure" { throw URLError(.cannotConnectToHost) }
                    if mode == "tool-attempt" { return calls([fc("forbidden")]) }
                    if mode == "invalid" { return answer("invalid JSON") }
                    return answer(mode == "ambiguity" ? #"{"decision":"needs_user","reasonType":"ambiguity","reason":"同日有两场，请选择","requirements":[{"text":"场次天气","kind":"external_fact","status":"missing","evidenceIds":[]}]}"# : #"{"decision":"continue","reasonType":"lookup_missing","nextStep":"核对剩余事实","requirements":[{"text":"完整回答","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#)
                }
                if input.iteration == 0 { return calls([fc("initial")]) }
                answers += 1
                return answer(mode == "limit-reworded" ? "已有结果保留。（第 \(answers) 稿）" : "已有结果保留。")
            }
            let result = try await AgentLoop(transport: transport, tools: loopTools(log), budget: budget, latestUserMessage: "读这个页面").run()
            assert(log.performed.count == 1 && !result.text.contains("已有结果保留"), "rejected or unchecked draft must not be final: \(result.text)")
            assert(mode == "ambiguity" ? result.text.contains("同日有两场") : result.text.contains(limited ? "任务尚未完成" : "未能完成结果核对"))
            assert(result.finalRound?.text == result.text)
            assert(checks == (mode == "limit-reworded" ? 3 : 1), "\(mode): \(checks) checks")
            assert(answers == (limited ? 3 : 1), "\(mode): \(answers) answers; the correction allowance is the same either way")
            // A check that judged the answer keeps its verdict; one that gave none (failed, unreadable, or it
            // tried a tool) leaves the delivered answer "unverified" (2026-11-10, shared completion receipt).
            assert(result.completion?.outcome == (mode == "ambiguity" ? "needs_user" : limited ? "partial" : "unverified"), "\(mode): \(result.completion?.outcome ?? "nil")")
            assert(budget.used.providerCalls == transport.requests.count)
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
        do {
            var performed = 0
            let slowTools = AgentLoopTools(definitions: [PhoneReadHistory.definition], instructions: "", perform: { _ in
                do { try await Task.sleep(nanoseconds: 300_000_000); try PhoneExecutionScope.check(); performed += 1 }
                catch { return PhoneToolResult(output: PhoneToolEnvelope.failure("ABORTED", "cancelled")) }
                return PhoneToolResult(output: PhoneToolEnvelope.success("late"))
            })
            let start = Date()
            let result = try await AgentLoop(transport: ScriptedTransport { _ in calls([fc("slow", "read_history")]) }, tools: slowTools, budget: PhoneRunBudget(deadlineMs: 60_030), latestUserMessage: "q").run()
            assert(result.stop == .budget && Date().timeIntervalSince(start) < 0.2)
            try await Task.sleep(nanoseconds: 320_000_000)
            assert(performed == 0 && result.calls.first?.code == "BUDGET_EXHAUSTED")
            // A deliberately non-cooperative adapter must not keep the loop waiting.
            let start2 = Date()
            do {
                _ = try await PhoneDeadline.run(seconds: 0.02) {
                    await withCheckedContinuation { continuation in
                        DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { continuation.resume(returning: "late") }
                    }
                }
                assertionFailure("deadline missing")
            } catch is PhoneDeadline.Reached { assert(Date().timeIntervalSince(start2) < 0.2) }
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
            assert(transport.requests.count == 6 && log.performed.count == 6 && log.records.count == 6)
        }

        // 2. 32 calls per response run; 33 are refused before any side effect; a reused call id is refused.
        do {
            let log = Log()
            var first = true
            let ok = ScriptedTransport { request in if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"response","kind":"response","status":"met","evidenceIds":[]}]}"#) }; if first { first = false; return calls((0..<32).map { fc("k\($0)", "read_history", #"{"limit":\#($0 + 1)}"#) }) }; return answer("好了") }
            let outcome = try await AgentLoop(transport: ok, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "q").run()
            assert(outcome.text == "好了" && log.performed.count == 32)
            let tooMany = ScriptedTransport { _ in calls((0..<33).map { fc("m\($0)") }) }
            let log2 = Log()
            do { _ = try await AgentLoop(transport: tooMany, tools: loopTools(log2), budget: PhoneRunBudget(), latestUserMessage: "q").run(); assertionFailure("33 calls admitted") }
            catch { assert(log2.performed.isEmpty); assert(error is MeloError && error.localizedDescription.contains("过多工具调用"), "the user reads why, not an internal error number: \(error)") }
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
            assert(outcome.stop == .toolLimit && (outcome.text.contains("工具连续几轮失败") || outcome.text.contains("tools failed several rounds in a row")) && !outcome.text.contains("REPEATED_TOOL_FAILURE"), outcome.text)
            assert(log.performed.count == 2 && log.records.map(\.code) == ["TIMEOUT", "TIMEOUT", "REPEATED_FAILURE"])
            assert(transport.requests.count == 3, "failure termination must not spend another model request")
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

        // The checkpoint separates adopted amendments (goal) from notes still
        // in the queue. A member consults the queue before every dispatch.
        for restriction in ["不要联网", "不要使用任何工具"] {
            let goal = try PhoneGoalState("research")
            assert(goal.reserveSupplement(restriction))
            let queue = PhoneSupplements(resumeGoal: try goal.resumeData())
            assert(queue.restore(["a later note"], draft: "") == nil)
            assert(queue.requiresReview && !queue.allows("native_web_search") && !queue.allows("open_url"))
            assert(queue.allows("read_history") == (restriction == "不要联网"))
            assert(queue.admit("another note") { _ in })
            assert(!queue.allows("open_url"))
            let log = Log()
            var member = hooks(log)
            member.liveToolAllowed = { queue.allows($0) }
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"source","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
                assert(request.leadWithheld.contains("native_web_search"))
                return request.iteration == 0 ? calls([fc("denied")]) : answer("No calls.")
            }
            let loop = AgentLoop(transport:transport, tools:loopTools(log), budget:PhoneRunBudget(), latestUserMessage:"Read the source", hooks:member)
            loop.nativeSearchAvailable = true
            _ = try await loop.run()
            assert(!transport.requests.isEmpty && log.performed.isEmpty)
            assert(queue.used.isEmpty && queue.end() == ["a later note", "another note"])
        }

        do {
            let local = PhoneSupplements()
            assert(local.add("不要使用本地工具，请联网搜索"))
            assert(local.requiresReview && !local.allows("read_history") && local.allows("native_web_search"))
            assert(local.add("不要联网"))
            assert(!local.allows("native_web_search") && !local.allows("read_history"))
            let original = try PhoneGoalState("不要联网")
            let resumed = PhoneSupplements(resumeGoal: try original.resumeData())
            assert(resumed.restore([], draft: "") == nil && resumed.requiresReview)
            assert(!resumed.allows("open_url") && resumed.allows("read_history"))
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
            enabled = true
            assert(queue.add("不要联网"))
            assert(!gate.permits("native_web_search") && !gate.permits("image_generation"))
            assert(gate.permits("calculator") && gate.permits("read_history"))
            assert(!gate.narrowed { _ in true }.permits("native_web_search"))
        }

        // Re-reading a numbered original and restating the admitted grouping
        // leave the plan intact. A new grouping stops only the image requests.
        do {
            var plan = ImageTaskPlan(action: .edit, references: [ImageReference(id:"a"), ImageReference(id:"b")])
            plan.separately = true
            let prompt = "逐张调亮这些照片"
            let queue = PhoneSupplements(history: [ChatMessage(role:"user",content:prompt)], imagePlan:plan)
            assert(queue.allows("image_generation"))
            assert(queue.add("仍然分别处理"))
            assert(queue.allows("image_generation"))
            assert(queue.add("合成一张"))
            assert(!queue.allows("image_generation") && queue.imagePlanChanged)
            assert(queue.allows("calculator"))
            let restored = PhoneSupplements(history: [ChatMessage(role:"user",content:prompt)], imagePlan:plan)
            assert(restored.restore(queue.queued,draft:"") == nil)
            assert(restored.imagePlanChanged && !restored.allows("image_generation"))
            var access = PhoneTurnAccess(history: [])
            access.narrowInitial("请生成两张海报")
            assert(access.allowed(["image_generation"]).contains("image_generation"))
        }

        // A team member has no take hook. It sees the lead's revocations
        // before the next tool and before the next hosted search request.
        do {
            let queue = PhoneSupplements()
            var sent: [Int] = [], delivered: [Int] = []
            for batch in [0..<2, 2..<3] {
                let results = await queue.imageBatch(batch) { index in
                    sent.append(index)
                    if sent.count == 2 { assert(queue.add("不要再用任何工具")) }
                    await Task.yield()
                    return index
                }
                for (_,result) in results {
                    if case .success(let index) = result { delivered.append(index) }
                }
            }
            assert(sent.sorted() == [0,1] && delivered.sorted() == [0,1])
            assert(queue.end() == ["不要再用任何工具"])
        }

        for restriction in ["不要联网", "不要使用 任何工具"] {
            let queue = PhoneSupplements()
            let log = Log()
            var member = hooks(log)
            member.liveToolAllowed = { queue.allows($0) }
            member.onToolCall = { record in
                log.records.append(record)
                if log.records.count == 1 { assert(queue.add(restriction)) }
            }
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"source","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
                if request.iteration == 0 { return calls([fc("local","read_history","{}"),fc("denied")]) }
                assert(request.leadWithheld.contains("native_web_search"))
                assert(request.leadWithheld.contains("open_url"))
                assert(request.leadWithheld.contains("image_generation"))
                let body = request.scopedBody(["tools":[["type":"web_search"], ["type":"image_generation"]],
                    "tool_choice":["type":"image_generation"], "instructions":ChatGPTRequest.imageCapability], responses:true)
                let remaining = body["tools"] as? [[String:Any]] ?? []
                assert(!remaining.contains { ($0["type"] as? String) == "web_search" })
                assert(!remaining.contains { ($0["type"] as? String) == "image_generation" })
                assert(body["tool_choice"] == nil || body["tool_choice"] as? String == "auto")
                assert(!(body["instructions"] as? String ?? "").contains("image_generation"))
                return answer("No other calls.")
            }
            let loop = AgentLoop(transport:transport, tools:loopTools(log), budget:PhoneRunBudget(), latestUserMessage:"Read the source", hooks:member)
            loop.nativeSearchAvailable = true
            _ = try await loop.run()
            assert(log.performed.map(\.callID) == ["local"])
            assert(log.records.last?.executed == false && log.records.last?.code == "REQUEST_SUPERSEDED")
            assert(transport.requests.count >= 2)
            assert(queue.requiresReview && queue.used.isEmpty && queue.queued == [restriction])
            assert(queue.allows("read_history") == (restriction == "不要联网"))
            assert(queue.end() == [restriction])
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
            let resumed = PhoneSupplements()
            assert(resumed.restore(["不要把我的请求发给搜索引擎"], draft:"") == nil)
            assert(resumed.requiresReview && !resumed.allows("native_web_search") && resumed.allows("open_url"))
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

        // A supplement must fit intact. The model sees the wrapper, the
        // review goal consumes only the original user text.
        do {
            let queue = PhoneSupplements()
            let full = String(repeating: "长", count: 4000)
            assert(!queue.add(full + "不要联网") && queue.queued.isEmpty)
            assert(queue.add(full))
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"poem","kind":"response","status":"met","evidenceIds":[]}]}"#) }
                return answer("按补充写好了")
            }
            var hooks = AgentLoopHooks()
            hooks.takeSupplements = { queue.take() }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "写诗", hooks: hooks).run()
            assert(queue.used == [full] && outcome.text == "按补充写好了")
            assert(transport.requests.contains { $0.goalReview != nil })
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
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"poem","kind":"response","status":"met","evidenceIds":[]}]}"#) }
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
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"response","kind":"response","status":"met","evidenceIds":[]}]}"#) }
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

        // 9. finalize: uncertainty rules only for verification intents; CORRECTED / VERIFIED / skipped paths.
        do {
            let factual = AgentLoop.classify("东京塔有多高？", history: [])
            let creative = AgentLoop.classify("帮我写一首关于秋天的诗", history: [])
            assert(factual.taskType == "factual" && AgentLoop.prepareInstructions("base", classification: factual).hasSuffix(PhoneUncertainty.rules))
            assert(AgentLoop.prepareInstructions("base", classification: creative) == "base" && AgentLoop.prepareInstructions("base", classification: nil) == "base")

            func verify(_ verdict: [String: String], classification: PhoneIntent.Classification, reply: String) async throws -> (AgentLoopOutcome, ScriptedTransport) {
                var n = 0
                let transport = ScriptedTransport { request in
                    if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"height","kind":"external_fact","status":"met","evidenceIds":["v1"]}]}"#) }
                    n += 1; return n == 1 ? calls([fc("v1", "open_url", #"{"url":"https://example.com/tower"}"#)]) : answer(reply)
                }
                transport.completeReply = { system, _ in
                    if system == c.intentFallbackSystemPrompt { return "Factual" }
                    return String(data: try! JSONSerialization.data(withJSONObject: verdict), encoding: .utf8)!
                }
                let tools = loopTools(Log()) { pageFixture($0, text: "Tokyo Tower: 东京塔高 333 米，1958 年建成。") }
                let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "东京塔有多高？",
                                                  verification: AgentVerification(question: "东京塔有多高？", classification: classification)).run()
                return (outcome, transport)
            }
            let corrected = try await verify(["verdict": "CORRECTED", "evidenceId": "tool:v1", "evidenceQuote": "333 米", "originalClaim": "东京塔高 330 米。", "correction": "东京塔高 333 米。"], classification: factual, reply: "东京塔高 330 米。\n[UNCERTAIN: 东京塔的确切高度]")
            assert(corrected.0.text == "东京塔高 333 米。" && corrected.0.verification?.verdict == "CORRECTED" && corrected.1.completions.count == 1)
            let request = corrected.1.completions[0]
            assert(request.system == c.verifierSystemPrompt && request.messages.map(\.role) == ["user", "assistant", "user"] && request.messages[2].content.contains("\"id\":\"tool:v1\""))
            let verified = try await verify(["verdict": "VERIFIED", "evidenceId": "tool:v1", "evidenceQuote": "333 米"], classification: factual, reply: "东京塔高 333 米。\n[UNCERTAIN: 高度]")
            assert(verified.0.text == "东京塔高 333 米。" && verified.0.verification?.verdict == "VERIFIED")
            let unsupported = try await verify(["verdict": "VERIFIED", "evidenceId": "tool:v1", "evidenceQuote": "999 米"], classification: factual, reply: "东京塔高 333 米。\n[UNCERTAIN: 高度]")
            assert(!unsupported.0.text.contains("333") && unsupported.0.completion?.outcome != "completed", "a quote missing from the evidence is not support")
            let notNeeded = try await verify(["verdict": "VERIFIED"], classification: creative, reply: "秋风起。\n[UNCERTAIN: 季节]")
            assert(notNeeded.0.text == "秋风起。" && notNeeded.1.completions.isEmpty, "the marker is removed, no verifier call for creative work")
            let ambiguous = try await verify(["verdict": "VERIFIED", "evidenceId": "tool:v1", "evidenceQuote": "1958 年"], classification: PhoneIntent.Classification(taskType: nil, riskLevel: "normal"), reply: "1958 年建成。\n[UNCERTAIN: 年份]")
            assert(ambiguous.1.completions.map(\.system) == [c.verifierSystemPrompt] && ambiguous.0.verification?.verdict == "VERIFIED", "ambiguous wording uses the local fallback without an extra model call")
            // An exhausted budget prevents another request; it does not verify the flagged claim.
            var clock = 0.0
            let late = ScriptedTransport { _ in clock = AgentLoopContract.shared.deadlineMs + 60_000; return answer("答案\n[UNCERTAIN: 数字]") }
            let lateOutcome = try await AgentLoop(transport: late, tools: nil, budget: PhoneRunBudget(now: { clock }), latestUserMessage: "q", verification: AgentVerification(question: "q", classification: factual)).run()
            assert(!lateOutcome.text.contains("答案") && late.completions.isEmpty)
            assert(lateOutcome.verification?.verdict == "UNVERIFIED" && lateOutcome.verification?.reason == "budget-exhausted")
            assert(lateOutcome.completion?.outcome != "completed" && lateOutcome.completion?.reason == "GOAL_CLAIM_UNVERIFIED")
        }

        // 2026-11-10 latency audit: the completion check judges the claim an answer
        // flags as uncertain, so finalize sends no verifier request of its own.
        do {
            let factual = AgentLoop.classify("东京塔有多高？", history: [])
            func merged(_ claim: String, reply: String = "东京塔高 330 米。\n[UNCERTAIN: 东京塔的确切高度]", context: [String] = []) async throws -> (AgentLoopOutcome, ScriptedTransport) {
                var n = 0
                let transport = ScriptedTransport { input in
                    if let review = input.goalReview {
                        let payload = object((review["messages"] as? [[String: String]])?.first?["content"] ?? "{}")
                        assert(payload["uncertainClaim"] as? String == "东京塔的确切高度", "the flagged claim travels with the check")
                        assert((review["systemPrompt"] as? String ?? "").contains("uncertainClaim"))
                        return answer(#"{"decision":"complete","evaluationValid":true,"needsEvaluation":false,"turnKind":"task","reasonType":"fulfilled","reason":"ok","nextStep":"","requirements":[{"text":"height","kind":"external_fact","status":"met","evidenceIds":["v1"]}]"# + claim + "}")
                    }
                    n += 1
                    return n == 1 ? calls([fc("v1", "open_url", #"{"url":"https://example.com/tower"}"#)]) : answer(reply)
                }
                transport.completeReply = { _, _ in #"{"verdict":"VERIFIED","evidenceId":"tool:v1","evidenceQuote":"333 米"}"# }
                let tools = loopTools(Log()) { pageFixture($0, text: "Tokyo Tower: 东京塔高 333 米，1958 年建成。") }
                let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "东京塔有多高？",
                                                  verification: AgentVerification(question: "东京塔有多高？", classification: factual, contextBlocks: context)).run()
                return (outcome, transport)
            }
            let corrected = try await merged(#","claim":{"verdict":"CORRECTED","evidenceId":"v1","evidenceQuote":"333 米","originalClaim":"东京塔高 330 米。","correction":"东京塔高 333 米。"}"#)
            assert(corrected.0.text == "东京塔高 333 米。" && corrected.0.verification?.verdict == "CORRECTED" && corrected.0.verification?.reason == "completion-check", corrected.0.text)
            assert(corrected.1.completions.isEmpty, "no separate verifier request")
            let invented = try await merged(#","claim":{"verdict":"VERIFIED","evidenceId":"v1","evidenceQuote":"999 米"}"#)
            assert(!invented.0.text.contains("330") && invented.0.completion?.outcome != "completed" && invented.1.completions.isEmpty, "a quote that is not in the evidence leaves the claim unverified")
            // A check that did not judge the claim leaves the verifier request in place.
            let unjudged = try await merged("")
            assert(unjudged.1.completions.count == 1 && unjudged.0.verification?.verdict == "VERIFIED" && unjudged.0.text == "东京塔高 330 米。")
            // 2026-11-10 audit. The check reads this turn's observations only. A claim it could not verify
            // may still rest on the memory or knowledge the answer drew on, which only the verifier reads:
            // with such context the verifier is asked, as before the merge; without it nothing more is sent.
            let unverified = #","claim":{"verdict":"UNVERIFIED","evidenceId":"","evidenceQuote":""}"#
            let withMemory = try await merged(unverified, context: ["Memory: 东京塔高 333 米。"])
            assert(withMemory.1.completions.isEmpty && withMemory.0.completion?.outcome != "completed" && !withMemory.0.text.contains("330"), "\(withMemory.1.completions.count) \(String(describing: withMemory.0.verification))")
            let withoutMemory = try await merged(unverified)
            assert(withoutMemory.1.completions.isEmpty && withoutMemory.0.verification?.verdict == "UNVERIFIED" && withoutMemory.0.verification?.reason == "completion-check")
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
                    if input.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"pages","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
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

        // A3: the actual verifier request cannot recover disabled source text.
        do {
            var agent = AgentProfile(id: "main", name: "main", subtitle: "", symbol: "star", instructions: "persona")
            agent.contextSources = .object(["knowledge": .bool(false), "projects": .bool(false)])
            let context = ConversationContext.resolve(agent: agent, project: PersonalProject(id: "p", name: "PRIVATE_PROJECT", goal: "PRIVATE_GOAL"), notes: [KnowledgeNote(id: "secret", title: "private", content: "PRIVATE_KNOWLEDGE")], query: "东京塔多高？")
            let transport = ScriptedTransport { _ in answer("东京塔高 333 米。\n[UNCERTAIN: 高度]") }
            transport.completeReply = { _, _ in "{\"verdict\":\"UNVERIFIED\"}" }
            _ = try await AgentLoop(transport: transport, tools: nil, budget: PhoneRunBudget(), latestUserMessage: "东京塔多高？", verification: AgentVerification(question: "东京塔多高？", classification: PhoneIntent.Classification(taskType: "factual", riskLevel: "normal"), contextBlocks: context.evidence + ["Public evidence: Tokyo Tower is 333 metres high."])).run()
            assert(transport.completions.count == 1)
            assert(!transport.completions.flatMap { $0.messages }.contains { $0.content.contains("PRIVATE_") })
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
            var work = 0, reports = 0, checks = 0
            let partial = ScriptedTransport { request in
                if (request.goalReview?["systemPrompt"] as? String ?? "").contains("execution allowance is ending") { reports += 1; return answer("Found the concert in Sydney. Ticket availability remains unknown.") }
                if request.goalReview != nil { checks += 1; return answer(#"{"decision":"partial","requirements":[{"text":"ticket availability","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
                work += 1; return calls([fc("calendar")])
            }
            let done = try await PhoneMemberLimits.$current.withValue(.init(iterations: 1, tokens: 32000, timeoutMs: 180000)) {
                try await AgentLoop(transport: partial, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "Find concert tickets").run()
            }
            assert(work == 1 && reports == 1 && checks == 1 && done.completion?.outcome == "partial" && done.completion?.reason == "LIMIT_DELIVERED")
            assert(!done.text.contains("Found the concert in Sydney") && done.text.contains("ticket availability"))
        }

        // 2026-11-10 audit. A member's own stop ends that member, not the reply. Three failed
        // rounds of the research member used to end the whole reply with the stop message; the
        // lead now gets the handoff and answers.
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true
            var leads = 0, memberRounds = 0, writeUps = 0, handoff = ""
            let transport = ScriptedTransport { request in
                if (request.goalReview?["systemPrompt"] as? String ?? "").contains("execution allowance is ending") { writeUps += 1; return answer("None of the venue pages could be loaded.") }
                if request.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"venue hours","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
                if request.internalJob != nil { memberRounds += 1; return calls([fc("read-\(memberRounds)", "open_url", #"{"url":"https://a.example/page-\#(memberRounds)"}"#)]) }
                leads += 1
                if leads == 1 { return calls([fc("route", "route_task", #"{"role":"research","task":"Read the venue page for today's hours","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                if case .toolRound(_, let outputs)? = request.transcript.last { handoff = outputs.first?.modelOutput ?? "" }
                return answer("I could not open the venue page, so today's hours are unconfirmed.")
            }
            let tools = loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.failure("LOAD_FAILED", "The page could not be loaded.")) }
            let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "What are the venue's hours today?", hooks: h).run()
            assert(leads == 2 && outcome.text.contains("venue hours") && !outcome.text.contains("I could not open the venue page"), "the lead answers after its member stopped: leads \(leads), \(outcome.text)")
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
                if request.goalReview != nil { return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"hours","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#) }
                assert(request.internalJob == nil, "a refused assignment starts no member")
                leads += 1
                if case .toolRound(_, let outputs)? = request.transcript.last { refusals += outputs.map(\.modelOutput) }
                if leads == 1 { return calls([fc("r1", "route_task", #"{"role":"nobody","task":"Read the venue page","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                if leads == 2 { return calls([fc("r2", "route_task", #"{"role":"research","task":"Read the venue page","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#), fc("r3", "route_task", #"{"role":"research","task":"Read the forecast","scope":"step","benefit":{"kind":"specialized_context","reason":"Use an isolated context for this independent fixture assignment."}}"#)]) }
                return answer("I could not assign the lookups.")
            }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(), latestUserMessage: "Check the venue hours and the forecast", hooks: h).run()
            assert(!outcome.text.contains("I could not assign the lookups.") && outcome.completion?.outcome != "completed" && log.performed.isEmpty, outcome.text)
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
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"create reminder","kind":"external_effect","status":"met","evidenceIds":["fixed"]}]}"#) }
                rounds += 1
                if rounds == 1 { return calls([fc("bad", "reminders_create", "{}")]) }
                if rounds == 2 { return calls([fc("fixed", "reminders_create", #"{"title":"Call the venue"}"#)]) }
                return answer("The reminder is saved.")
            }
            let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Remind me to call the venue", hooks: h).run()
            assert(outcome.text == "The reminder is saved." && log.performed.map(\.callID) == ["bad", "fixed"], "\(outcome.text) \(log.performed.map(\.callID))")
            assert(inFlight.contains("reminders_create") && inFlight.last! == nil, "the write is marked while it runs and cleared after: \(inFlight)")
            assert(AgentLoop.refusedBeforeStart.isSuperset(of: ["INVALID_ARGS", "CAPABILITY_DENIED", "UNKNOWN_TOOL", "PERMISSION_DENIED"]) && !AgentLoop.refusedBeforeStart.contains("UNKNOWN") && !AgentLoop.refusedBeforeStart.contains("TIMEOUT"))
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
        // Observations cross the JS bridge with every check, and one call accepts 2 000 000 bytes.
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
            assert(incomplete?.outcome == "unverified" && incomplete?.reason == "GOAL_CHECK_TRUNCATED")
            var huge: [[String:Any]] = [["text":String(repeating:"\n", count:650_000)]]
            assert(AgentLoop.retainObservations(&huge) == 1 && huge.first?["historyTruncated"] as? Bool == true)
            assert(huge.first?["type"] as? String == "history_gap")
            var normal: [[String:Any]] = [["text":"partial excerpt", "truncated":true]]
            assert(AgentLoop.retainObservations(&normal) == 0 && normal.first?["historyTruncated"] == nil)
            // Through the loop, with the reader's real result shape: sixty full pages are 2.9 MB of
            // observations, which the bridge refused; the reply then failed at its final check.
            let log = Log()
            var reads = 0, checked = 0
            let transport = ScriptedTransport { request in
                if request.goalReview != nil {
                    checked += 1
                    let bytes = (try? JSONSerialization.data(withJSONObject: request.goalReview ?? [:]).count) ?? 0
                    assert(bytes < 2_000_000, "the check request stays inside the bridge limit: \(bytes)")
                    return answer(#"{"decision":"partial","reasonType":"unavailable","requirements":[{"text":"summary","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#)
                }
                reads += 1
                return reads <= 60 ? calls([fc("read-\(reads)", "open_url", #"{"url":"https://a.example/long-\#(reads)"}"#)]) : answer("Summary of the pages.")
            }
            let tools = loopTools(log) { call in
                let url = object(call.arguments)["url"] as? String ?? ""
                return PhoneToolResult(output: WebPageText.envelope(WebPageText.openResult(url: url, finalURL: url, title: "Long page", description: "", text: page, page: 1)))
            }
            var h = hooks(log); h.maxTaskIterations = 80
            let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(), latestUserMessage: "Summarise the long pages", hooks: h).run()
            assert(outcome.completion?.reason == "GOAL_CHECK_TRUNCATED" && outcome.completion?.outcome == "unverified")
            assert(!outcome.text.contains("Summary of the pages") && !outcome.text.isEmpty && log.performed.count == 60 && checked == 0, "\(outcome.text.prefix(60)) reads \(log.performed.count) checks \(checked)")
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
            let transport = ScriptedTransport { request in if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"self_contained","turnKind":"answer","requirements":[{"text":"response","kind":"response","status":"met","evidenceIds":[]}]}"#) }; n += 1; return n <= 2 ? calls([fc("mm\(n)")]) : answer("成员完成") }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(Log()), budget: member, latestUserMessage: "q").run()
            assert(outcome.text == "成员完成" && turn.used.toolCalls == 6 && turn.used.providerCalls == 4 && team.used.toolCalls == 2)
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
        // actual tool rounds, complete with forty; checks never consume rounds.
        for rounds in [6, 40] {
            let log = Log(); var work = 0, reports = 0, checks = 0
            let transport = ScriptedTransport { input in
                let system = input.goalReview?["systemPrompt"] as? String ?? ""
                if system.contains("execution allowance is ending") {
                    reports += 1; assert(input.outputLimit == 8192)
                    let rows = input.goalReview?["messages"] as? [[String: String]] ?? []
                    let evidence = object(rows.first?["content"] ?? "")["observations"] as? [[String: Any]] ?? []
                    assert(evidence.contains { $0["id"] as? String == "concert-1" })
                    assert(evidence.contains { ($0["text"] as? String ?? "").contains("Harbour Halloween Walk") })
                    return answer("悉尼 31 日 Harbour Halloween Walk，18:00 开始。\n\n未核实：结束时间。下一步：核对官方页面。")
                }
                if input.goalReview != nil {
                    checks += 1
                    return answer(rounds == 6
                        ? #"{"decision":"continue","reasonType":"lookup_missing","nextStep":"核对结束时间","requirements":[{"text":"当天活动","kind":"external_fact","status":"met","evidenceIds":["concert-3:source:0"]},{"text":"完整开放时间","kind":"external_fact","status":"missing","evidenceIds":[]}],"supportedPassages":[{"text":"悉尼 31 日 Harbour Halloween Walk，18:00 开始。","evidenceId":"concert-3:source:0","evidenceQuote":"悉尼 31 日 Harbour Halloween Walk，18:00 开始。"}]}"#
                        : #"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"当天活动","kind":"external_fact","status":"met","evidenceIds":["concert-3"]},{"text":"完整开放时间","kind":"external_fact","status":"met","evidenceIds":["concert-7"]}]}"#)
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
            assert(log.performed.count == (rounds == 6 ? 6 : 7)); assert(checks == 1)
            assert(transport.requests.count == (rounds == 6 ? 8 : 9))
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
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"summary","kind":"external_fact","status":"met","evidenceIds":["read"]}]}"#) }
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
            let written = "The sky is blue because air scatters the short blue wavelengths of sunlight more than the long red ones."
            let question = "Explain in one sentence why the sky is blue."
            func isDelivery(_ request: AgentLoopRequest) -> Bool { (request.goalReview?["systemPrompt"] as? String ?? "").hasPrefix("The execution allowance is ending") }
            func kinds(_ transport: ScriptedTransport) -> [String] { transport.requests.map { $0.goalReview == nil ? "loop" : isDelivery($0) ? "delivery" : "check" } }
            func limitRun(reply: String = written, check: @escaping () throws -> AgentRound) async throws -> (AgentLoopOutcome, ScriptedTransport, Log) {
                let log = Log()
                let transport = ScriptedTransport { request in
                    if request.goalReview != nil {
                        if isDelivery(request) { return answer("Confirmed results: none.\n\nMissing: everything.\n\nNext steps: ask again.") }
                        return try check()
                    }
                    // This answer uses up the allowance for work; the delivery reserve is all that is left.
                    return AgentRound(text: reply, inputTokens: 31_000)
                }
                let outcome = try await AgentLoop(transport: transport, tools: loopTools(log), budget: PhoneRunBudget(maxInputTokens: 40_000), latestUserMessage: question,
                                                  verification: AgentVerification(question: question, classification: AgentLoop.classify("东京塔有多高？", history: [])), hooks: hooks(log)).run()
                return (outcome, transport, log)
            }
            let complete = #"{"decision":"complete","evaluationValid":true,"needsEvaluation":false,"turnKind":"answer","reasonType":"self_contained","reason":"Answered.","requirements":[{"text":"explanation","kind":"response","status":"met","evidenceIds":[]}]}"#
            let (checked, checkedTransport, checkedLog) = try await limitRun { answer(complete) }
            assert(kinds(checkedTransport) == ["loop", "check"], "no request asked the model to write the answer again: \(kinds(checkedTransport))")
            assert(checked.text == written && checked.stop == .deliveredLimit, checked.text)
            assert(checked.completion?.outcome == "completed" && checked.completion?.reason == "LIMIT_DELIVERED", "\(String(describing: checked.completion))")
            // The check at the limit is a step of the record: running while it is asked, closed with its result.
            let delivery = checkedLog.stages.filter { $0.id == "limit:delivery" }
            assert(delivery.map(\.status) == ["running", "completed"] && delivery.last?.output == "已通过核对", "\(delivery)")
            // When the check cannot run, the unsupported candidate is withdrawn without a rewrite request.
            let (unchecked, uncheckedTransport, uncheckedLog) = try await limitRun { throw MeloError.message("fixture: the check request failed") }
            assert(kinds(uncheckedTransport) == ["loop", "check"], "\(kinds(uncheckedTransport))")
            assert(!unchecked.text.contains(written) && unchecked.text.contains("could not be checked"), unchecked.text)
            assert(unchecked.completion?.outcome == "unverified", "\(String(describing: unchecked.completion?.outcome))")
            assert(uncheckedLog.stages.last { $0.id == "limit:delivery" }?.output == "未能完成核对，仅交付可确认内容")
            // A team member runs the same loop under its own token allowance: its written answer is delivered too.
            let memberLog = Log()
            let memberTransport = ScriptedTransport { request in
                if request.goalReview != nil { return isDelivery(request) ? answer("Confirmed results: none.") : answer(complete) }
                return AgentRound(text: written, inputTokens: 22_000, outputTokens: 500)   // past the member's allowance for work (about 19 760 of 32 000)
            }
            let member = try await PhoneMemberLimits.$current.withValue(PhoneMemberLimits(iterations: 6, tokens: 32_000, timeoutMs: 180_000)) {
                try await AgentLoop(transport: memberTransport, tools: loopTools(memberLog), budget: PhoneRunBudget(), latestUserMessage: question, hooks: hooks(memberLog)).run()
            }
            assert(kinds(memberTransport) == ["loop", "check"] && member.text == written && member.stop == .deliveredLimit, "\(kinds(memberTransport)) \(member.text)")
            // The loop's own uncertainty marker never rides along, also when a note follows the answer.
            let (marked, _, _) = try await limitRun(reply: written + "\n[UNCERTAIN: the exact wavelengths]") { throw MeloError.message("fixture: the check request failed") }
            assert(!marked.text.contains(written) && !marked.text.contains("UNCERTAIN"), marked.text)
            // 2026-11-10 pre-push review: the claim that marker flags is not dropped with it. A claim nothing
            // judged is marked as not verified, and the delivery's own note comes after that.
            assert(marked.text.contains("could not be checked") && marked.verification?.reason == "limit-delivery", marked.text)

            // The check at the limit judges the flagged claim like any completion check, and its verdict is
            // applied to the answer that is delivered. The marker used to be removed before the check, so the
            // claim was never judged and a wrong figure reached the user as written.
            func claimRun(_ claim: String?) async throws -> (AgentLoopOutcome, ScriptedTransport) {
                var step = 0
                let transport = ScriptedTransport { request in
                    if let review = request.goalReview {
                        if isDelivery(request) { return answer("Confirmed results: rewritten.") }
                        guard let claim else { throw MeloError.message("fixture: the check request failed") }
                        let payload = object((review["messages"] as? [[String: String]])?.first?["content"] ?? "{}")
                        assert(payload["uncertainClaim"] as? String == "东京塔的确切高度", "the delivery check is asked about the flagged claim: \(String(describing: payload["uncertainClaim"]))")
                        return answer(#"{"decision":"complete","evaluationValid":true,"needsEvaluation":false,"turnKind":"task","reasonType":"fulfilled","reason":"ok","nextStep":"","requirements":[{"text":"height","kind":"external_fact","status":"met","evidenceIds":["v1"]}]"# + claim + "}")
                    }
                    step += 1
                    if step == 1 { return AgentRound(text: "", calls: [fc("v1", "open_url", #"{"url":"https://example.com/tower"}"#)], echo: .none, inputTokens: 0) }
                    // Writing the answer uses up the allowance for work; the delivery reserve is all that is left.
                    return AgentRound(text: "东京塔高 330 米。\n[UNCERTAIN: 东京塔的确切高度]", inputTokens: 31_000)
                }
                transport.completeReply = { _, _ in #"{"verdict":"VERIFIED","evidenceId":"tool:v1","evidenceQuote":"333 米"}"# }
                let tools = loopTools(Log()) { pageFixture($0, text: "Tokyo Tower: 东京塔高 333 米，1958 年建成。") }
                let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(maxInputTokens: 40_000), latestUserMessage: "东京塔有多高？",
                                                  verification: AgentVerification(question: "东京塔有多高？", classification: AgentLoop.classify("东京塔有多高？", history: []))).run()
                assert(transport.completions.isEmpty, "an answer delivered at a limit makes no verification request of its own")
                return (outcome, transport)
            }
            let (fixed, fixedTransport) = try await claimRun(#","claim":{"verdict":"CORRECTED","evidenceId":"v1","evidenceQuote":"333 米","originalClaim":"东京塔高 330 米。","correction":"东京塔高 333 米。"}"#)
            assert(kinds(fixedTransport) == ["loop", "loop", "check"], "the answer is not rewritten: \(kinds(fixedTransport))")
            assert(fixed.stop == .deliveredLimit && fixed.text == "东京塔高 333 米。", "the correction is applied and the marker is gone: \(fixed.text)")
            assert(fixed.verification?.verdict == "CORRECTED" && fixed.verification?.reason == "completion-check" && fixed.completion?.reason == "LIMIT_DELIVERED", "\(String(describing: fixed.verification))")
            let (doubted, _) = try await claimRun(#","claim":{"verdict":"UNVERIFIED","evidenceId":"","evidenceQuote":""}"#)
            assert(!doubted.text.contains("330") && doubted.verification?.verdict == "UNVERIFIED" && doubted.completion?.outcome != "completed", doubted.text)
            let (missingClaim, missingClaimTransport) = try await claimRun("")
            assert(!missingClaim.text.contains("330") && missingClaim.verification?.verdict == "UNVERIFIED" && missingClaim.completion?.outcome != "completed", "a complete checker response without a claim verdict is not claim evidence")
            assert(kinds(missingClaimTransport) == ["loop", "loop", "check"] && missingClaimTransport.completions.isEmpty)
            let (unjudged, _) = try await claimRun(nil)
            assert(!unjudged.text.contains("330") && !unjudged.text.contains("UNCERTAIN") && unjudged.completion?.outcome == "unverified", unjudged.text)
            let (sure, _) = try await claimRun(#","claim":{"verdict":"VERIFIED","evidenceId":"v1","evidenceQuote":"333 米"}"#)
            assert(sure.text == "东京塔高 330 米。" && sure.verification?.verdict == "VERIFIED", sure.text)
        }
        // D1, the other half: an answer the check sent back is not pending. When the allowance then ends
        // the write-up comes from the evidence, and the rejected draft is not the fallback text.
        do {
            let log = Log()
            var step = 0
            let transport = ScriptedTransport { request in
                if let review = request.goalReview {
                    if (review["systemPrompt"] as? String ?? "").hasPrefix("The execution allowance is ending") { throw MeloError.message("fixture: the delivery request failed") }
                    return answer(#"{"decision":"continue","evaluationValid":true,"needsEvaluation":false,"reasonType":"lookup_missing","reason":"The price was not read.","nextStep":"Read the catalog.","requirements":[{"text":"price","kind":"external_fact","status":"missing","evidenceIds":[]}]}"#)
                }
                step += 1
                if step == 1 { return answer("REJECTED-DRAFT: Model A costs 999 AUD.") }
                if step == 2 { return calls([fc("read-1", "open_url", #"{"url":"https://fixture.invalid/catalog"}"#)]) }
                // The allowance for work ends with this response; the delivery reserve remains.
                return AgentRound(text: "", calls: [fc("read-2", "open_url", #"{"url":"https://fixture.invalid/catalog?page=2"}"#)], inputTokens: 31_000)
            }
            let tools = loopTools(log) { _ in PhoneToolResult(output: PhoneToolEnvelope.success(#"{"url":"https://fixture.invalid/catalog","text":"Catalog page 1: Model A, price 100 AUD, region AU, available now."}"#)) }
            let outcome = try await AgentLoop(transport: transport, tools: tools, budget: PhoneRunBudget(maxInputTokens: 40_000), latestUserMessage: "Read the catalog and tell me the price of Model A.", hooks: hooks(log)).run()
            assert(step == 3 && log.performed.map(\.callID) == ["read-1"], "\(step) \(log.performed.map(\.callID))")
            assert(transport.requests.contains { ($0.goalReview?["systemPrompt"] as? String ?? "").hasPrefix("The execution allowance is ending") }, "without a pending answer the delivery is written from the evidence")
            assert(!outcome.text.contains("REJECTED-DRAFT"), "the answer the check sent back is not delivered as if it stood: \(outcome.text)")
            assert(!outcome.text.contains("Catalog page 1") && !log.performed.isEmpty, "raw source output remains recorded without becoming an unchecked final answer: \(outcome.text)")
            // The failed write-up is a step of the record too.
            assert(log.stages.filter { $0.id == "limit:delivery" }.map(\.status) == ["running", "failed"])
        }

        // An image the model made in a response that also asked for tools belongs to the reply. Only the
        // last response's images were returned, so such an image was dropped without a word.
        do {
            let image = ImagePayload(data: Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==")!, mimeType: "image/png")
            var n = 0
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"picture and page","kind":"external_fact","status":"met","evidenceIds":["read"]}]}"#) }
                n += 1
                if n == 1 { var round = calls([fc("read")]); round.images = [image]; return round }
                return answer("Here is the picture, and the page says hello.")
            }
            let outcome = try await AgentLoop(transport: transport, tools: loopTools(Log()), budget: PhoneRunBudget(), latestUserMessage: "Draw a cat and read the page").run()
            assert(outcome.stop == .answered && outcome.finalRound?.images == [image], "\(String(describing: outcome.finalRound?.images.count))")
        }

        // A member starts only when the shared allocation rule allows it: what is left after the delivery
        // reserve and the lead's own reserve. The phone left the delivery reserve out, so a late member
        // could spend the tokens kept for the lead's answer.
        do {
            let log = Log()
            var h = hooks(log); h.internalRouting = true
            var leadRounds = 0, told = false
            let transport = ScriptedTransport { request in
                if request.goalReview != nil { return answer(#"{"decision":"complete","reasonType":"fulfilled","requirements":[{"text":"hours","kind":"external_fact","status":"met","evidenceIds":[]}]}"#) }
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
            assert(!lead.contains(ChatGPTRequest.routedSearchCapability), "revocation cannot ask a member to repeat the denied work")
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

        print("Agent loop tests passed: 10-call limit reply, 32-call batch and reused ids, budget (deadline/tokens/tool calls/timeout), repeat guard, envelopes and refusals, supplements without restart, condensation retry, cancellation trace, finalize verification, narrowed team budget, transcript rendering")
    }
}
