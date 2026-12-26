import Foundation

// Phone team rules beyond the shared contract: who may lead, the time budget
// actually stops a running member, cancellation starts nobody, and the reply
// never shows raw JSON. Counters prove which member calls happened.
func agent(_ id: String, canDelegate: Bool? = nil, targets: [String] = []) -> AgentProfile {
    var profile = AgentProfile(id: id, name: id.capitalized, subtitle: "", symbol: "sparkles", instructions: "")
    if let canDelegate { profile.collaboration = .object(["canDelegate": .bool(canDelegate), "delegateTargets": .array(targets.map { .string($0) })]) }
    return profile
}
final class Counter: @unchecked Sendable {
    private var values: [String] = []
    private let lock = NSLock()
    var calls: [String] { lock.lock(); defer { lock.unlock() }; return values }
    func add(_ value: String) { lock.lock(); values.append(value); lock.unlock() }
}

@main struct AgentTeamTests {
    static func main() async {
        // Lead rules follow the synced collaboration settings.
        let agents = [agent("main"), agent("scout"), agent("critic")]
        assert(AgentTeam.leadState(agent("melo"), agents: agents) == .delegateOff, "a phone-only Agent without collaboration settings cannot lead")
        assert(AgentTeam.leadState(agent("main", canDelegate: false, targets: ["scout"]), agents: agents) == .delegateOff)
        assert(AgentTeam.leadState(agent("main", canDelegate: true, targets: ["gone", "main"]), agents: agents) == .noTargets, "unknown targets and the lead itself are not members")
        let lead = agent("main", canDelegate: true, targets: ["critic", "scout"])
        assert(AgentTeam.leadState(lead, agents: agents) == .ready(["critic", "scout"]))
        let plan = try! AgentTeam.validate(templateID: "research-build-review", members: ["scout", "critic"])
        do { try AgentTeam.authorize(plan, lead: lead, agents: agents) } catch { assertionFailure("chosen members are allowed") }
        // User decision 2026-11-07: retired built-in lanes synced from old settings are no team members.
        let retiredAgents = agents + [agent("research"), agent("builder"), agent("writer")]
        assert(AgentTeam.leadState(agent("main", canDelegate: true, targets: ["research", "builder", "writer"]), agents: retiredAgents) == .noTargets, "only retired lanes listed: nobody to lead")
        assert(AgentTeam.leadState(agent("main", canDelegate: true, targets: ["research", "scout"]), agents: retiredAgents) == .ready(["scout"]), "a retired lane drops out, a user-created Agent stays")
        // Lists offer the default Agent and user-created ones; the Agent a chat already uses stays visible.
        let stored = AgentProfile.defaults + [agent("research"), agent("main"), agent("custom-1")]
        assert(AgentProfile.userFacing(stored).map(\.id) == ["melo", "main", "custom-1"], "\(AgentProfile.userFacing(stored).map(\.id))")
        assert(AgentProfile.userFacing(stored, keep: "writer").map(\.id) == ["melo", "writer", "main", "custom-1"])
        let outsider = try! AgentTeam.validate(templateID: "research-build-review", members: ["scout", "writer"])
        do { try AgentTeam.authorize(outsider, lead: lead, agents: agents + [agent("writer")]); assertionFailure("unchosen member must be refused") }
        catch { assert(error.localizedDescription.contains("writer")) }

        // Members receive prior handoffs in the desktop's hint format.
        let hints = TeamCall(kind: .member, memberID: "b", round: 1, prior: [AgentTeam.handoff(task: "t", output: #"{"conclusion":"found"}"#, ok: true)]).hints
        assert(hints.hasPrefix("前序交接记录（需要独立核对）：\n[") && hints.contains("found"))
        assert(TeamCall(kind: .member, memberID: "a", round: 1, prior: []).hints.isEmpty)

        // The time budget stops a running member and starts no later one.
        let slow = Counter()
        let timed = await AgentTeam.run(plan, task: "t", deadline: Date().addingTimeInterval(0.2)) { call in
            slow.add(call.memberID)
            try await Task.sleep(nanoseconds: 5_000_000_000)
            return "late"
        }
        assert(slow.calls == ["scout"], "only the first member started: \(slow.calls)")
        assert(timed.timedOut && !timed.ok && timed.results.map(\.handoff.status) == ["budget-exceeded", "budget-exceeded"])
        assert(AgentTeam.digest(timed, name: { $0 }).hasPrefix("团队用完了总预算"))

        // Summary shares the original deadline, cancels its provider, and does not
        // invoke a provider after expiry. A second request gets no fresh budget.
        let summaryCalls = Counter()
        let cancellationObserved = AsyncStream<Void>.makeStream()
        let shortDeadline = Date().addingTimeInterval(0.12)
        let summary = try! await AgentTeam.summarize(deadline: shortDeadline) {
            summaryCalls.add("start")
            do { try await Task.sleep(nanoseconds: 5_000_000_000) }
            catch {
                summaryCalls.add("cancelled")
                cancellationObserved.continuation.yield(())
                cancellationObserved.continuation.finish()
                throw error
            }
            return "late"
        }
        assert(summary == nil)
        // Cancellation is issued before the deadline returns, but the provider
        // handles it on its own task. Await that event with a bound; do not
        // assert that a separately scheduled catch already ran synchronously.
        _ = try! await PhoneDeadline.run(seconds: 2) {
            await cancellationObserved.stream.first(where: { _ in true })
        }
        assert(summaryCalls.calls == ["start", "cancelled"])
        let expired = try! await AgentTeam.summarize(deadline: shortDeadline) { summaryCalls.add("unexpected"); return "x" }
        assert(expired == nil && summaryCalls.calls.count == 2)
        let good = try! await AgentTeam.summarize(deadline: Date().addingTimeInterval(2)) { "finished" }
        assert(good == "finished")
        let stoppedSummary = Task { try await AgentTeam.summarize(deadline: Date().addingTimeInterval(2)) { summaryCalls.add("unexpected"); return "x" } }
        stoppedSummary.cancel()
        do { _ = try await stoppedSummary.value; assertionFailure("cancel must propagate") } catch { assert(error is CancellationError) }
        assert(summaryCalls.calls.count == 2)

        // Cancellation before start calls no member.
        let none = Counter()
        let cancelled = Task { await AgentTeam.run(plan, task: "t") { call in none.add(call.memberID); return "x" } }
        cancelled.cancel()
        let stopped = await cancelled.value
        assert(none.calls.isEmpty && stopped.cancelled && !stopped.ok && stopped.results.allSatisfy { $0.handoff.status == "cancelled" })

        // A reviewer that breaks costs a note: the work is delivered in full and not done again. After a
        // correction the reviewer gets its own report back and settles only the points it had raised.
        let loop = AgentTeam.Plan(mode: .reviewLoop, members: ["maker", "critic"]), long = String(repeating: "完整结果。", count: 300)
        let ran = Counter()
        let unreviewed = await AgentTeam.run(loop, task: "t") { call in ran.add(call.memberID); if call.memberID == "critic" { throw URLError(.networkConnectionLost) }; return "{\"conclusion\":\"\(long)\"}" }
        assert(ran.calls == ["maker", "critic"] && !unreviewed.accepted && !unreviewed.reviewed)
        let unreviewedText = AgentTeam.digest(unreviewed, name: { $0 })
        assert(unreviewedText.hasPrefix("复核没有完成，实施结果未经复核。") && unreviewedText.contains(long))
        let seen = Counter()
        let corrected = await AgentTeam.run(loop, task: "t") { call in
            if call.memberID == "critic" { seen.add(call.hints) }
            return call.memberID == "maker" ? "{\"conclusion\":\"build \(call.round)\"}" : call.round == 1 ? #"{"conclusion":"needs fix","review":"revise"}"# : #"{"conclusion":"fixed","review":"approve"}"#
        }
        assert(corrected.accepted && seen.calls.count == 2 && seen.calls[0].hasPrefix("前序交接记录") && seen.calls[1].hasPrefix("下面是你上一轮的复核意见") && seen.calls[1].contains("needs fix") && seen.calls[1].contains("build 2"))

        // A failing member is reported, not hidden; the digest never shows raw JSON.
        let mixed = await AgentTeam.run(plan, task: "t") { call in
            if call.memberID == "critic" { throw URLError(.timedOut) }
            return #"{"conclusion":"三处来源","changedFiles":["a.md"],"unfinished":[]}"#
        }
        assert(!mixed.ok && mixed.results[0].ok && !mixed.results[1].ok)
        let digest = AgentTeam.digest(mixed, name: { $0 == "scout" ? "调研员" : "复核员" })
        assert(digest.hasPrefix("团队未全部完成。") && digest.contains("**调研员** · 已完成") && digest.contains("三处来源") && digest.contains("a.md") && digest.contains("**复核员** · 未完成"))
        assert(!digest.contains("{") && !digest.contains("}"))
        assert(AgentTeam.summaryInput(task: "整理", outcome: mixed, name: { $0 }).contains("三处来源"))
        assert(AgentTeam.usableSummary("团队已经完成") && !AgentTeam.usableSummary(#" {"a":1}"#) && !AgentTeam.usableSummary("  "))

        let partialReceipt = AgentCompletionReceipt(version: 1, kind: "research", outcome: "partial", goalState: "unverified", reason: "GOAL_INCOMPLETE", evidenceIds: [], completedSteps: 1, summary: "天气尚未取得")
        let incomplete = await AgentTeam.runChecked(plan, task: "查天气") { _ in TeamReply(text: #"{"conclusion":"done","status":"completed","unfinished":[]}"#, completion: partialReceipt) }
        assert(!incomplete.ok && incomplete.results.allSatisfy { !$0.ok && $0.handoff.status == "failed" && $0.handoff.completion?.outcome == "partial" })
        assert(incomplete.results.first?.handoff.unfinished.first == "天气尚未取得")

        // Parallel researchers overlap at most two at a time; the reviewer runs last and alone.
        final class Peak: @unchecked Sendable { var running = 0, peak = 0, order: [String] = []; let lock = NSLock() }
        let peak = Peak()
        let wide = try! AgentTeam.validate(templateID: "parallel-research", members: ["a", "b", "c", "r"])
        _ = await AgentTeam.run(wide, task: "t") { call in
            peak.lock.lock(); peak.running += 1; peak.peak = max(peak.peak, peak.running); peak.order.append(call.memberID); peak.lock.unlock()
            try await Task.sleep(nanoseconds: 30_000_000)
            peak.lock.lock(); peak.running -= 1; peak.lock.unlock()
            return #"{"conclusion":"ok"}"#
        }
        assert(peak.peak == 2 && peak.order.last == "r" && peak.order.count == 4, "parallel bound or order wrong: \(peak.peak) \(peak.order)")
        // 2026-11-10: a member that used up its own time limit is one unfinished member. It used to be
        // reported as "the team's budget is used up", which also ended a review loop and skipped the
        // lead's summary. Only the team's own deadline means that.
        do {
            var ran: [String] = []
            let own = await AgentTeam.run(AgentTeam.Plan(mode: .sequential, members: ["a", "b"]), task: "t", deadline: Date().addingTimeInterval(60)) { call in
                ran.append(call.memberID)
                if call.memberID == "a" { throw PhoneDeadline.Reached() }   // its own limit, with the team's deadline a minute away
                return "b is done"
            }
            assert(ran == ["a", "b"] && !own.timedOut, "the team goes on: \(ran) \(own.timedOut)")
            assert(own.results[0].handoff.status == "failed" && own.results[0].output.contains("自己的时限") && own.results[1].handoff.status == "completed", "\(own.results.map(\.handoff.status))")
            assert(!AgentTeam.digest(own, name: { $0 }).contains("总预算"))
            // The team's deadline itself still reads as the team being out of budget.
            let late = await AgentTeam.run(AgentTeam.Plan(mode: .sequential, members: ["a"]), task: "t", deadline: Date().addingTimeInterval(0.2)) { _ in
                try await Task.sleep(nanoseconds: 5_000_000_000); return "too late"
            }
            assert(late.timedOut && late.results[0].handoff.status == "budget-exceeded")
        }
        print("Agent team tests passed: lead rules, hints, time budget, cancellation, failure digest, parallel bound")
    }
}
