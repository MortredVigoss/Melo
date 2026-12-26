import Combine
import Foundation
import UserNotifications

/// Something the person may want to know about one reply while they are not looking at it.
/// ChatStore says what happened; whether and how it is shown is decided by `ReplyNotifier`.
struct ReplyNotice: Equatable {
    enum Event: Equatable {
        /// A message was persisted. Its text is for foreground speech only.
        /// Whether the task was delivered comes from the shared receipt.
        case saved(text: String, outcome: String?)
        /// Stopped before the end with its progress saved. `resumesOnReturn`: it goes on by itself
        /// once Melo is open again; otherwise the person decides in the conversation.
        case paused(resumesOnReturn: Bool)
        case failed
        /// A confirmation card is open and the reply waits for the answer.
        case waitingForApproval
        /// The reply goes on, or its card was answered or closed: an earlier `paused` or
        /// `waitingForApproval` about this conversation no longer holds.
        case cleared
    }
    let chatID: String
    let event: Event
    /// Melo was in the background when it happened.
    let background: Bool
}

/// The system's notification service, behind the few calls the rules below need.
protocol ReplyNoticeCenter {
    func permission() async -> ReplyNotifier.Permission
    func requestPermission() async throws
    func deliver(id: String, chatID: String, title: String, body: String)
    func remove(id: String)
}

/// Tells a person who left Melo what became of a reply: one notification per
/// conversation, replaced by newer news and taken back once it has been seen.
@MainActor final class ReplyNotifier: NSObject, ObservableObject {
    enum Permission { case unknown, notAsked, allowed, denied }

    static let shared = ReplyNotifier(center: SystemNoticeCenter(), defaults: .standard, copy: { InterfaceCopy.localized($0) })

    @Published private(set) var permission = Permission.unknown
    @Published private(set) var asking = false
    @Published private(set) var askFailed = false
    /// The conversation whose notification was tapped. The workspace opens it and clears this.
    @Published var opened: String?

    private let center: ReplyNoticeCenter
    private let defaults: UserDefaults
    private let copy: (String) -> String
    private let preference = "melo.notifications"
    /// Conversations with an open confirmation card, also one that appeared before the person left.
    private var waiting: Set<String> = []
    /// Conversations whose newest notification is only true until the reply moves on.
    private var unsettled: Set<String> = []

    init(center: ReplyNoticeCenter, defaults: UserDefaults, copy: @escaping (String) -> String) {
        self.center = center; self.defaults = defaults; self.copy = copy
        super.init()
    }

    // MARK: The switch

    /// Nil until the person has used the switch: a permission given to iOS then counts as on.
    private var choice: Bool? { defaults.object(forKey: preference) == nil ? nil : defaults.bool(forKey: preference) }
    var isOn: Bool { choice != false && permission == .allowed }
    /// Wanted here, refused by iOS. Only the system settings can change that.
    var blocked: Bool { choice == true && permission == .denied }

    func refresh() async { permission = await center.permission() }
    func turn(on: Bool) async {
        guard !asking else { return }
        objectWillChange.send()
        defaults.set(on, forKey: preference)
        askFailed = false
        guard on else { return }
        asking = true
        var failed = false
        do { try await center.requestPermission() } catch { failed = true }
        await refresh()
        askFailed = failed && permission != .allowed && permission != .denied
        asking = false
    }

    // MARK: Notifications

    func receive(_ notice: ReplyNotice) {
        if notice.event == .waitingForApproval { waiting.insert(notice.chatID) } else { waiting.remove(notice.chatID) }
        // News of how a reply ended stays when a card is closed or a new reply starts.
        if notice.event == .cleared, unsettled.contains(notice.chatID) { withdraw(chatID: notice.chatID) }
        if notice.background { announce(notice.event, chatID: notice.chatID) }
    }
    /// A card that was already on screen when the person left still waits for them.
    func enteredBackground() {
        for chatID in waiting { announce(.waitingForApproval, chatID: chatID) }
    }
    private func announce(_ event: ReplyNotice.Event, chatID: String) {
        guard choice != false, let text = event.lockScreenCopy else { return }
        if event.ended { unsettled.remove(chatID) } else { unsettled.insert(chatID) }
        center.deliver(id: identifier(chatID), chatID: chatID, title: copy(text.title), body: copy(text.body))
    }
    /// The person has the conversation in front of them.
    func withdraw(chatID: String) {
        unsettled.remove(chatID)
        center.remove(id: identifier(chatID))
    }
    private func identifier(_ chatID: String) -> String { "melo.reply." + chatID }
}

private extension ReplyNotice.Event {
    /// Catalog keys. The lock screen shows them, so they never carry conversation content.
    var lockScreenCopy: (title: String, body: String)? {
        switch self {
        case .saved(_, let outcome):
            switch outcome {
            case "completed": return ("Melo 回复已完成", "打开 Melo 查看结果。")
            case "partial": return ("Melo 已完成部分任务", "打开 Melo 查看进度。")
            case "needs_user": return ("Melo 在等你回答", "打开 Melo 回答问题。")
            case "budget_exhausted": return ("Melo 已用完本轮预算", "打开 Melo 查看进度。")
            case "blocked": return ("Melo 任务受阻", "打开 Melo 查看原因。")
            case "failed": return ("Melo 回复失败了", "打开 Melo 查看原因。")
            case "interrupted": return ("Melo 回复中断了", "打开 Melo 查看进度。")
            case "cancelled": return nil
            // Unverified, missing or a status introduced by a newer core.
            default: return ("Melo 的结果尚未核实", "打开 Melo 查看结果。")
            }
        case .paused(let resumesOnReturn): return ("Melo 回复中断了", resumesOnReturn ? "回到 Melo 会接着回复。" : "打开 Melo 查看进度。")
        case .failed: return ("Melo 回复失败了", "打开 Melo 查看原因。")
        case .waitingForApproval: return ("Melo 在等你确认", "打开 Melo 允许或拒绝。")
        case .cleared: return nil
        }
    }
    var ended: Bool {
        switch self {
        case .saved, .failed: return true
        default: return false
        }
    }
}

extension ReplyNotifier: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let chatID = response.notification.request.content.userInfo[SystemNoticeCenter.chatKey] as? String
        Task { @MainActor in
            self.opened = chatID
            completionHandler()
        }
    }
}

struct SystemNoticeCenter: ReplyNoticeCenter {
    static let chatKey = "chatID"
    func permission() async -> ReplyNotifier.Permission {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        switch settings.authorizationStatus {
        case .notDetermined: return .notAsked
        case .denied: return .denied
        default: return .allowed
        }
    }
    func requestPermission() async throws {
        _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
    }
    func deliver(id: String, chatID: String, title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title; content.body = body; content.sound = .default
        content.userInfo = [Self.chatKey: chatID]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }
    func remove(id: String) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [id])
        center.removeDeliveredNotifications(withIdentifiers: [id])
    }
}
