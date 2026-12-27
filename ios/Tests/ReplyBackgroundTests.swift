import Foundation

@MainActor final class FakeLease: ReplyBackgroundLease {
    var expirationHandler: (() -> Void)?
    var completions: [Bool] = []
    var progress: [Int] = []
    var totals: [Int] = []
    var subtitles: [String] = []
    func update(completed: Int, total: Int, subtitle: String) { progress.append(completed); totals.append(total); subtitles.append(subtitle) }
    var outcomes: [ReplyBackgroundResult] = []
    func finish(result: ReplyBackgroundResult) { outcomes.append(result); completions.append(result.systemSuccess) }
}
@MainActor final class FakeScheduler: ReplyBackgroundScheduling {
    var shortHandlers: [Int: () -> Void] = [:]
    var launches: [String: (ReplyBackgroundLease) -> Void] = [:]
    var identifiers: [String] = []
    var ended: [Int] = []
    var cancelled: [String] = []
    var accepts = true
    var activityEnabled = true
    var shortAvailable = true
    func beginShort(expiration: @escaping () -> Void) -> Int? {
        guard shortAvailable else { return nil }
        let id = shortHandlers.count + 1; shortHandlers[id] = expiration; return id
    }
    func endShort(_ id: Int) { ended.append(id) }
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool {
        identifiers.append(id); launches[id] = launch; return accepts
    }
    func cancelPending(id: String, result: ReplyBackgroundResult) { cancelled.append(id) }
}

