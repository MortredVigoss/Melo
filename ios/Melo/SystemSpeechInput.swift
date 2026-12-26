import Foundation
import AVFoundation
import Speech

// Apple speech recognition may use Apple's servers depending on device/language.
// Audio is never attached to a chat or forwarded to the selected LLM by this engine.
final class SystemSpeechInput: ContextualSpeechInputEngine {
    private let audio = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var generation = UUID()
    private var tapped = false
    private var interruption: NSObjectProtocol?
    #if os(iOS)
    private var audioSessionActive = false
    #endif

    func start(locale: String, receive: @escaping (SpeechInputEvent) -> Void) {
        start(locale: locale, contextualStrings: [], receive: receive)
    }

    func start(locale: String, contextualStrings: [String], receive: @escaping (SpeechInputEvent) -> Void) {
        cancel()
        let token = generation
        #if os(iOS)
        // Avoid two authorization callbacks on subsequent taps. Always consult
        // the current grants because the user can revoke either in Settings.
        if SFSpeechRecognizer.authorizationStatus() == .authorized,
           AVCaptureDevice.authorizationStatus(for: .audio) == .authorized {
            begin(locale: locale, contextualStrings: contextualStrings, token: token, receive: receive)
            return
        }
        #endif
        SFSpeechRecognizer.requestAuthorization { [weak self] permission in
            DispatchQueue.main.async {
                guard let self, self.generation == token else { return }
                guard permission == .authorized else {
                    receive(.failure("语音识别未获授权，请在系统设置中允许 Melo 使用语音识别。")); return
                }
                AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                    DispatchQueue.main.async {
                        guard let self, self.generation == token else { return }
                        guard granted else {
                            receive(.failure("麦克风未获授权，请在系统设置中允许 Melo 使用麦克风。")); return
                        }
                        #if os(iOS)
                        // Check again after waiting for the microphone sheet.
                        guard SFSpeechRecognizer.authorizationStatus() == .authorized else {
                            receive(.failure("语音识别未获授权，请在系统设置中允许 Melo 使用语音识别。")); return
                        }
                        #endif
                        self.begin(locale: locale, contextualStrings: contextualStrings, token: token, receive: receive)
                    }
                }
            }
        }
    }

    private func begin(locale: String, contextualStrings: [String], token: UUID, receive: @escaping (SpeechInputEvent) -> Void) {
        let language = locale == "system" ? (Locale.preferredLanguages.first ?? Locale.current.identifier) : locale
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)), recognizer.isAvailable else {
            receive(.failure("当前语言的语音识别暂不可用，请检查网络或更换语言。")); return
        }
        self.recognizer = recognizer
        do {
            #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement)
            try session.setActive(true, options: [])
            audioSessionActive = true
            interruption = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] notification in
                guard Self.interruptionBegan(notification) else { return }
                guard self?.generation == token else { return }
                receive(.failure("录音被系统中断，已保留识别到的文字。"))
            }
            #endif
            let input = audio.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                receive(.failure("没有可用的麦克风，请检查输入设备。")); return
            }
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            request.taskHint = .dictation
            #if os(iOS)
            // Apple accepts at most 100 short phrases. The caller supplies
            // public terms only. Keep system selection of on-device recognition.
            request.contextualStrings = Array(contextualStrings.prefix(100))
            request.addsPunctuation = true
            #endif
            self.request = request
            // Capture this request, never a mutable property: an old tap cannot feed a new session.
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
            tapped = true
            audio.prepare()
            let deliver: (SFSpeechRecognitionResult?, Error?) -> Void = { [weak self] result, error in
                guard self?.generation == token else { return }
                if let result {
                    #if os(iOS)
                    // Words delivered with an error are useful for a draft only.
                    let isFinal = result.isFinal && error == nil
                    #else
                    let isFinal = result.isFinal
                    #endif
                    receive(.transcript(result.bestTranscription.formattedString, final: isFinal))
                }
                if let error, self?.generation == token { receive(.failure("语音识别中断：\(error.localizedDescription)")) }
            }
            #if os(iOS)
            // Attach recognition before capture starts, and deliver partials
            // directly on the main queue without scheduling another UI pass.
            recognizer.queue = .main
            task = recognizer.recognitionTask(with: request, resultHandler: deliver)
            try audio.start()
            #else
            try audio.start()
            task = recognizer.recognitionTask(with: request) { result, error in
                DispatchQueue.main.async { deliver(result, error) }
            }
            #endif
            receive(.listening)
        } catch {
            receive(.failure("无法启动麦克风：\(error.localizedDescription)"))
        }
    }

    #if os(iOS)
    static func interruptionBegan(_ notification: Notification) -> Bool {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let kind = AVAudioSession.InterruptionType(rawValue: raw) else { return false }
        return kind == .began
    }
    #endif
    func finish() {
        stopAudio(finishing: true)
    }

    func cancel() {
        generation = UUID()
        stopAudio(finishing: false)
        task?.cancel(); task = nil
        recognizer = nil
    }

    private func stopAudio(finishing: Bool) {
        if audio.isRunning { audio.stop() }
        if tapped { audio.inputNode.removeTap(onBus: 0); tapped = false }
        if let interruption { NotificationCenter.default.removeObserver(interruption); self.interruption = nil }
        if let request {
            self.request = nil
            request.endAudio()
            #if os(iOS)
            // Signal end-of-input before waiting for audio session deactivation.
            // Only a normal stop should ask for final recognition.
            if finishing, let task, !task.isFinishing { task.finish() }
            #endif
        }
        #if os(iOS)
        if audioSessionActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            audioSessionActive = false
        }
        #endif
    }
}
