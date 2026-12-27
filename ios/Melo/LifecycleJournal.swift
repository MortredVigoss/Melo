import Foundation

struct LifecycleEvent: Codable, Identifiable {
    var id = UUID().uuidString
    var time = timestamp()
    var session: String
    var kind: String
    var requestActive: Bool
    var schedulerErrorCode: Int?
}
enum ReplySchedulerEvent: String {
    case registrationFailed = "bg-register-failed"
    case rejected = "bg-rejected"
    case submitted = "bg-submitted"
    case granted = "bg-granted"
    case shortExpired = "bg-short-expired"
    case continuedExpired = "bg-continued-expired"
    case reportedFailure = "bg-reported-failure"
}
/// Local bounded breadcrumbs, not a crash detector. No prompts, URLs or account data.
final class LifecycleJournal {
    let file: URL
    let session = UUID().uuidString
    private(set) var events: [LifecycleEvent] = []
    private(set) var error: String?
    init(file: URL) {
        self.file = file
        if let bytes = try? Data(contentsOf: file), bytes.count < 128 * 1024,
           let saved = try? JSONDecoder().decode([LifecycleEvent].self, from: bytes) { events = Array(saved.suffix(80)) }
    }
    func record(_ kind: String, requestActive: Bool) {
        guard ["launch", "active", "inactive", "background", "termination-callback", "request-start", "request-end", "memory-warning"].contains(kind) else { return }
        append(LifecycleEvent(session: session, kind: kind, requestActive: requestActive))
    }
    func recordBackground(_ event: ReplySchedulerEvent, code: Int? = nil) {
        append(LifecycleEvent(session: session, kind: event.rawValue,
                              requestActive: events.last?.requestActive ?? false,
                              schedulerErrorCode: event == .rejected ? code : nil))
    }
    private func append(_ event: LifecycleEvent) {
        let next = Array((events + [event]).suffix(80))
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(next)
            #if os(iOS)
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: file, options: .atomic)
            #endif
            events = next; error = nil
        } catch { self.error = "本机运行记录暂时无法保存。" }
    }
}
