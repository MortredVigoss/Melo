import Foundation

final class FakeNoticeCenter: ReplyNoticeCenter {
    enum Failure: Error { case unavailable }
    struct Shown: Equatable { let chatID: String; let title: String; let body: String }
    var state = ReplyNotifier.Permission.notAsked
    var answer = ReplyNotifier.Permission.allowed
    var fails = false
    var asked = 0
    var shown: [String: Shown] = [:]
    var delivered = 0
    func permission() async -> ReplyNotifier.Permission { state }
    func requestPermission() async throws {
        asked += 1
        if fails { throw Failure.unavailable }
        if state == .notAsked { state = answer }
    }
    // The system keeps one notification per identifier.
    func deliver(id: String, chatID: String, title: String, body: String) { delivered += 1; shown[id] = Shown(chatID: chatID, title: title, body: body) }
    func remove(id: String) { shown[id] = nil }
}

@main struct ReplyNotifierTests {
    @MainActor static func main() async {
        let suite = "ReplyNotifierTests-" + UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        func fresh(_ center: FakeNoticeCenter, language: @escaping () -> String = { "" }) -> ReplyNotifier {
            defaults.removePersistentDomain(forName: suite)
            return ReplyNotifier(center: center, defaults: defaults, copy: { language() + $0 })
        }

        // One switch: turning it on asks iOS, and it is on once iOS agrees.
        var center = FakeNoticeCenter()
        var notifier = fresh(center)
        await notifier.refresh()
        assert(!notifier.isOn && !notifier.blocked && center.asked == 0)
        await notifier.turn(on: true)
        assert(notifier.isOn && !notifier.blocked && !notifier.asking && center.asked == 1)
        await notifier.turn(on: false)
        assert(!notifier.isOn && center.asked == 1)

        // Refused by iOS: said so, then on by itself after the person allows it in Settings.
        center = FakeNoticeCenter(); center.answer = .denied
        notifier = fresh(center)
        await notifier.turn(on: true)
        assert(!notifier.isOn && notifier.blocked && !notifier.askFailed)
        center.state = .allowed
        await notifier.refresh()
        assert(notifier.isOn && !notifier.blocked)

        // A request that never reached the person is not a refusal.
        center = FakeNoticeCenter(); center.fails = true
        notifier = fresh(center)
        await notifier.turn(on: true)
        assert(!notifier.isOn && !notifier.blocked && notifier.askFailed && !notifier.asking)

        // A permission given before there was one switch counts, unless Melo's own was turned off.
        center = FakeNoticeCenter(); center.state = .allowed
        notifier = fresh(center)
        await notifier.refresh()
        assert(notifier.isOn)
        defaults.set(false, forKey: "melo.notifications")
        assert(!notifier.isOn)
        notifier.receive(ReplyNotice(chatID: "a", event: .failed, background: true))
        assert(center.shown.isEmpty, "A switch that is off stays silent")

        // Every way a reply can end or wait is announced, only to someone who left.
        center = FakeNoticeCenter(); center.state = .allowed
        var language = "A:"
        notifier = fresh(center, language: { language })
        let secret = "private answer"
        let events: [ReplyNotice.Event] = [.saved(text: secret, outcome: "completed"), .paused(resumesOnReturn: true), .paused(resumesOnReturn: false), .failed, .waitingForApproval]
        for event in events { notifier.receive(ReplyNotice(chatID: "a", event: event, background: false)) }
        assert(center.delivered == 0)
        var texts = Set<String>()
        for event in events {
            notifier.receive(ReplyNotice(chatID: "a", event: event, background: true))
            assert(center.shown.count == 1, "Newer news replaces the older notification")
            let shown = center.shown.values.first!
            assert(shown.chatID == "a" && shown.title.hasPrefix("A:") && shown.body.hasPrefix("A:"))
            assert(!(shown.title + shown.body).contains(secret))
            texts.insert(shown.title + shown.body)
        }
        assert(texts.count == events.count && center.delivered == events.count)

        // Saving text does not certify the task. Only the receipt may claim completion.
        let saved: [(String?, String)] = [
            ("completed", "Melo 回复已完成"), ("partial", "Melo 已完成部分任务"),
            ("unverified", "Melo 的结果尚未核实"), ("needs_user", "Melo 在等你回答"),
            ("blocked", "Melo 任务受阻"), ("budget_exhausted", "Melo 已用完本轮预算"),
            ("interrupted", "Melo 回复中断了"), (nil, "Melo 的结果尚未核实"), (secret, "Melo 的结果尚未核实")
        ]
        for (outcome, title) in saved {
            let event = ReplyNotice.Event.saved(text: secret, outcome: outcome)
            let before = center.delivered
            notifier.receive(ReplyNotice(chatID: "a", event: event, background: false))
            assert(center.delivered == before, "no notification in the foreground")
            notifier.receive(ReplyNotice(chatID: "a", event: event, background: true))
            let shown = center.shown.values.first!
            assert(center.shown.count == 1 && center.delivered == before + 1)
            assert(shown.title == "A:" + title, "incorrect notice: " + shown.title + " expected " + title)
            assert(shown.body.hasPrefix("A:") && !(shown.title + shown.body).contains(secret))
        }
        let before = center.delivered
        notifier.receive(ReplyNotice(chatID: "a", event: .saved(text: secret, outcome: "cancelled"), background: true))
        assert(center.delivered == before, "a cancelled turn is not a reply")
        await notifier.turn(on: false)
        for (outcome, _) in saved {
            notifier.receive(ReplyNotice(chatID: "a", event: .saved(text: secret, outcome: outcome), background: true))
        }
        assert(center.delivered == before, "do not announce saved messages after opting out")
        await notifier.turn(on: true)

        // The language is the one in use when the notification appears.
        language = "B:"
        notifier.receive(ReplyNotice(chatID: "b", event: .waitingForApproval, background: true))
        assert(center.shown.count == 2 && center.shown.values.contains { $0.chatID == "b" && $0.title.hasPrefix("B:") })

        // An answer takes back that conversation's question and nothing else.
        notifier.receive(ReplyNotice(chatID: "b", event: .cleared, background: false))
        assert(center.shown.values.map(\.chatID) == ["a"])
        // Seeing a conversation takes back whatever it had, also from an earlier launch.
        ReplyNotifier(center: center, defaults: defaults, copy: { $0 }).withdraw(chatID: "a")
        assert(center.shown.isEmpty)
        // A late answer leaves the news that came after the question.
        notifier.receive(ReplyNotice(chatID: "a", event: .waitingForApproval, background: true))
        notifier.receive(ReplyNotice(chatID: "a", event: .saved(text: secret, outcome: "completed"), background: true))
        notifier.receive(ReplyNotice(chatID: "a", event: .cleared, background: true))
        assert(center.shown.count == 1)

        // A card that was open before the person left is announced as they leave, until it is answered.
        center = FakeNoticeCenter(); center.state = .allowed
        notifier = fresh(center)
        notifier.receive(ReplyNotice(chatID: "c", event: .waitingForApproval, background: false))
        assert(center.delivered == 0)
        notifier.enteredBackground()
        assert(center.shown.values.map(\.chatID) == ["c"])
        notifier.withdraw(chatID: "c")
        notifier.enteredBackground()
        assert(center.shown.count == 1, "Looking at the card is not an answer")
        notifier.receive(ReplyNotice(chatID: "c", event: .cleared, background: false))
        assert(center.shown.isEmpty)
        notifier.enteredBackground()
        assert(center.shown.isEmpty)
        // The system stopped the reply while it waited: the pause is the newer news.
        notifier.receive(ReplyNotice(chatID: "c", event: .waitingForApproval, background: true))
        let question = center.shown.values.first!
        notifier.receive(ReplyNotice(chatID: "c", event: .cleared, background: true))
        notifier.receive(ReplyNotice(chatID: "c", event: .paused(resumesOnReturn: true), background: true))
        assert(center.shown.count == 1 && center.shown.values.first! != question)
        notifier.receive(ReplyNotice(chatID: "c", event: .cleared, background: false))
        assert(center.shown.isEmpty, "A reply that goes on again is no longer interrupted")
        print("Reply notifications: switch, permission, replacement, withdrawal and language passed")
    }
}
