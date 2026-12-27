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
    func update(completed: Int, total: Int, subtitle: String)
    func finish(result: ReplyBackgroundResult)
}
@MainActor protocol ReplyBackgroundScheduling: AnyObject {
    func beginShort(expiration: @escaping () -> Void) -> Int?
    func endShort(_ id: Int)
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool
    func cancelPending(id: String, result: ReplyBackgroundResult)
    var activityEnabled: Bool { get }
}
extension ReplyBackgroundScheduling {
    var activityEnabled: Bool { true }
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
    private enum Phase { case active, inactive, background }
    private var phase = Phase.active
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
        requestID = nil; phase = .active
        acquireShort(for: runID)
        onProtectionChange?(protection)
    }
    private func acquireShort(for runID: String) {
        guard shortID == nil, lease == nil else { return }
        let token = UUID(); shortToken = token
        shortID = scheduler.beginShort { [weak self] in
            guard let self, self.runID == runID, self.shortToken == token, self.lease == nil else { return }
            if self.phase == .background { self.expire(runID: runID) }
            else { self.endShort(); self.onProtectionChange?(self.protection) }
        }
    }
    func leavingForeground() {
        guard let runID, phase == .active else { return }
        phase = .inactive
        if !scheduler.activityEnabled {
            releaseContinued(result: .withdrawn)
            acquireShort(for: runID)
            return
        }
        acquireShort(for: runID)
        guard requestID == nil else { return }
        let ticket = UUID().uuidString
        requestID = ticket
        let accepted = scheduler.requestContinued(id: ticket) { [weak self] lease in
            guard let self, self.runID == runID, self.requestID == ticket else { lease.finish(result: .failed); return }
            if let existing = self.lease {
                if existing !== lease { lease.finish(result: .failed) }
                return
            }
            self.lease = lease
            if !self.scheduler.activityEnabled {
                self.releaseContinued(result: .withdrawn)
                self.acquireShort(for: runID)
                self.onProtectionChange?(self.protection)
                return
            }
            lease.expirationHandler = { [weak self] in
                guard let self, self.runID == runID, self.requestID == ticket else { return }
                if self.phase == .active {
                    // Back in the app: losing the OS allowance cannot cancel live foreground work.
                    self.releaseContinued(result: .withdrawn)
                    self.acquireShort(for: runID)
                    self.onProtectionChange?(self.protection)
                } else {
                    self.expire(runID: runID)
                }
            }
            self.report()
            self.endShort()
            self.onProtectionChange?(self.protection)
        }
        if !accepted && requestID == ticket && lease == nil {
            requestID = nil
            scheduler.cancelPending(id: ticket, result: .failed)
        }
    }
    func becameActive() {
        phase = .active
        guard let runID else { return }
        // The allowance and any pending request belong to the unfinished reply.
        // Repeated app switches must not create a second system card.
        if !scheduler.activityEnabled { releaseContinued(result: .withdrawn) }
        acquireShort(for: runID)
        onProtectionChange?(protection)
    }
    func enteredBackground() {
        if phase == .active { leavingForeground() }
        phase = .background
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
    func finish(runID: String, result: ReplyBackgroundResult) {
        guard self.runID == runID else { return }
        self.runID = nil; onExpiration = nil
        if result == .delivered { completed = 3; subtitle = "回答已保存"; report() }
        releaseContinued(result: result)
        endShort()
        onProtectionChange?(protection)
    }
    private func expire(runID: String) {
        guard self.runID == runID else { return }
        // Synchronously checkpoint/cancel before returning the allowance.
        let callback = onExpiration; onExpiration = nil
        callback?()
        finish(runID: runID, result: .paused)
    }
    private func releaseContinued(result: ReplyBackgroundResult) {
        let ticket = requestID; requestID = nil
        lease?.expirationHandler = nil
        lease?.finish(result: result); lease = nil
        if let ticket { scheduler.cancelPending(id: ticket, result: result) }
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
    // A late system callback must report the outcome of its own group,
    // even if every reply already finished and the next group has started.
    private final class Ticket {
        let id = UUID().uuidString
        var results: ReplyBackgroundResult = []
        weak var granted: ReplyBackgroundLease?
    }
    private var ticket: Ticket?
    private var lease: ReplyBackgroundLease?
    private var waiting: [(id: String, launch: (ReplyBackgroundLease) -> Void)] = []
    private var shares: [ReplyBackgroundShare] = []
    /// Units of the replies that already left the task, so its progress never goes back.
    private var closedUnits = 0
    private var closedTotal = 0
    private var declined = false
    // An OS rejection applies to the whole group leaving the foreground.
    // A later departure is a new opportunity to request protection.
    func beginDeparture() { declined = false }
    var activityEnabled: Bool { system.activityEnabled }

    init(_ system: ReplyBackgroundScheduling) { self.system = system }
    func beginShort(expiration: @escaping () -> Void) -> Int? { system.beginShort(expiration: expiration) }
    func endShort(_ id: Int) { system.endShort(id) }

    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool {
        if lease != nil { attach(launch); return true }
        guard !declined else { return false }
        waiting.append((id: id, launch: launch))
        guard ticket == nil else { return true }
        let next = Ticket()
        ticket = next; closedUnits = 0; closedTotal = 0
        let accepted = system.requestContinued(id: next.id) { [weak self] lease in
            if next.granted === lease { return }
            guard let self, self.ticket === next, self.lease == nil, !self.waiting.isEmpty else {
                lease.finish(result: next.results.isEmpty ? .failed : next.results)
                return
            }
            next.granted = lease
            self.granted(lease, ticket: next)
        }
        if !accepted, ticket === next, lease == nil { declined = true; ticket = nil; waiting.removeAll() }
        return accepted || lease != nil
    }
    /// A reply that no longer waits for the task. Once granted, its share says so itself.
    func cancelPending(id: String, result: ReplyBackgroundResult) {
        guard let index = waiting.firstIndex(where: { $0.id == id }), let ticket else { return }
        waiting.remove(at: index)
        ticket.results.formUnion(result)
        if waiting.isEmpty, shares.isEmpty { close(ticket) }
    }
    private func granted(_ lease: ReplyBackgroundLease, ticket: Ticket) {
        self.lease = lease
        lease.expirationHandler = { [weak self] in
            guard let self, self.ticket === ticket else { return }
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
            share.finish(result: .paused)
        }
    }
    fileprivate func changed() {
        guard let lease, let first = shares.first else { return }
        lease.update(completed: shares.reduce(closedUnits) { $0 + $1.completed },
                     total: shares.reduce(closedTotal) { $0 + $1.total },
                     subtitle: shares.count == 1 ? first.subtitle : Self.severalSubtitle)
    }
    fileprivate func finished(_ share: ReplyBackgroundShare, result: ReplyBackgroundResult) {
        guard let index = shares.firstIndex(where: { $0 === share }), let ticket else { return }
        shares.remove(at: index)
        closedUnits += share.completed
        closedTotal += result == .withdrawn ? share.completed : share.total
        ticket.results.formUnion(result)
        guard shares.isEmpty, waiting.isEmpty else { changed(); return }
        close(ticket)
    }
    private func close(_ closing: Ticket) {
        let finishing = lease
        lease = nil; ticket = nil
        finishing?.expirationHandler = nil
        if closedTotal > 0 {
            finishing?.update(completed: closedUnits, total: closedTotal, subtitle: closing.results.title)
        }
        finishing?.finish(result: closing.results)
        system.cancelPending(id: closing.id, result: closing.results)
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
    func finish(result: ReplyBackgroundResult) { owner?.finished(self, result: result) }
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
