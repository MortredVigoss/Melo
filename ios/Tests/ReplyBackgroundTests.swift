import Foundation

@MainActor private final class FakeLease: ReplyBackgroundLease {
    var expirationHandler: (() -> Void)?
    var outcomes: [ReplyBackgroundResult] = []
    var completions: [Bool] { outcomes.map(\.systemSuccess) }
    var completed: [Int] = []
    var total: [Int] = []
    func update(completed: Int, total: Int) { self.completed.append(completed); self.total.append(total) }
    func finish(result: ReplyBackgroundResult) { outcomes.append(result) }
}
@MainActor private final class FakeScheduler: ReplyBackgroundScheduling {
    var shortHandlers: [Int: () -> Void] = [:]
    var launches: [String: (ReplyBackgroundLease) -> Void] = [:]
    var identifiers: [String] = []
    var ended: [Int] = []
    var cancelled: [String] = []
    var accepts = true
    var shortAvailable = true
    func beginShort(expiration: @escaping () -> Void) -> Int? {
        guard shortAvailable else { return nil }
        let id = shortHandlers.count + 1
        shortHandlers[id] = expiration
        return id
    }
    func endShort(_ id: Int) { ended.append(id) }
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool {
        identifiers.append(id); launches[id] = launch; return accepts
    }
    func cancelPending(id: String) { cancelled.append(id) }
}

@main @MainActor struct ReplyBackgroundTests {
    static func main() async {
        await preparesOnlyUnfinishedForegroundReplies()
        inactiveShortExpiry()
        switchingAndConcurrentReplies()
        sharedOutcomes()
        finishBeforeGrant()
        cancellationAndStaleGrants()
        fallbackAndRetry()
        coldLaunchCleanup()
        print("Reply background tests passed: single request across app switches and chats, progress, cancellation, retries, stale callbacks and cold launch")
    }

    static func preparesOnlyUnfinishedForegroundReplies() async {
        let scheduler = FakeScheduler(), lifetime = ReplyBackgroundLifetime(scheduler: scheduler, preparationDelay: .zero)
        let quick = UUID(), long = UUID()
        lifetime.begin(attempt: quick) { _ in assertionFailure("Quick reply expired") }
        lifetime.finish(attempt: quick, result: .delivered)
        lifetime.begin(attempt: long) { _ in assertionFailure("Prepared reply expired") }
        let limit = ContinuousClock.now.advanced(by: .seconds(2))
        while scheduler.identifiers.isEmpty && ContinuousClock.now < limit { await Task.yield() }
        assert(scheduler.identifiers.count == 1, "Prepare the unfinished reply while the app is active")
        let lease = FakeLease()
        scheduler.launches[scheduler.identifiers[0]]!(lease)
        lifetime.leavingForeground(); lifetime.enteredBackground()
        lifetime.finish(attempt: long, result: .delivered)
        assert(lease.completions == [true] && scheduler.identifiers.count == 1)
    }

    static func inactiveShortExpiry() {
        let scheduler = FakeScheduler(), lifetime = ReplyBackgroundLifetime(scheduler: scheduler)
        let attempt = UUID()
        var pauses: [Bool] = []
        lifetime.begin(attempt: attempt) { pauses.append($0) }
        lifetime.leavingForeground()
        scheduler.shortHandlers[1]!()
        assert(pauses.isEmpty && lifetime.protection == .unavailable)
        lifetime.becameActive()
        assert(lifetime.protection == .limited && pauses.isEmpty)
        lifetime.leavingForeground()
        scheduler.shortHandlers[2]!()
        lifetime.enteredBackground()
        assert(pauses == [true], "Checkpoint only after the app has actually entered the background")
        let late = FakeLease()
        scheduler.launches[scheduler.identifiers[0]]!(late)
        assert(late.completions == [false], "An interrupted reply must still report failure")
    }