@main struct ReplyBackgroundTests {
    @MainActor static func main() {
        let scheduler = FakeScheduler()
        let lifetime = ReplyBackgroundLifetime(scheduler: scheduler)
        var cancelledNetworkRequests = 0
        var checkpointed = 0
        func expire() { checkpointed += 1; cancelledNetworkRequests += 1 }
        lifetime.begin(runID: "first", onExpiration: expire)
        assert(lifetime.protection == .limited)
        lifetime.update(runID: "first", completed: 1, subtitle: "收到响应")
        assert(scheduler.identifiers.isEmpty, "Foreground-only work must not request a Live Activity")
        lifetime.leavingForeground(); lifetime.leavingForeground()
        assert(scheduler.identifiers.count == 1)
        let first = FakeLease(); scheduler.launches[scheduler.identifiers.last!]!(first)
        assert(lifetime.protection == .continued && scheduler.ended == [1])
        assert(first.progress == [ReplyBackgroundLifetime.phaseUnits] && first.totals == [3 * ReplyBackgroundLifetime.phaseUnits], "Progress before scheduler callback must be retained")
        scheduler.shortHandlers[1]!()
        assert(cancelledNetworkRequests == 0, "Old short allowance cannot cancel continued processing")
        lifetime.update(runID: "first", completed: 2, subtitle: "收到完整回答")
        lifetime.update(runID: "first", completed: 0, subtitle: "迟到的事件")
        assert(first.progress.last == 2 * ReplyBackgroundLifetime.phaseUnits, "Progress cannot go backwards")
        lifetime.advance(runID: "first"); lifetime.advance(runID: "first")
        assert(first.progress.last == 2 * ReplyBackgroundLifetime.phaseUnits + 2, "Every sign of work moves the progress")
        assert(first.totals.last == 3 * ReplyBackgroundLifetime.phaseUnits + 2, "Work inside a phase never fills the bar")
        lifetime.advance(runID: "another")
        assert(first.progress.last == 2 * ReplyBackgroundLifetime.phaseUnits + 2, "Another run's work is not counted")
        lifetime.finish(runID: "first", result: .delivered)
        lifetime.finish(runID: "first", result: .delivered)
        assert(first.completions == [true] && first.progress.last == first.totals.last)
        assert(cancelledNetworkRequests == 0)

        lifetime.begin(runID: "second", onExpiration: expire)
        lifetime.leavingForeground()
        let second = FakeLease(); scheduler.launches[scheduler.identifiers.last!]!(second)
        let expiration = second.expirationHandler!
        expiration(); expiration()
        assert(checkpointed == 1 && cancelledNetworkRequests == 1)
        assert(second.completions == [false], "System/user cancellation is completed exactly once")
        lifetime.finish(runID: "second", result: .failed)
        assert(second.completions == [false])

        scheduler.accepts = false
        lifetime.begin(runID: "third", onExpiration: expire)
        assert(lifetime.protection == .limited)
        lifetime.leavingForeground(); lifetime.enteredBackground()
        let thirdID = scheduler.identifiers.last!
        scheduler.shortHandlers[3]!()
        assert(checkpointed == 2 && cancelledNetworkRequests == 2 && scheduler.ended == [1,2,3])
        lifetime.begin(runID: "fourth", onExpiration: expire)
        let late = FakeLease(); scheduler.launches[thirdID]!(late)
        assert(late.completions == [false] && lifetime.runID == "fourth")
        scheduler.shortHandlers[3]!()
        assert(cancelledNetworkRequests == 2, "Expired prior run cannot cancel a new reply")
        lifetime.finish(runID: "fourth", result: .failed)
        assert(scheduler.ended == [1,2,3,4])

        scheduler.shortAvailable = false
        lifetime.begin(runID: "fifth", onExpiration: expire)
        assert(lifetime.protection == .unavailable)
        lifetime.leavingForeground(); lifetime.enteredBackground()
        assert(cancelledNetworkRequests == 3 && lifetime.runID == nil)
        let veryLate = FakeLease(); scheduler.launches[scheduler.identifiers.last!]!(veryLate)
        assert(veryLate.completions == [false])
        assert(scheduler.cancelled == scheduler.identifiers)
        scheduler.accepts = true; scheduler.shortAvailable = true
        lifetime.begin(runID: "same", onExpiration: expire)
        lifetime.leavingForeground(); let old = scheduler.identifiers.last!
        lifetime.finish(runID: "same", result: .paused)
        lifetime.begin(runID: "same", onExpiration: expire)
        lifetime.leavingForeground()
        assert(scheduler.identifiers.last != old, "A resumed attempt using the same runID gets a fresh ticket")
        let stale = FakeLease(); scheduler.launches[old]!(stale)
        assert(stale.completions == [false] && lifetime.runID == "same")
        lifetime.finish(runID: "same", result: .delivered)
        sharedTask()
        sharedTaskExpiry()
        sharedTaskRefused()
        sharedOutcomes()
        transientInactivity()
        coldLaunchCleanup()
        print("Reply background tests passed: completion, expiration, cancellation, fallback, stale callbacks, phase progress, 40 switches with one request, mixed and late outcomes, cold launch cleanup")
    }

