import Foundation

/// iOS accepts one Boolean per card. A withdrawn reply is neutral when the
/// remaining work delivered; a genuine failure or pending reply still counts.
struct ReplyBackgroundResult: OptionSet {
    let rawValue: Int
    static let delivered = Self(rawValue: 1)
    static let withdrawn = Self(rawValue: 2)
    static let paused = Self(rawValue: 4)
    static let failed = Self(rawValue: 8)

    var systemSuccess: Bool { contains(.delivered) && intersection([.failed, .paused]).isEmpty }
    var title: String {
        if contains(.failed) { return contains(.delivered) ? "部分回复失败" : "回复失败" }
        if contains(.paused) { return contains(.delivered) ? "部分回复已暂停" : "回复已暂停" }
        if contains(.delivered) { return contains(.withdrawn) ? "部分回复已完成" : "回复已完成" }
        return "已停止"
    }
}

@MainActor protocol ReplyBackgroundLease: AnyObject {
    var expirationHandler: (() -> Void)? { get set }
    func update(completed: Int, total: Int)
    func finish(result: ReplyBackgroundResult)
}
@MainActor protocol ReplyBackgroundScheduling: AnyObject {
    func beginShort(expiration: @escaping () -> Void) -> Int?
    func endShort(_ id: Int)
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool
    func cancelPending(id: String)
}

/// All active replies share one system allowance. Membership is keyed by the send
/// attempt, so that late cleanup cannot release a resumed attempt for the same run.
@MainActor final class ReplyBackgroundLifetime {
    enum Protection { case unavailable, limited, continued }
    private struct Reply {
        let onExpiration: (Bool) -> Void
        var milestone = 0
        var steps: Set<String> = []
        var completed: Int { milestone + steps.count }
        var total: Int { 3 + steps.count }
    }
    private enum Phase { case active, inactive, background }

    private final class Request {
        let id = UUID().uuidString
        var result: ReplyBackgroundResult?
    }

    private let preparationDelay: Duration
    private var preparation: Task<Void, Never>?
    private let scheduler: ReplyBackgroundScheduling
    private var replies: [UUID: Reply] = [:]
    private var shortID: Int?
    private var shortToken: UUID?
    private var request: Request?
    private var lease: ReplyBackgroundLease?
    private var phase = Phase.active
    private var retiredCompleted = 0
    private var retiredTotal = 0
    private var outcomes: ReplyBackgroundResult = []
    var onProtectionChange: ((Protection) -> Void)?
    var protection: Protection { lease != nil ? .continued : shortID != nil ? .limited : .unavailable }

    init(scheduler: ReplyBackgroundScheduling, preparationDelay: Duration = .seconds(5)) {
        self.scheduler = scheduler
        self.preparationDelay = preparationDelay
    }

    func begin(attempt: UUID, onExpiration: @escaping (Bool) -> Void) {
        precondition(replies[attempt] == nil)
        replies[attempt] = Reply(onExpiration: onExpiration)
        acquireShort()
        if replies.count == 1, phase == .active {
            // Fast foreground replies finish without asking for a system card.
            // For longer replies, submit while foreground eligibility is certain.
            preparation = Task { [weak self, preparationDelay] in
                do { try await Task.sleep(for: preparationDelay) } catch { return }
                guard !Task.isCancelled, let self, self.phase == .active else { return }
                self.requestContinued()
            }
        }
        reportProgress()
        onProtectionChange?(protection)
    }

    private func acquireShort() {
        guard shortID == nil, lease == nil, !replies.isEmpty else { return }
        let token = UUID()
        shortToken = token
        shortID = scheduler.beginShort { [weak self] in
            guard let self, self.shortToken == token, self.lease == nil else { return }
            if self.phase == .background { self.expire(automatic: true) }
            else { self.endShort(); self.onProtectionChange?(self.protection) }
        }
    }

    func leavingForeground() {
        guard phase == .active else { return }
        phase = .inactive
        preparation?.cancel()
        guard !replies.isEmpty else { return }
        acquireShort()
        requestContinued()
    }