    static func switchingAndConcurrentReplies() {
        let scheduler = FakeScheduler(), lifetime = ReplyBackgroundLifetime(scheduler: scheduler)
        let a = UUID(), b = UUID()
        lifetime.begin(attempt: a) { _ in assertionFailure("Foreground reply was interrupted") }
        lifetime.update(attempt: a, completed: 1)
        assert(lifetime.protection == .limited && scheduler.identifiers.isEmpty)
        for _ in 0..<20 {
            lifetime.leavingForeground(); lifetime.leavingForeground()
            lifetime.enteredBackground(); lifetime.becameActive()
        }
        let ticket = scheduler.identifiers.first!
        assert(scheduler.identifiers == [ticket] && scheduler.cancelled.isEmpty)
        // A second conversation can start in the foreground while the first request is queued.
        lifetime.begin(attempt: b) { _ in assertionFailure("Concurrent reply was interrupted") }
        assert(scheduler.shortHandlers.count == 1)
        let lease = FakeLease()
        scheduler.launches[ticket]!(lease) // iOS may grant after returning to the foreground.
        assert(lease.completed == [1] && lease.total == [6] && scheduler.ended == [1])
        scheduler.shortHandlers[1]!()
        scheduler.launches[ticket]!(lease)
        assert(lease.completions.isEmpty && lifetime.protection == .continued)
        for _ in 0..<20 { lifetime.leavingForeground(); lifetime.enteredBackground(); lifetime.becameActive() }
        assert(scheduler.identifiers == [ticket] && scheduler.cancelled.isEmpty)
        lifetime.update(attempt: a, completed: 2)
        lifetime.update(attempt: a, completed: 0)
        lifetime.finishedStep(attempt: b, id: "tool:1")
        let reports = lease.completed.count
        lifetime.finishedStep(attempt: b, id: "tool:1")
        assert(lease.completed.count == reports)
        assert(lease.completed.last == 3 && lease.total.last == 7)
        lifetime.finish(attempt: a, result: .delivered); lifetime.finish(attempt: a, result: .withdrawn)
        lifetime.update(attempt: a, completed: 2); lifetime.finishedStep(attempt: a, id: "tool:late")
        assert(lease.completed.last == 4 && lease.completions.isEmpty)
        lifetime.finish(attempt: b, result: .delivered)
        assert(lease.completed.last == 7 && lease.completions == [true])
        assert(scheduler.cancelled.isEmpty && lifetime.protection == .unavailable)
    }

    static func sharedOutcomes() {
        let pairs: [(ReplyBackgroundResult, ReplyBackgroundResult, Bool, String)] = [
            (.withdrawn, .delivered, true, "部分回复已完成"),
            (.delivered, .failed, false, "部分回复失败"),
            (.delivered, .paused, false, "部分回复已暂停"),
            (.withdrawn, .withdrawn, false, "已停止")
        ]
        for (first, second, success, title) in pairs {
            for lateGrant in [false, true] {
                let scheduler = FakeScheduler(), lifetime = ReplyBackgroundLifetime(scheduler: scheduler)
                let a = UUID(), b = UUID(), lease = FakeLease()
                lifetime.begin(attempt: a) { _ in assertionFailure() }
                lifetime.begin(attempt: b) { _ in assertionFailure() }
                lifetime.leavingForeground()
                let grant = scheduler.launches[scheduler.identifiers[0]]!
                if !lateGrant { grant(lease) }
                lifetime.finish(attempt: a, result: first)
                lifetime.finish(attempt: b, result: second)
                if lateGrant { grant(lease) }
                assert(lease.completions == [success] && lease.outcomes.map(\.title) == [title])
                if !lateGrant { assert(lease.total.allSatisfy { $0 > 0 }) }
            }
        }
    }

    static func finishBeforeGrant() {
        let scheduler = FakeScheduler(), lifetime = ReplyBackgroundLifetime(scheduler: scheduler)
        let foreground = UUID(), queued = UUID()
        lifetime.begin(attempt: foreground) { _ in assertionFailure("Unexpected expiration") }
        lifetime.finish(attempt: foreground, result: .delivered)
        assert(scheduler.identifiers.isEmpty && scheduler.ended == [1])
        lifetime.begin(attempt: queued) { _ in assertionFailure("Unexpected expiration") }
        lifetime.leavingForeground(); lifetime.becameActive()
        let ticket = scheduler.identifiers.last!
        lifetime.finish(attempt: queued, result: .delivered)
        let late = FakeLease()
        scheduler.launches[ticket]!(late)
        assert(scheduler.cancelled == [ticket] && late.completions == [true])
        assert(scheduler.ended == [1, 2])
    }