    /// Several replies: one request, one task, one combined progress, ended by the last reply.
    @MainActor static func sharedTask() {
        let system = FakeScheduler(), shared = SharedReplyBackground(system)
        let a = ReplyBackgroundLifetime(scheduler: shared), b = ReplyBackgroundLifetime(scheduler: shared), c = ReplyBackgroundLifetime(scheduler: shared)
        var paused = 0
        a.begin(runID: "a") { paused += 1 }
        b.begin(runID: "b") { paused += 1 }
        assert(system.shortHandlers.count == 2, "Each reply keeps its own short allowance")
        a.leavingForeground(); b.leavingForeground()
        assert(system.identifiers.count == 1, "Several replies ask for one system task")
        let task = FakeLease(); system.launches[system.identifiers[0]]!(task)
        assert(a.protection == .continued && b.protection == .continued)
        assert(task.totals.last == 6 * ReplyBackgroundLifetime.phaseUnits && task.subtitles.last == SharedReplyBackground.severalSubtitle)
        a.advance(runID: "a"); b.advance(runID: "b")
        assert(task.progress.last == 2, "Work of every reply counts")
        // A reply that starts later joins the running task.
        c.begin(runID: "c") { paused += 1 }; c.leavingForeground()
        assert(system.identifiers.count == 1 && c.protection == .continued)
        a.finish(runID: "a", result: .delivered)
        assert(task.completions.isEmpty, "The task goes on while a reply is left")
        assert(task.progress.last == 3 * ReplyBackgroundLifetime.phaseUnits + 2, "A finished reply keeps its share of the progress")
        c.finish(runID: "c", result: .delivered)
        assert(task.subtitles.last == "回复中", "The last reply shows its own state")
        assert(zip(task.progress, task.progress.dropFirst()).allSatisfy { $0 <= $1 }, "Combined progress cannot go backwards")
        b.finish(runID: "b", result: .delivered)
        assert(task.completions == [true] && task.expirationHandler == nil && system.cancelled == system.identifiers)
        assert(paused == 0)

        // Switching quickly while queued or granted never creates another card.
        a.begin(runID: "a2") { paused += 1 }; b.begin(runID: "b2") { paused += 1 }
        let second = FakeLease()
        for i in 0..<40 {
            a.leavingForeground(); b.leavingForeground()
            a.enteredBackground(); b.enteredBackground()
            if i == 20 { system.launches[system.identifiers.last!]!(second) }
            a.becameActive(); b.becameActive()
            assert(system.identifiers.count == 2 && second.completions.isEmpty && paused == 0)
        }
        assert(a.runID == "a2" && b.runID == "b2")
        let expire = second.expirationHandler!
        expire(); expire()
        assert(a.protection == .limited && b.protection == .limited && paused == 0)
        assert(second.outcomes == [.withdrawn], "Foreground work continues after the OS allowance lapses")
        a.finish(runID: "a2", result: .delivered)
        b.finish(runID: "b2", result: .delivered)
    }

    @MainActor static func sharedOutcomes() {
        let combinations: [(ReplyBackgroundResult, ReplyBackgroundResult, Bool, String)] = [
            (.withdrawn, .delivered, true, "部分回复已完成"),
            (.delivered, .withdrawn, true, "部分回复已完成"),
            (.failed, .delivered, false, "部分回复失败"),
            (.delivered, .paused, false, "部分回复已暂停"),
            (.withdrawn, .withdrawn, false, "已停止"),
            (.delivered, .delivered, true, "回复已完成")
        ]
        for (first,second,success,title) in combinations {
            // Grant before either completion, in between, or after both.
            for grant in 0...2 {
                let system = FakeScheduler(), shared = SharedReplyBackground(system)
                let a = ReplyBackgroundLifetime(scheduler: shared), b = ReplyBackgroundLifetime(scheduler: shared)
                a.begin(runID:"a") { assertionFailure() }
                b.begin(runID:"b") { assertionFailure() }
                a.leavingForeground(); b.leavingForeground()
                let lease = FakeLease(), launch = system.launches[system.identifiers[0]]!
                if grant == 0 { launch(lease) }
                a.finish(runID:"a",result:first)
                if grant == 1 { launch(lease) }
                assert(lease.completions.isEmpty)
                b.finish(runID:"b",result:second)
                assert(system.cancelled == system.identifiers)
                if grant == 2 {
                    // The new group must never acquire the old callback.
                    a.begin(runID:"a") { assertionFailure() }
                    a.leavingForeground()
                    launch(lease)
                    assert(a.protection == .limited)
                    a.finish(runID:"a",result:.withdrawn)
                }
                assert(lease.completions == [success] && lease.outcomes.map(\.title) == [title])
                assert(lease.totals.allSatisfy { $0 > 0 })
            }
        }
    }

