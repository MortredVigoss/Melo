import Foundation

final class FakeCallAudio: VoiceCallAudio {
    var receive: ((VoiceCallAudioEvent) -> Void)?
    var starts = 0, restarts = 0, stopPlaybacks = 0, stops = 0
    var played: [VoiceCallClip] = []
    var muted: [Bool] = []
    func start(locale: String, receive: @escaping (VoiceCallAudioEvent) -> Void) { starts += 1; self.receive = receive }
    func restartRecognition() { restarts += 1 }
    func play(_ clip: VoiceCallClip) { played.append(clip) }
    func stopPlayback() { stopPlaybacks += 1 }
    func setMuted(_ muted: Bool) { self.muted.append(muted) }
    func stop() { stops += 1 }
    func send(_ event: VoiceCallAudioEvent) { receive?(event) }
}

final class ManualClock: VoiceCallScheduling {
    final class Item: VoiceCallCancellable {
        let due: TimeInterval; let work: () -> Void; var cancelled = false
        init(due: TimeInterval, work: @escaping () -> Void) { self.due = due; self.work = work }
        func cancel() { cancelled = true }
    }
    private(set) var now: TimeInterval = 100
    private var items: [Item] = []
    func schedule(after delay: TimeInterval, _ work: @escaping () -> Void) -> VoiceCallCancellable {
        let item = Item(due: now + delay, work: work); items.append(item); return item
    }
    func advance(_ seconds: TimeInterval) {
        let target = now + seconds
        while let next = items.filter({ !$0.cancelled && $0.due <= target }).min(by: { $0.due < $1.due }) {
            now = next.due
            items.removeAll { $0 === next }
            next.work()
        }
        now = target
        items.removeAll { $0.cancelled }
    }
}