    private func requestContinued() {
        guard !replies.isEmpty, request == nil else { return }
        let ticket = Request()
        request = ticket
        let accepted = scheduler.requestContinued(id: ticket.id) { [weak self] granted in
            guard let self, self.request === ticket else {
                granted.finish(result: ticket.result ?? .failed)
                return
            }
            if let existing = self.lease {
                if existing !== granted { granted.finish(result: .failed) }
                return
            }
            self.lease = granted
            granted.expirationHandler = { [weak self] in
                guard let self, self.request === ticket else { return }
                // Expiration can signify cancellation from the system's single progress UI.
                self.expire(automatic: false)
            }
            self.reportProgress()
            self.endShort()
            self.onProtectionChange?(self.protection)
        }
        if !accepted, request === ticket { request = nil }
    }

    func becameActive() {
        phase = .active
        // Keep an admitted or queued request attached to its unfinished replies.
        // Resubmitting on each app switch can leave two system progress indicators.
        if !replies.isEmpty && protection == .unavailable {
            acquireShort()
            onProtectionChange?(protection)
        }
    }

    func enteredBackground() {
        phase = .background
        if !replies.isEmpty && protection == .unavailable { expire(automatic: true) }
    }

    func update(attempt: UUID, completed: Int) {
        guard var reply = replies[attempt] else { return }
        let next = min(2, completed)
        guard next > reply.milestone else { return }
        reply.milestone = next
        replies[attempt] = reply
        reportProgress()
    }

    func finishedStep(attempt: UUID, id: String) {
        guard replies[attempt]?.steps.insert(id).inserted == true else { return }
        reportProgress()
    }

    func finish(attempt: UUID, result: ReplyBackgroundResult) {
        guard let reply = replies.removeValue(forKey: attempt) else { return }
        retiredCompleted += result == .delivered ? reply.total : reply.completed
        retiredTotal += result == .withdrawn ? reply.completed : reply.total
        outcomes.formUnion(result)
        reportProgress()
        if replies.isEmpty { release(result: outcomes) }
    }

    private func reportProgress() {
        guard let lease else { return }
        let units = replies.values.reduce(into: (completed: retiredCompleted, total: retiredTotal)) {
            $0.completed += $1.completed
            $0.total += $1.total
        }
        lease.update(completed: units.completed, total: max(1, units.total))
    }

    private func expire(automatic: Bool) {
        let expiring = replies
        replies.removeAll()
        // Save each checkpoint before returning execution time to the OS. Late
        // per-attempt finish calls find no member and cannot affect another reply.
        release(result: outcomes.union(.paused)) {
            for reply in expiring.values { reply.onExpiration(automatic) }
        }
    }

    private func release(result: ReplyBackgroundResult, checkpoint: () -> Void = {}) {
        preparation?.cancel()
        preparation = nil
        let ticket = request, oldLease = lease, oldShortID = shortID
        ticket?.result = result
        request = nil
        lease = nil
        shortID = nil
        shortToken = nil
        retiredCompleted = 0
        retiredTotal = 0
        outcomes = []
        oldLease?.expirationHandler = nil
        checkpoint()
        oldLease?.finish(result: result)
        if let ticket, oldLease == nil { scheduler.cancelPending(id: ticket.id) }
        if let oldShortID { scheduler.endShort(oldShortID) }
        onProtectionChange?(protection)
    }

    private func endShort() {
        shortToken = nil
        if let id = shortID { shortID = nil; scheduler.endShort(id) }
    }
}

/// A cold launch can discard queued reply work from an older process without
/// cancelling work submitted while the asynchronous scheduler query was in flight.
struct ReplyBackgroundRequestIDs {
    let replyPrefix: String
    let processPrefix: String

    init(bundleIdentifier: String, session: UUID = UUID()) {
        replyPrefix = bundleIdentifier + ".reply."
        processPrefix = replyPrefix + session.uuidString + "-"
    }

    func isFromPreviousLaunch(_ id: String) -> Bool {
        id.hasPrefix(replyPrefix) && !id.hasPrefix(processPrefix)
    }
}
