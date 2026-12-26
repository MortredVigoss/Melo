import Foundation
import Combine

enum SpeechInputEvent {
    case listening
    case transcript(String, final: Bool)
    case failure(String)
}

protocol SpeechInputEngine: AnyObject {
    func start(locale: String, receive: @escaping (SpeechInputEvent) -> Void)
    func finish()
    func cancel()
}

protocol ContextualSpeechInputEngine: SpeechInputEngine {
    func start(locale: String, contextualStrings: [String], receive: @escaping (SpeechInputEvent) -> Void)
}

struct VoiceInputSnapshot: Equatable {
    var sessionID = ""
    var status = "idle"
    var partial = ""
    var finalText = ""
    var error = ""
    var notice = ""
    var active: Bool { ["requesting", "listening", "stopping"].contains(status) }
    var recording: Bool { status == "listening" }
}

// Shared by macOS and iPhone. All engine callbacks and UI calls run on main.
// Session identity prevents a late permission/result callback from changing a new draft.
final class VoiceInput: ObservableObject {
    // Streaming text only invalidates the small preview, not the full chat history.
    let objectWillChange = ObservableObjectPublisher()
    let preview = CurrentValueSubject<String, Never>("")
    private(set) var state = VoiceInputSnapshot()
    var onUpdate: ((VoiceInputSnapshot) -> Void)?
    private let engine: SpeechInputEngine
    private var generation: UUID?
    private var submit: ((String) -> Void)?
    private var deadline: DispatchWorkItem?
    private var finalDeadline: DispatchWorkItem?
    private var commit: ((String) -> Void)?
    private let recordingLimit: TimeInterval
    private let finalWait: TimeInterval

    init(engine: SpeechInputEngine, recordingLimit: TimeInterval = 60, finalWait: TimeInterval = 2) {
        self.engine = engine
        self.recordingLimit = recordingLimit
        self.finalWait = finalWait
    }

    func start(id: String = UUID().uuidString, locale: String = Locale.current.identifier,
               contextualStrings: [String] = [], commit: ((String) -> Void)? = nil) {
        guard generation == nil else { return }
        let token = UUID()
        generation = token
        self.commit = commit
        state = VoiceInputSnapshot(sessionID: id, status: "requesting")
        publish()
        let handler: (SpeechInputEvent) -> Void = { [weak self] event in self?.receive(event, token: token) }
        if let contextual = engine as? ContextualSpeechInputEngine, !contextualStrings.isEmpty {
            contextual.start(locale: locale, contextualStrings: contextualStrings, receive: handler)
        } else {
            engine.start(locale: locale, receive: handler)
        }
    }

    private func receive(_ event: SpeechInputEvent, token: UUID) {
        guard generation == token else { return }
        switch event {
        case .listening:
            guard state.status == "requesting" else { return }
            state.status = "listening"
            let timer = DispatchWorkItem { [weak self] in
                guard let self, self.generation == token else { return }
                self.stop()
            }
            deadline = timer
            DispatchQueue.main.asyncAfter(deadline: .now() + recordingLimit, execute: timer)
            publish()
        case .transcript(let text, let final):
            let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if final {
                if !clean.isEmpty { state.partial = clean }
                complete(confirmed: !clean.isEmpty, notice: clean.isEmpty && !state.partial.isEmpty ? Self.unconfirmed : "")
            } else if !clean.isEmpty && state.partial != clean {
                state.partial = clean
                preview.send(clean)
                onUpdate?(state)
            }
        case .failure(let message):
            // Keep recognized words available for correction even if the service disconnects.
            complete(error: message)
        }
    }

    private static let unconfirmed = "已保留当前转写，未收到最终确认，请核对文字。"

    // Set the intent before finish(), which may synchronously deliver its last words.
    func stopAndSend(_ confirmed: @escaping (String) -> Void) {
        guard state.recording, generation != nil, submit == nil else { return }
        submit = confirmed
        stop()
    }

    func stop() {
        guard let token = generation else { return }
        if state.status == "requesting" { cancel(); return }
        guard state.status == "listening" else { return }
        deadline?.cancel()
        state.status = "stopping"
        publish()
        let timer = DispatchWorkItem { [weak self] in
            guard let self, self.generation == token else { return }
            self.complete(notice: Self.unconfirmed)
        }
        finalDeadline = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + finalWait, execute: timer)
        engine.finish()
    }

    func cancel() {
        generation = nil
        submit = nil
        commit = nil
        deadline?.cancel(); finalDeadline?.cancel()
        engine.cancel()
        state = VoiceInputSnapshot()
        publish()
    }

    private func complete(confirmed: Bool = false, error: String = "", notice: String = "") {
        guard generation != nil else { return }
        generation = nil // invalidate before engine.cancel() can emit its own error
        deadline?.cancel(); finalDeadline?.cancel()
        engine.cancel()
        let text = state.partial
        state.status = error.isEmpty ? "ready" : "error"
        state.partial = ""
        state.finalText = text
        state.error = error
        state.notice = text.isEmpty && error.isEmpty ? "没有识别到文字，请重试。" : notice
        let apply = commit, send = submit
        commit = nil
        submit = nil
        if !text.isEmpty {
            apply?(text)
            if confirmed { send?(text) }
        }
        publish()
    }

    private func publish() {
        if preview.value != state.partial { preview.send(state.partial) }
        objectWillChange.send()
        onUpdate?(state)
    }
}
