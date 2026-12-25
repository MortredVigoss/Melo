import Foundation

/// Where ChatStore reports what happened to a reply.
@MainActor enum ReplyNotices {
    static func post(_ notice: ReplyNotice) {
        if case .completed(let text) = notice.event { LocalDeviceServices.shared.completed(text: text, background: notice.background) }
        ReplyNotifier.shared.receive(notice)
    }
}
