#if DEBUG && targetEnvironment(simulator)
import UIKit

/// Explicit simulator-only acceptance entry. Never touches device accounts or
/// real chat storage; exercises ChatStore with a cancellable fixture transport.
@MainActor enum ReplyBackgroundVerification {
    static var running = false
    static func run() async {
        guard !running else { return }; running = true
        let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("BackgroundVerification-" + UUID().uuidString)
        let report = root.deletingLastPathComponent().appendingPathComponent("background-verification.json")
        var result: [String: Any] = ["passed": false, "directory": root.path]
        func save() { if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) { try? BackgroundReplyStorage.write(data, to: report) } }
        do {
            let scheduler = VerificationScheduler()
            var requests = 0, effects = 0, cancellations = 0
            let directory = root.appendingPathComponent("expiry")
            let store = ChatStore(directory: directory, background: ReplyBackgroundLifetime(scheduler: scheduler), replyLoader: { _, _ in
                requests += 1
                do { try await Task.sleep(for: .milliseconds(120)) }
                catch { cancellations += 1; throw error }
                effects += 1
                return ModelReply(text: "完整回答", sources: [], searched: false)
            })
            let chatID = store.newChat()!
            store.send("后台测试", chatID: chatID)
            try await waitUntil { requests == 1 }
            let originalRun = store.scenes(for: chatID).last!.runId
            store.leavingForeground(); store.enteredBackground()
            scheduler.expiration?()
            try await waitUntil { !store.anySending }
            guard requests == 1, effects == 0, cancellations == 1, !store.anySending,
                  store.scenes(for: chatID).last?.status == "interrupted", store.chats.first?.messages.count == 1,
                  store.interruptionNotice(for: chatID) != nil else { throw VerificationError.failed("expiry or cancellation") }
            let reloaded = ChatStore(directory: directory, background: ReplyBackgroundLifetime(scheduler: VerificationScheduler()), replyLoader: { _, _ in
                requests += 1
                do { try await Task.sleep(for: .milliseconds(80)) } catch { cancellations += 1; throw error }
                effects += 1; return ModelReply(text: "恢复后的回答", sources: [], searched: false)
            })
            guard reloaded.chats.first?.messages.count == 1, reloaded.interruptionNotice(for: chatID) != nil else { throw VerificationError.failed("restart recovery") }
            reloaded.becameActive(); reloaded.becameActive()
            try await waitUntil { !reloaded.anySending }
            guard requests == 2, effects == 1, reloaded.chats.first?.messages.count == 2,
                  reloaded.scenes(for: chatID).map(\.runId) == [originalRun],
                  reloaded.scenes(for: chatID).last?.status == "completed" else { throw VerificationError.failed("same-run recovery") }
            reloaded.send("手动停止", chatID: chatID)
            try await waitUntil { requests == 3 }; reloaded.cancel()
            try await waitUntil { !reloaded.anySending }; reloaded.becameActive()
            guard cancellations == 2, effects == 1, !reloaded.anySending, reloaded.scenes(for: chatID).last?.status == "cancelled" else { throw VerificationError.failed("manual cancel") }
            // URLSession can cancel a stream between willResignActive and didEnterBackground.
            var calls = 0, disconnect = false
            let switching = ChatStore(directory: root.appendingPathComponent("inactive-network"),
                                      background: ReplyBackgroundLifetime(scheduler: VerificationScheduler()), replyLoader: { _, _ in
                calls += 1
                if calls == 1 {
                    try await waitUntil { disconnect }
                    throw URLError(.cancelled)
                }
                return ModelReply(text: "续行成功")
            })
            switching.becameActive()
            let switchingChat = switching.newChat()!
            switching.send("切换时网络中断", chatID: switchingChat)
            try await waitUntil { calls == 1 }
            let original = switching.scenes(for: switchingChat).last?.runId
            switching.leavingForeground(); disconnect = true
            try await waitUntil { !switching.anySending }
            guard switching.canContinueReply(switchingChat), calls == 1 else { throw VerificationError.failed("inactive cancellation lost checkpoint") }
            switching.becameActive(); switching.becameActive()
            try await waitUntil { !switching.anySending }
            guard calls == 2, switching.scenes(for: switchingChat).count == 1,
                  switching.scenes(for: switchingChat).last?.runId == original,
                  switching.chats.first?.messages.map(\.role) == ["user", "assistant"],
                  switching.chats.first?.messages.last?.content == "续行成功" else { throw VerificationError.failed("inactive interruption resumed more than once") }
            result["inactiveNetworkRecovery"] = "same run, single delivered reply"
            // Existing records retain bytes while their file protection migrates.
            let legacy = root.appendingPathComponent("legacy.json"), bytes = Data("{\"keep\":true}".utf8)
            try bytes.write(to: legacy, options: [.atomic, .completeFileProtection])
            try BackgroundReplyStorage.prepare([legacy])
            guard try Data(contentsOf: legacy) == bytes else { throw VerificationError.failed("storage migration changed data") }
            let protection = try FileManager.default.attributesOfItem(atPath: legacy.path)[.protectionKey] as? FileProtectionType
            if let protection, protection != .completeUntilFirstUserAuthentication { throw VerificationError.failed("lock-screen file protection") }
            result["lockScreenProtection"] = protection == nil ? "Simulator does not expose protection attributes; real-device lock test pending" : "completeUntilFirstUserAuthentication"
            result["storeRegression"] = "passed: expiry/reload/same-run foreground continuation/manual stop/storage migration bytes preserved"
            result["requests"] = requests; result["completedEffects"] = effects; result["cancelledRequests"] = cancellations

            // A real iOS allowance, with a delayed transport. Switch to Settings
            // after the ready marker to test suspension without a debugger.
            var departures = 0, returns = 0, completedInBackground = 0
            let counted = CountingSystemScheduler()
            let realDirectory = root.appendingPathComponent("real-allowance")
            let real = ChatStore(directory: realDirectory, background: ReplyBackgroundLifetime(scheduler: counted), replyLoader: { _, _ in
                let deadline = ContinuousClock.now.advanced(by: .seconds(25))
                while departures < 2 {
                    guard ContinuousClock.now < deadline else { throw VerificationError.failed("second background transition missing") }
                    try await Task.sleep(for: .milliseconds(100))
                }
                try await Task.sleep(for: .seconds(12))
                if UIApplication.shared.applicationState == .background { completedInBackground += 1 }
                return ModelReply(text: "后台完整回答", sources: [], searched: false)
            })
            let resign = NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { real.leavingForeground() }
            }
            defer { NotificationCenter.default.removeObserver(resign) }
            let observer = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated {
                    real.enteredBackground(); departures += 1
                    result["departures"] = departures; save()
                }
            }
            defer { NotificationCenter.default.removeObserver(observer) }
            let active = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated {
                    real.becameActive()
                    if departures > 0 { returns += 1; result["returns"] = returns; save() }
                }
            }
            defer { NotificationCenter.default.removeObserver(active) }
            let first = real.newChat()!
            real.send("第一条后台回复", chatID: first)
            let second = real.newChat()!
            real.send("第二条后台回复", chatID: second)
            guard first != second, real.isSending(first), real.isSending(second) else { throw VerificationError.failed("two independent chats") }
            // Stay in Melo long enough to exercise the production foreground preparation.
            try await waitUntil(timeout: .seconds(12)) { counted.attempted == 1 }
            guard departures == 0 else { throw VerificationError.failed("request did not start in foreground") }
            let foregroundRequests = counted.attempted
            result["foregroundRequests"] = foregroundRequests
            result["backgroundProtection"] = real.replyBackgroundStatus
            result["phase"] = "ready-to-background"; save()
            while real.anySending { try await Task.sleep(for: .milliseconds(200)) }
            let snapshot = try JSONDecoder().decode(SyncSnapshot.self, from: Data(contentsOf: realDirectory.appendingPathComponent("conversations.json")))
            guard departures >= 2, returns >= 1, completedInBackground == 2, counted.accepted <= 1,
                  counted.attempted >= foregroundRequests, counted.attempted <= foregroundRequests + departures, snapshot.chats.count == 2,
                  [first, second].allSatisfy({ id in
                      guard let chat = snapshot.chats.first(where: { $0.id == id }) else { return false }
                      return chat.messages.count == 2 && chat.messages.last?.content == "后台完整回答" && real.scenes(for: id).last?.status == "completed"
                  }) else { throw VerificationError.failed("shared background continuation or persisted replies") }
            result["phase"] = "complete"; result["sawBackground"] = true
            result["completedWhileBackground"] = completedInBackground
            result["continuedRequests"] = counted.attempted; result["acceptedRequests"] = counted.accepted
            result["systemGrants"] = counted.granted
            result["replyPersisted"] = true; result["passed"] = true
        } catch { result["failure"] = error.localizedDescription }
        save()
    }
    private static var coldStore: ChatStore?
    static func coldLaunch(resume: Bool) async {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let directory = base.appendingPathComponent("ContinuityProcessFixture")
        let report = base.appendingPathComponent("continuity-process-verification.json")
        func save(_ value: [String: String]) throws {
            try BackgroundReplyStorage.write(JSONEncoder().encode(value), to: report)
        }
        do {
            if !resume, FileManager.default.fileExists(atPath: directory.path) { try FileManager.default.removeItem(at: directory) }
            var issued = 0
            let store = ChatStore(directory: directory, replyLoader: { _, _ in
                issued += 1
                if !resume { try await Task.sleep(for: .seconds(120)) }
                return ModelReply(text: "冷启动续行完成")
            })
            coldStore = store
            if !resume {
                guard let chat = store.newChat() else { throw VerificationError.failed("create fixture") }
                store.send("冷启动续行", chatID: chat)
                try await waitUntil { issued == 1 }
                guard let run = store.scenes(for: chat).last else { throw VerificationError.failed("missing original run") }
                try save(["phase": "kill-ready", "chat": chat, "run": run.runId])
            } else {
                let seed = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: report))
                guard let chat = seed["chat"], store.canContinueReply(chat) else { throw VerificationError.failed("no cold continuation") }
                store.continueReply(chat); store.becameActive()
                try await waitUntil { !store.anySending }
                guard issued == 1, store.scenes(for: chat).count == 1, store.scenes(for: chat).last?.runId == seed["run"],
                      store.scenes(for: chat).last?.status == "completed", let messages = store.chats.first?.messages,
                      messages.map(\.role) == ["user","assistant"], messages.last?.content == "冷启动续行完成" else {
                    throw VerificationError.failed("process resume identity or delivery")
                }
                try save(["phase": "passed", "sameRun": "true", "userMessages": "1", "assistantMessages": "1"])
            }
        } catch { try? save(["failure": error.localizedDescription]) }
    }
    // Wait for observable completion, not a timer that races the renderer/main actor.
    private static func waitUntil(timeout: Duration = .seconds(5), _ predicate: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while !predicate() {
            guard ContinuousClock.now < deadline else { throw VerificationError.failed("fixture state timed out") }
            try await Task.sleep(for: .milliseconds(10))
        }
    }
    enum VerificationError: LocalizedError {
        case failed(String)
        var errorDescription: String? { if case let .failed(message) = self { return message }; return nil }
    }
}
@MainActor private final class CountingSystemScheduler: ReplyBackgroundScheduling {
    let system = IOSReplyBackground()
    var attempted = 0, accepted = 0, granted = 0
    func beginShort(expiration: @escaping () -> Void) -> Int? { system.beginShort(expiration: expiration) }
    func endShort(_ id: Int) { system.endShort(id) }
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool {
        attempted += 1
        let ok = system.requestContinued(id: id) { lease in self.granted += 1; launch(lease) }
        if ok { accepted += 1 }
        return ok
    }
    func cancelPending(id: String) { system.cancelPending(id: id) }
}
@MainActor private final class VerificationScheduler: ReplyBackgroundScheduling {
    var expiration: (() -> Void)?
    func beginShort(expiration: @escaping () -> Void) -> Int? { self.expiration = expiration; return 1 }
    func endShort(_ id: Int) { expiration = nil }
    func requestContinued(id: String, launch: @escaping (ReplyBackgroundLease) -> Void) -> Bool { false }
    func cancelPending(id: String) {}
}
#endif
