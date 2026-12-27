import UIKit
import BackgroundTasks

@MainActor final class IOSReplyBackground: ReplyBackgroundScheduling {
    private static let identifiers = ReplyBackgroundRequestIDs(bundleIdentifier: Bundle.main.bundleIdentifier ?? "com.melo.iphone.mfpiao")

    static func discardPreviousRequests() {
        guard #available(iOS 26.0, *) else { return }
        let ids = identifiers
        BGTaskScheduler.shared.getPendingTaskRequests { requests in
            for request in requests where ids.isFromPreviousLaunch(request.identifier) {
                BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: request.identifier)
            }
        }
    }

    var activityEnabled: Bool { ReplyActivityPreference.enabled }

    func beginShort(expiration: @escaping () -> Void) -> Int? {
        let id = UIApplication.shared.beginBackgroundTask(withName: "Melo reply") {
            MainActor.assumeIsolated {
                RuntimeDiagnostics.journal.recordBackground(.shortExpired)
                expiration()
            }
        }
        return id == .invalid ? nil : id.rawValue
    }
    func endShort(_ id: Int) { UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: id)) }
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool {
        guard #available(iOS 26.0, *), activityEnabled else { return false }
        let identifier = Self.identifiers.processPrefix + id
        // Concrete identifiers match the plist prefix; continued processing may register after launch.
        guard BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main, launchHandler: { task in
            MainActor.assumeIsolated {
                guard let task = task as? BGContinuedProcessingTask else { task.setTaskCompleted(success: false); return }
                RuntimeDiagnostics.journal.recordBackground(.granted)
                launch(IOSContinuedReplyLease(task))
            }
        }) else {
            RuntimeDiagnostics.journal.recordBackground(.registrationFailed)
            return false
        }
        let request = BGContinuedProcessingTaskRequest(identifier: identifier, title: InterfaceCopy.localized("回复中"), subtitle: "")
        request.strategy = .queue // A late grant attaches only to its still-active replies.
        do {
            try BGTaskScheduler.shared.submit(request)
            RuntimeDiagnostics.journal.recordBackground(.submitted)
            return true
        } catch {
            let failure = error as NSError
            RuntimeDiagnostics.journal.recordBackground(.rejected, code: failure.domain == BGTaskScheduler.errorDomain ? failure.code : nil)
            return false
        }
    }
    func cancelPending(id: String, result: ReplyBackgroundResult) {
        if #available(iOS 26.0, *) { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.identifiers.processPrefix + id) }
    }
}
@available(iOS 26.0, *)
@MainActor private final class IOSContinuedReplyLease: ReplyBackgroundLease {
    private let task: BGContinuedProcessingTask
    var expirationHandler: (() -> Void)?
    init(_ task: BGContinuedProcessingTask) {
        self.task = task; task.progress.totalUnitCount = Int64(3 * ReplyBackgroundLifetime.phaseUnits)
        task.expirationHandler = { [weak self] in
            Task { @MainActor in
                guard let handler = self?.expirationHandler else { return }
                RuntimeDiagnostics.journal.recordBackground(.continuedExpired)
                handler()
            }
        }
    }
    func update(completed: Int, total: Int, subtitle: String) {
        task.progress.totalUnitCount = Int64(total)
        task.progress.completedUnitCount = Int64(completed)
        let title = InterfaceCopy.localized(subtitle)
        if task.title != title { task.updateTitle(title, subtitle: "") }
    }
    func finish(result: ReplyBackgroundResult) {
        task.expirationHandler = nil
        // The system may briefly retain the finished card beside subsequent work.
        task.updateTitle(InterfaceCopy.localized(result.title), subtitle: "")
        if !result.systemSuccess { RuntimeDiagnostics.journal.recordBackground(.reportedFailure) }
        task.setTaskCompleted(success: result.systemSuccess)
    }
}
