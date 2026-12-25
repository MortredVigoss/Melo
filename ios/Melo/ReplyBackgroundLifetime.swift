import Foundation

@MainActor protocol ReplyBackgroundLease: AnyObject {
    var expirationHandler: (() -> Void)? { get set }
    func update(completed: Int, total: Int, subtitle: String)
    func finish(success: Bool)
}
@MainActor protocol ReplyBackgroundScheduling: AnyObject {
    func beginShort(expiration: @escaping () -> Void) -> Int?
    func endShort(_ id: Int)
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool
    func cancelPending(id: String)
}

/// Owns the allowance for one already-started reply, never the network request.
/// Scheduler callbacks cannot cause a duplicate send or affect a later run.
@MainActor final class ReplyBackgroundLifetime {
    enum Protection { case unavailable, limited, continued }
    private let scheduler: ReplyBackgroundScheduling
    private(set) var runID: String?
    private var shortID: Int?
    private var lease: ReplyBackgroundLease?
    private var onExpiration: (() -> Void)?
    private var requestID: String?
    private var shortToken: UUID?
    private var leaving = false
    /// How far one of the three phases moves the progress; every sign of work inside a phase moves
    /// it by one and adds one to what is expected, so it always rises and never runs past the end.
    static let phaseUnits = 20
    private var work = 0
    private var completed = 0
    private var subtitle = "回复中"
    var onProtectionChange: ((Protection) -> Void)?
    var protection: Protection { lease != nil ? .continued : shortID != nil ? .limited : .unavailable }

    init(scheduler: ReplyBackgroundScheduling) { self.scheduler = scheduler }
    func begin(runID: String, onExpiration: @escaping () -> Void) {
        precondition(self.runID == nil, "A reply already owns background execution")
        self.runID = runID; self.onExpiration = onExpiration
        work = 0; completed = 0; subtitle = "回复中"
        requestID = nil; leaving = false
        acquireShort(for: runID)
        onProtectionChange?(protection)
    }
    private func acquireShort(for runID: String) {
        guard shortID == nil, lease == nil else { return }
        let token = UUID(); shortToken = token
        shortID = scheduler.beginShort { [weak self] in
            guard let self, self.runID == runID, self.shortToken == token, self.lease == nil else { return }
            if self.leaving { self.expire(runID: runID) }
            else { self.endShort(); self.onProtectionChange?(self.protection) }
        }
    }
    func leavingForeground() {
        guard let runID else { return }
        leaving = true
        acquireShort(for: runID)
        guard requestID == nil else { return }
        let ticket = UUID().uuidString
        requestID = ticket
        _ = scheduler.requestContinued(id: ticket) { [weak self] lease in
            guard let self, self.runID == runID, self.requestID == ticket else { lease.finish(success: false); return }
            self.lease = lease
            lease.expirationHandler = { [weak self] in guard let self, self.runID == runID, self.requestID == ticket else { return }
                // iOS reports the person ending the Live Activity and its own expiry the same way. Both
                // pause the reply: nothing is lost, and only 停止 in the conversation ends it for good.
                self.expire(runID: runID)
            }
            self.report()
            self.endShort()
            self.onProtectionChange?(self.protection)
        }
    }
    func becameActive() {
        leaving = false
        guard let runID, requestID != nil else { return }
        releaseContinued(success: true)
        acquireShort(for: runID)
        onProtectionChange?(protection)
    }
    func enteredBackground() {
        leaving = true
        if let runID, protection == .unavailable { expire(runID: runID) }
    }
    /// Three actual milestones: received data, complete reply, saved reply.
    func update(runID: String, completed: Int, subtitle: String) {
        guard self.runID == runID else { return }
        let next = max(self.completed, min(2, completed))
        guard next != self.completed || self.subtitle != subtitle else { return }
        self.completed = next; self.subtitle = subtitle
        report()
    }
    /// The reply really moved: data arrived from the model, a step started or a tool finished.
    /// Never called by a clock, so a reply that stalled looks stalled to iOS.
    func advance(runID: String) {
        guard self.runID == runID else { return }
        work += 1
        report()
    }
    private func report() {
        lease?.update(completed: completed * Self.phaseUnits + work, total: 3 * Self.phaseUnits + work, subtitle: subtitle)
    }
    func finish(runID: String, success: Bool) {
        guard self.runID == runID else { return }
        self.runID = nil; onExpiration = nil
        if success { completed = 3; subtitle = "回答已保存"; report() }
        releaseContinued(success: success)
        endShort()
        onProtectionChange?(protection)
    }
    private func expire(runID: String) {
        guard self.runID == runID else { return }
        // Synchronously checkpoint/cancel before returning the allowance.
        let callback = onExpiration; onExpiration = nil
        callback?()
        finish(runID: runID, success: false)
    }
    private func releaseContinued(success: Bool) {
        let ticket = requestID; requestID = nil
        lease?.expirationHandler = nil
        lease?.finish(success: success); lease = nil
        if let ticket { scheduler.cancelPending(id: ticket) }
    }
    private func endShort() {
        shortToken = nil
        if let id = shortID { shortID = nil; scheduler.endShort(id) }
    }
}