    static func cancellationAndStaleGrants() {
        let scheduler = FakeScheduler(), lifetime = ReplyBackgroundLifetime(scheduler: scheduler)
        let a = UUID(), b = UUID(), stopped = UUID(), resumed = UUID()
        var checkpoints: [UUID: Bool] = [:]
        let lease = FakeLease()
        for attempt in [a, b, stopped] {
            lifetime.begin(attempt: attempt) { automatic in
                assert(checkpoints[attempt] == nil && lease.completions.isEmpty)
                checkpoints[attempt] = automatic
            }
        }
        lifetime.leavingForeground()
        let ticket = scheduler.identifiers.last!
        scheduler.launches[ticket]!(lease)
        // Stopping one chat must leave the others protected.
        lifetime.finish(attempt: stopped, result: .withdrawn)
        assert(lease.completions.isEmpty && lifetime.protection == .continued)
        let expire = lease.expirationHandler!
        expire(); expire()
        assert(checkpoints == [a: false, b: false] && lease.completions == [false])
        lifetime.becameActive()
        lifetime.begin(attempt: resumed) { _ in assertionFailure("Old attempt affected resumed reply") }
        lifetime.leavingForeground()
        let next = scheduler.identifiers.last!
        assert(next != ticket)
        let stale = FakeLease()
        scheduler.launches[ticket]!(stale); expire(); scheduler.shortHandlers[1]!()
        lifetime.finish(attempt: a, result: .withdrawn)
        assert(stale.completions == [false] && lifetime.protection == .limited)
        let current = FakeLease()
        scheduler.launches[next]!(current)
        lifetime.finish(attempt: resumed, result: .delivered)
        assert(current.completions == [true] && scheduler.cancelled.isEmpty)
    }

    static func fallbackAndRetry() {
        let scheduler = FakeScheduler(), lifetime = ReplyBackgroundLifetime(scheduler: scheduler)
        let first = UUID(), second = UUID()
        var pauses: [Bool] = []
        scheduler.accepts = false
        lifetime.begin(attempt: first) { pauses.append($0) }
        // An expired short allowance in the foreground must not cancel a reply.
        scheduler.shortHandlers[1]!()
        assert(pauses.isEmpty && lifetime.protection == .unavailable)
        lifetime.leavingForeground(); lifetime.leavingForeground(); lifetime.enteredBackground()
        assert(scheduler.identifiers.count == 1 && lifetime.protection == .limited)
        lifetime.becameActive()
        scheduler.accepts = true
        lifetime.leavingForeground()
        assert(scheduler.identifiers.count == 2)
        lifetime.begin(attempt: second) { pauses.append($0) }
        lifetime.enteredBackground()
        scheduler.shortHandlers[2]!(); scheduler.shortHandlers[2]!()
        assert(pauses == [true, true] && scheduler.ended == [1, 2])
        let stale = FakeLease()
        scheduler.launches[scheduler.identifiers.last!]!(stale)
        assert(stale.completions == [false])

        lifetime.becameActive()
        scheduler.shortAvailable = false
        lifetime.begin(attempt: UUID()) { pauses.append($0) }
        lifetime.leavingForeground(); lifetime.enteredBackground(); lifetime.enteredBackground()
        assert(pauses == [true, true, true])
    }

    static func coldLaunchCleanup() {
        let old = ReplyBackgroundRequestIDs(bundleIdentifier: "app.melo")
        let current = ReplyBackgroundRequestIDs(bundleIdentifier: "app.melo")
        let ticket = UUID().uuidString
        assert(current.isFromPreviousLaunch("app.melo.reply." + ticket)) // previous app version
        assert(current.isFromPreviousLaunch(old.processPrefix + ticket))
        assert(!current.isFromPreviousLaunch(current.processPrefix + ticket))
        assert(!current.isFromPreviousLaunch("app.melo.sync." + ticket))
    }
}
