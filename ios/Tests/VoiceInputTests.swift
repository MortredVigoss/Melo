import Foundation
import Combine

final class FakeSpeech: ContextualSpeechInputEngine {
    var hints = [String]()
    var finishEvent: SpeechInputEvent?
    func start(locale: String, contextualStrings: [String], receive: @escaping (SpeechInputEvent) -> Void) {
        hints = contextualStrings
        start(locale: locale, receive: receive)
    }
    var callbacks: [(SpeechInputEvent) -> Void] = []
    var finishes = 0
    var cancels = 0
    func start(locale: String, receive: @escaping (SpeechInputEvent) -> Void) { callbacks.append(receive) }
    func finish() { finishes += 1; if let event = finishEvent { callbacks.last?(event) } }
    func cancel() { cancels += 1 }
}

@main struct VoiceInputTests {
    static func main() {
        let engine = FakeSpeech()
        let voice = VoiceInput(engine: engine, recordingLimit: 0.03, finalWait: 0.02)
        var draft = "原来的草稿", commits = 0
        func commit(_ text: String) { draft += "\n" + text; commits += 1 }
        voice.start(id: "first", commit: commit)
        voice.start(id: "duplicate", commit: commit)
        assert(engine.callbacks.count == 1)
        voice.cancel()
        engine.callbacks[0](.listening)
        assert(!voice.state.active)
        voice.start(id: "second", commit: commit)
        engine.callbacks[0](.transcript("旧文本", final: true))
        engine.callbacks[1](.listening)
        engine.callbacks[1](.transcript("新的", final: false))
        voice.stop()
        assert(engine.finishes == 1 && voice.state.status == "stopping" && commits == 0)
        engine.callbacks[1](.transcript("新的尾字", final: true))
        engine.callbacks[1](.failure("取消后的迟到错误"))
        assert(draft == "原来的草稿\n新的尾字" && commits == 1 && voice.state.error.isEmpty)
        voice.start(id: "third", commit: commit)
        engine.callbacks[2](.listening)
        engine.callbacks[2](.transcript("网络断开前", final: false))
        engine.callbacks[2](.failure("网络断开"))
        assert(commits == 2 && voice.state.error == "网络断开")
        voice.start(id: "fourth", commit: commit)
        engine.callbacks[3](.listening)
        engine.callbacks[3](.transcript("计时结束", final: false))
        let deadline = Date().addingTimeInterval(2)
        while voice.state.active && Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        assert(commits == 3 && !voice.state.active && !voice.state.notice.isEmpty)
        voice.start(id: "fifth", commit: commit)
        engine.callbacks[4](.transcript("", final: true))
        assert(commits == 3 && voice.state.notice.contains("没有识别"))
        // Only a confirmed tail may send. A recognizer can finish synchronously.
        let mic = FakeSpeech()
        let session = VoiceInput(engine: mic, recordingLimit: 10, finalWait: 0.03)
        var input = "typed", sent = [String](), previews = [String](), renders = 0
        let sub = session.preview.sink { previews.append($0) }
        let changes = session.objectWillChange.sink { renders += 1 }
        func record() {
            session.start(id: "reused", locale: "en-US", contextualStrings: ["Melo", "GitHub"]) { text in input += "/" + text }
            mic.callbacks.last?(.listening)
        }
        record()
        assert(mic.hints == ["Melo", "GitHub"])
        let old = mic.callbacks.last!
        let count = renders
        for _ in 0..<25 { old(.transcript("the", final: false)) }
        old(.transcript("the last", final: false))
        assert(renders == count && previews == ["", "the", "the last"])
        session.stopAndSend { _ in sent.append(input) }
        session.stopAndSend { _ in sent.append("second tap") }
        assert(sent.isEmpty && mic.finishes == 1 && session.state.status == "stopping")
        old(.transcript("the last word.", final: true))
        old(.transcript("duplicate", final: true))
        assert(sent == ["typed/the last word."] && input == sent.first)
        record()
        old(.transcript("wrong generation", final: true))
        assert(session.state.recording)
        mic.finishEvent = .transcript("final in finish", final: true)
        session.stopAndSend { _ in sent.append(input) }
        assert(sent.count == 2 && sent.last == "typed/the last word./final in finish")
        for end in [SpeechInputEvent.failure("interruption"), .transcript("", final: true)] {
            record()
            mic.callbacks.last?(.transcript("keep", final: false))
            mic.finishEvent = end
            session.stopAndSend { _ in sent.append("unexpected") }
            assert(input.hasSuffix("/keep") && sent.count == 2)
        }
        mic.finishEvent = nil
        record()
        mic.callbacks.last?(.transcript("timeout", final: false))
        session.stopAndSend { _ in sent.append("timeout") }
        let end = Date().addingTimeInterval(1)
        while session.state.active && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.005)) }
        assert(!session.state.active && !session.state.notice.isEmpty && input.hasSuffix("/timeout") && sent.count == 2)
        record()
        session.stopAndSend { _ in sent.append("late") }
        session.cancel()
        mic.callbacks.last?(.transcript("late after cancel", final: true))
        assert(sent.count == 2 && !input.contains("late"))
        record()
        mic.finishEvent = .transcript("manual", final: true)
        session.stop()
        assert(sent.count == 2 && input.hasSuffix("/manual"))
        withExtendedLifetime((sub,changes)) {}
        print("Voice input passed: draft preservation, final tail, cancellation, stale callbacks, errors, deadlines")
    }
}