    @MainActor static func transientInactivity() {
        let system = FakeScheduler(), shared = SharedReplyBackground(system)
        let lifetime = ReplyBackgroundLifetime(scheduler: shared)
        var pauses = 0
        lifetime.begin(runID:"work") { pauses += 1 }
        lifetime.leavingForeground()
        system.shortHandlers[1]!()
        assert(pauses == 0 && lifetime.protection == .unavailable)
        lifetime.becameActive()
        assert(lifetime.protection == .limited)
        let lease = FakeLease()
        system.launches[system.identifiers[0]]!(lease)
        assert(lifetime.protection == .continued)
        system.activityEnabled = false
        lifetime.leavingForeground()
        assert(lease.outcomes == [.withdrawn] && lifetime.protection == .limited)
        assert(system.identifiers.count == 1)
        lifetime.enteredBackground()
        system.shortHandlers[3]!()
        assert(pauses == 1 && lifetime.runID == nil)
    }

    static func coldLaunchCleanup() {
        let current = ReplyBackgroundRequestIDs(bundleIdentifier:"app.melo")
        let old = ReplyBackgroundRequestIDs(bundleIdentifier:"app.melo")
        let id = UUID().uuidString
        assert(current.isFromPreviousLaunch("app.melo.reply." + id))
        assert(current.isFromPreviousLaunch(old.processPrefix + id))
        assert(!current.isFromPreviousLaunch(current.processPrefix + id))
        assert(!current.isFromPreviousLaunch("app.melo.sync." + id))
    }

    /// iOS ends the shared task: every reply saves its place once, then the task is given back once.
    @MainActor static func sharedTaskExpiry() {
        let system = FakeScheduler(), shared = SharedReplyBackground(system)
        let task = FakeLease()
        let a = ReplyBackgroundLifetime(scheduler: shared), b = ReplyBackgroundLifetime(scheduler: shared)
        var paused: [String] = []
        a.begin(runID: "a") { assert(task.completions.isEmpty, "Saved before the task is given back"); paused.append("a") }
        b.begin(runID: "b") { assert(task.completions.isEmpty, "Saved before the task is given back"); paused.append("b") }
        a.leavingForeground(); b.leavingForeground()
        system.launches[system.identifiers[0]]!(task)
        let expire = task.expirationHandler!
        expire(); expire()
        assert(paused == ["a", "b"] && task.completions == [false] && a.runID == nil && b.runID == nil)
        a.begin(runID: "next") { paused.append("next") }; a.leavingForeground()
        assert(system.identifiers.count == 2, "A new departure asks for a new task")
        expire()
        assert(paused == ["a", "b"], "An old expiry cannot pause a new reply")
        a.finish(runID: "next", result: .delivered)
    }
    /// Refused by iOS or turned off in the settings: the short allowance is all there is, then the reply pauses.
    @MainActor static func sharedTaskRefused() {
        let system = FakeScheduler(); system.accepts = false
        let shared = SharedReplyBackground(system)
        let a = ReplyBackgroundLifetime(scheduler: shared)
        var paused = 0
        a.begin(runID: "a") { paused += 1 }
        a.leavingForeground(); a.enteredBackground()
        assert(a.protection == .limited)
        let joining = ReplyBackgroundLifetime(scheduler: shared)
        joining.begin(runID: "joining") { assertionFailure() }
        joining.leavingForeground()
        assert(system.identifiers.count == 1, "One rejection covers every chat in this departure")
        joining.finish(runID: "joining", result: .delivered)
        assert(system.ended == [2], "Only the finished chat gives up its short allowance")
        let late = FakeLease(); system.launches[system.identifiers[0]]!(late)
        assert(late.completions == [false] && a.protection == .limited, "A refused request is never granted later")
        system.shortHandlers[1]!()
        assert(paused == 1 && a.runID == nil && system.ended == [2, 1])
        system.accepts = true
        shared.beginDeparture()
        a.begin(runID: "b") { paused += 1 }; a.leavingForeground()
        assert(system.identifiers.count == 2, "A refusal does not block the next request")
        a.finish(runID: "b", result: .delivered)
    }
}