/// One system task for every reply that goes on in the background, so the person sees one Dynamic
/// Island however many conversations are answering. Each reply keeps its own ReplyBackgroundLifetime
/// and gets a share of the task; the task ends with its last share. Short allowances stay separate.
@MainActor final class SharedReplyBackground: ReplyBackgroundScheduling {
    static let severalSubtitle = "多段回复进行中"
    private let system: ReplyBackgroundScheduling
    private var ticket: String?
    private var lease: ReplyBackgroundLease?
    private var waiting: [(id: String, launch: (ReplyBackgroundLease) -> Void)] = []
    private var shares: [ReplyBackgroundShare] = []
    /// Units of the replies that already left the task, so its progress never goes back.
    private var closedUnits = 0
    private var allSucceeded = true

    init(_ system: ReplyBackgroundScheduling) { self.system = system }
    func beginShort(expiration: @escaping () -> Void) -> Int? { system.beginShort(expiration: expiration) }
    func endShort(_ id: Int) { system.endShort(id) }

    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool {
        if lease != nil { attach(launch); return true }
        waiting.append((id: id, launch: launch))
        guard ticket == nil else { return true }
        let next = UUID().uuidString
        ticket = next; closedUnits = 0; allSucceeded = true
        let accepted = system.requestContinued(id: next) { [weak self] lease in
            guard let self, self.ticket == next, self.lease == nil, !self.waiting.isEmpty else { lease.finish(success: false); return }
            self.granted(lease, ticket: next)
        }
        if !accepted, ticket == next { ticket = nil; waiting.removeAll() }
        return accepted
    }
    /// A reply that no longer waits for the task. Once granted, its share says so itself.
    func cancelPending(id: String) {
        waiting.removeAll { $0.id == id }
        guard lease == nil, waiting.isEmpty, let ticket else { return }
        self.ticket = nil
        system.cancelPending(id: ticket)
    }
    private func granted(_ lease: ReplyBackgroundLease, ticket: String) {
        self.lease = lease
        lease.expirationHandler = { [weak self] in
            guard let self, self.ticket == ticket else { return }
            self.expired()
        }
        while !waiting.isEmpty { attach(waiting.removeFirst().launch) }
    }
    private func attach(_ launch: (ReplyBackgroundLease) -> Void) {
        let share = ReplyBackgroundShare(owner: self)
        shares.append(share)
        launch(share)
    }
    /// Every reply saves its place before the task is given back.
    private func expired() {
        while let share = shares.first {
            let handler = share.expirationHandler
            share.expirationHandler = nil
            handler?()
            share.finish(success: false)
        }
    }
    fileprivate func changed() {
        guard let lease, let first = shares.first else { return }
        lease.update(completed: shares.reduce(closedUnits) { $0 + $1.completed },
                     total: shares.reduce(closedUnits) { $0 + $1.total },
                     subtitle: shares.count == 1 ? first.subtitle : Self.severalSubtitle)
    }
    fileprivate func finished(_ share: ReplyBackgroundShare, success: Bool) {
        guard let index = shares.firstIndex(where: { $0 === share }) else { return }
        shares.remove(at: index)
        closedUnits += share.completed
        allSucceeded = allSucceeded && success
        guard shares.isEmpty, waiting.isEmpty else { changed(); return }
        let finishing = lease, closing = ticket
        lease = nil; ticket = nil
        finishing?.expirationHandler = nil
        finishing?.finish(success: allSucceeded)
        if let closing { system.cancelPending(id: closing) }
    }
}
/// One reply's part of the shared task.
@MainActor private final class ReplyBackgroundShare: ReplyBackgroundLease {
    private weak var owner: SharedReplyBackground?
    var expirationHandler: (() -> Void)?
    private(set) var completed = 0
    private(set) var total = 0
    private(set) var subtitle = ""
    init(owner: SharedReplyBackground) { self.owner = owner }
    func update(completed: Int, total: Int, subtitle: String) {
        self.completed = completed; self.total = total; self.subtitle = subtitle
        owner?.changed()
    }
    func finish(success: Bool) { owner?.finished(self, success: success) }
}
