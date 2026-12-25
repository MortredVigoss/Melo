import Foundation

/// Something the person may want to know about one reply while they are not looking at it.
/// ChatStore says what happened; whether and how it is shown is decided in `ReplyNotices.post`.
struct ReplyNotice: Equatable {
    enum Event: Equatable {
        /// The answer is saved in its conversation.
        case completed(text: String)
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

@MainActor enum ReplyNotices {
    static func post(_ notice: ReplyNotice) {
        switch notice.event {
        case .completed(let text): LocalDeviceServices.shared.completed(text: text, background: notice.background)
        case .paused, .failed, .waitingForApproval, .cleared: break
        }
    }
}
