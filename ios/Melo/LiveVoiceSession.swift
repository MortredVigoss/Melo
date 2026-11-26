import Foundation

struct LiveVoiceAnswer {
    let id = UUID().uuidString
    let text: String
    let wav: Data?

    var source: VoiceCallClip.Source {
        if let wav { return .audio(wav,mimeType:"audio/wav") }
        return .speech(voice:nil,language:text.range(of:#"\p{Han}"#,options:.regularExpression) == nil ? "en" : "zh-CN")
    }
}

private final class LiveVoiceNoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) { completionHandler(nil) }
}

// One socket per utterance. Neither anonymous PCM deltas nor a delayed delegation
// can be accidentally assigned to the next user, chat, or redialed call.
final class LiveVoiceSession {
    let profile: LiveVoiceProfile
    private let bulletin: String?
    private let connection: URLSession
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var writer: Task<Void, Never>?
    private var deadline: DispatchWorkItem?
    private let created = ProcessInfo.processInfo.systemUptime
    private var lastVoice: TimeInterval?
    private var input = Data()
    private var output = Data()
    private var text = ""
    private var ready = false
    private var closingForDelivery = false
    private var providerDone = false
    private(set) var delegated = false
    private(set) var sealed = false
    private var finished = false
    private var callback: ((LiveVoiceAnswer?) -> Void)?
    private var resolvedAnswer: LiveVoiceAnswer?
    private let silence = Data(repeating: 0, count: 640)

    init(profile: LiveVoiceProfile, preRoll: Data, bulletin: String? = nil) {
        self.bulletin = bulletin
        self.profile = profile
        input = preRoll
        connection = URLSession(configuration: .ephemeral, delegate: LiveVoiceNoRedirect(), delegateQueue: nil)
    }

    func start() {
        guard let request = Self.request(profile) else {
            finish(nil)
            return
        }
        let ws = connection.webSocketTask(with: request)
        ws.maximumMessageSize = 2 * 1024 * 1024
        socket = ws
        ws.resume()
        let limit = DispatchWorkItem { [weak self] in self?.finish(nil) }
        deadline = limit
        DispatchQueue.main.asyncAfter(deadline: .now() + 30, execute: limit)
        reader = Task { @MainActor [weak self, weak ws] in
            guard let self, let ws else { return }
            do {
                try await Self.send(LiveVoiceWire.start(self.profile, readingBulletin:self.bulletin != nil), to: ws)
                while !Task.isCancelled, !self.finished {
                    let frame = try await ws.receive()
                    guard !self.finished else { return }
                    let data: Data
                    switch frame {
                    case .data(let d): data = d
                    case .string(let s): data = Data(s.utf8)
                    @unknown default:
                        self.finish(nil)
                        return
                    }
                    guard let item = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                        self.finish(nil)
                        return
                    }
                    self.receive(LiveVoiceWire.signal(item, provider: self.profile.provider))
                }
            } catch { self.finish(nil) }
        }
    }

    func append(_ pcm: Data) {
        guard !sealed, !finished else { return }
        guard input.count + pcm.count <= 16000 * 2 * 6 else {
            finish(nil)
            return
        }
        input.append(pcm)
    }

    func resolve(_ callback: @escaping (LiveVoiceAnswer?) -> Void) {
        sealed = true
        if finished {
            callback(resolvedAnswer)
            return
        }
        self.callback = callback
        // An unacknowledged handshake must not make the user wait an entire turn.
        if !ready {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                if let self, !self.ready { self.finish(nil) }
            }
        }
        if providerDone { deliver() }
    }

    private static func request(_ profile: LiveVoiceProfile) -> URLRequest? {
        guard let url = URL(string: profile.endpoint) else { return nil }
        var request = URLRequest(url: url)
        if profile.provider == .openAI {
            request.setValue("Bearer " + profile.key, forHTTPHeaderField: "Authorization")
        } else {
            request.setValue(profile.key, forHTTPHeaderField: "X-Api-Key")
        }
        return request
    }

    // A probe must receive the provider's session acknowledgement. It never opens
    // a microphone, sends audio or writes the edited configuration.
    static func probe(_ profile: LiveVoiceProfile) async throws {
        let p = try profile.validated()
        guard let request = request(p) else { throw LiveVoiceError("语音连接地址无效。") }
        let session = URLSession(configuration: .ephemeral, delegate: LiveVoiceNoRedirect(), delegateQueue: nil)
        let ws = session.webSocketTask(with: request)
        defer {
            ws.cancel(with: .normalClosure, reason: nil)
            session.invalidateAndCancel()
        }
        try await withTaskCancellationHandler(
            operation: {
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask {
                        ws.resume()
                        try await send(LiveVoiceWire.start(p), to: ws)
                        while !Task.isCancelled {
                            let frame = try await ws.receive()
                            let bytes: Data
                            switch frame {
                            case .data(let d): bytes = d
                            case .string(let s): bytes = Data(s.utf8)
                            @unknown default: throw LiveVoiceError("语音服务返回了无法识别的消息。")
                            }
                            guard let event = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
                                continue
                            }
                            switch LiveVoiceWire.signal(event, provider: p.provider) {
                            case .ready: return
                            case .failed, .closed: throw LiveVoiceError("语音服务拒绝创建会话，请检查密钥、模型和音色。")
                            default: continue
                            }
                        }
                        throw CancellationError()
                    }
                    group.addTask {
                        try await Task.sleep(nanoseconds: 8_000_000_000)
                        throw LiveVoiceError("语音服务连接超时。")
                    }
                    defer {
                        ws.cancel(with: .normalClosure, reason: nil)
                        group.cancelAll()
                    }
                    try await group.next()
                }
            }, onCancel: { ws.cancel(with: .goingAway, reason: nil) })
    }

    private static func send(_ value: [String: Any], to socket: URLSessionWebSocketTask) async throws {
        let body = try JSONSerialization.data(withJSONObject: value)
        try await socket.send(.string(String(decoding: body, as: UTF8.self)))
    }

    private func receive(_ signal: LiveVoiceSignal) {
        switch signal {
        case .ready:
            guard !ready, let ws = socket else { return }
            ready = true
            writer = Task { @MainActor [weak self] in
                do {
                    if let self, let bulletin = self.bulletin {
                        try await Self.send(LiveVoiceWire.readAloud(bulletin, provider:self.profile.provider), to:ws)
                    }
                    while !Task.isCancelled, let self, !self.finished, !self.closingForDelivery {
                        let frameStart = DispatchTime.now().uptimeNanoseconds
                        var frame = self.silence
                        let count = min(frame.count, self.input.count)
                        if count > 0 {
                            frame.replaceSubrange(0..<count, with: self.input.prefix(count))
                            self.input.removeFirst(count)
                        }
                        try await Self.send(LiveVoiceWire.append(frame, provider: self.profile.provider), to: ws)
                        self.checkEndpoint()
                        let elapsed = DispatchTime.now().uptimeNanoseconds - frameStart
                        if elapsed < 20_000_000 { try await Task.sleep(nanoseconds: 20_000_000 - elapsed) }
                    }
                } catch { self?.finish(nil) }
            }
        case .delegate:
            delegated = true
            finish(nil)
        case .failed: finish(nil)
        case .audio(let data):
            // Live has no audio-done event. Keep audible samples plus the short
            // trailing silence; do not log audio or mistake leading silence for an answer.
            let audible = data.withUnsafeBytes { bytes -> Bool in
                var offset = 0
                while offset + 1 < bytes.count {
                    if abs(Int(bytes.loadUnaligned(fromByteOffset: offset, as: Int16.self).littleEndian)) > 180 {
                        return true
                    }
                    offset += 2
                }
                return false
            }
            if audible { lastVoice = ProcessInfo.processInfo.systemUptime }
            guard lastVoice != nil else { return }
            guard output.count + data.count <= 2_000_000 else {
                finish(nil)
                return
            }
            output.append(data)
        case .text(let part):
            guard text.utf8.count + part.utf8.count <= 12_000 else {
                finish(nil)
                return
            }
            text += part
            if !part.isEmpty, lastVoice != nil { lastVoice = ProcessInfo.processInfo.systemUptime }
        case .closed:
            if closingForDelivery { deliver() } else { finish(nil) }
        case .audioDone:
            if bulletin != nil && profile.provider == .doubao && sealed { deliver() }
        case .done:
            providerDone = true
            if sealed { deliver() }
        case .ignore: break
        }
    }

    private func checkEndpoint() {
        let now = ProcessInfo.processInfo.systemUptime
        if sealed && now - created > 12 && lastVoice == nil {
            finish(nil)
            return
        }
        guard profile.provider == .openAI, sealed, input.isEmpty, let lastVoice, now - lastVoice > 1.1,
            (bulletin != nil || text.trimmingCharacters(in:.whitespacesAndNewlines).last.map { ".!?。！？…".contains($0) } == true), let ws = socket, !closingForDelivery
        else { return }
        // Live has no turn-end event. Ask it to finalize before releasing any
        // buffered answer, so a delegation still in flight can veto playback.
        closingForDelivery = true
        Task { @MainActor [weak self] in
            do { try await Self.send(["type": "session.close"], to: ws) } catch { self?.finish(nil) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in self?.finish(nil) }
    }

    private func deliver() {
        let spoken = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let bulletin, !LiveVoiceWire.matchesBulletin(spoken, bulletin:bulletin, provider:profile.provider) {
            // Providers can paraphrase temperatures or conditions. Discard their audio
            // and speak the verified text locally after the provider finalized this turn.
            finish(LiveVoiceAnswer(text:bulletin,wav:nil))
            return
        }
        let words = bulletin ?? spoken
        guard !words.isEmpty, !output.isEmpty else {
            finish(nil)
            return
        }
        guard LiveVoiceRoute.permitsSpokenAnswer(words) else {
            delegated = true
            finish(nil)
            return
        }
        finish(
            LiveVoiceAnswer(
                text: words, wav: LiveVoiceWire.wav(output, sampleRate: profile.provider == .openAI ? 16000 : 24000)))
    }

    private func finish(_ answer: LiveVoiceAnswer?) {
        guard !finished else { return }
        finished = true
        resolvedAnswer = answer
        deadline?.cancel()
        deadline = nil
        reader?.cancel()
        writer?.cancel()
        reader = nil
        writer = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        connection.invalidateAndCancel()
        input = Data()
        output = Data()
        let done = callback
        callback = nil
        done?(answer)
    }

    func cancel() {
        callback = nil
        resolvedAnswer = nil
        finish(nil)
    }
}

// All methods run on the main queue. Audio tap delivery crosses to that queue
// only after copying the converted samples. Audio is never written to disk.
final class LiveVoiceHost {
    private let profile: LiveVoiceProfile?
    private var recent = Data()
    private var session: LiveVoiceSession?
    private(set) var serviceUnavailable = false
    private var hearing = false
    private var acceptsAudio = false
    private let fetchWeather: ((LiveVoiceWeatherQuery) async throws -> String)?
    var canReadWeather: () -> Bool = { false }
    private var lookup: Task<Void,Never>?
    private var originalWeatherTurn: LiveVoiceSession?
    private var generation = 0
    private var pendingCity: (query:LiveVoiceWeatherQuery, expires:TimeInterval)?
    var enabled: Bool { profile != nil }
    init(profile: LiveVoiceProfile?, fetchWeather: ((LiveVoiceWeatherQuery) async throws -> String)? = nil) {
        self.profile = profile
        self.fetchWeather = fetchWeather
    }

    static func configured() throws -> LiveVoiceHost {
        let selected = LiveVoiceProfiles.selected
        guard selected != .system else { return LiveVoiceHost(profile: nil) }
        guard let p = try LiveVoiceProfiles.load(selected) else { throw LiveVoiceError("找不到已选的实时语音连接。") }
        return LiveVoiceHost(profile: try p.validated())
    }

    func feed(_ bytes: Data) {
        guard enabled, acceptsAudio else { return }
        recent.append(bytes)
        let limit = 16_000 * 2 * 2
        if recent.count > limit { recent.removeFirst(recent.count - limit) }
        session?.append(bytes)
    }

    func observe(_ state: VoiceCallSnapshot) {
        if state.muted || !state.active {
            reset()
            return
        }
        acceptsAudio = true
        let nowHearing = state.phase == "hearing"
        if nowHearing && !hearing, let profile {
            cancelTurn()
            let next = LiveVoiceSession(profile: profile, preRoll: recent)
            session = next
            next.start()
        }
        hearing = nowHearing
    }

    func resolve(_ text: String, requiresAgent: Bool, completion: @escaping (LiveVoiceAnswer?) -> Void) {
        serviceUnavailable = false
        guard enabled else {
            completion(nil)
            return
        }
        let waiting = pendingCity
        pendingCity = nil
        if !requiresAgent, canReadWeather(), !LiveVoiceRoute.requiresAgent(text) {
            let question = LiveVoiceWeatherQuery.parse(text) ?? waiting.flatMap {
                $0.expires > ProcessInfo.processInfo.systemUptime && !LiveVoiceRoute.permitsDirect(text) ? $0.query.followingCity(text) : nil
            }
            if let question, let profile {
                resolveWeather(question, profile:profile, completion:completion)
                return
            }
        }
        let allowsSpeech = !requiresAgent && LiveVoiceRoute.permitsDirect(text)
        if allowsSpeech, session == nil, let profile, !recent.isEmpty {
            let next = LiveVoiceSession(profile: profile, preRoll: recent)
            session = next
            next.start()
        }
        recent = Data()
        guard allowsSpeech, let current = session else {
            serviceUnavailable = allowsSpeech && session == nil
            reset()
            completion(nil)
            return
        }
        current.resolve { [weak self, weak current] answer in
            guard let self, let current, current === self.session else { return }
            self.session = nil
            self.recent = Data()
            self.serviceUnavailable = answer == nil && !current.delegated
            completion(answer)
        }
    }

    private func resolveWeather(_ query: LiveVoiceWeatherQuery, profile: LiveVoiceProfile, completion: @escaping (LiveVoiceAnswer?) -> Void) {
        // The speculative voice conversation might already contain a guess.
        // A fresh playback session receives only the report verified for this turn.
        let original = session
        session = nil
        cancelTurn()
        originalWeatherTurn = original
        recent = Data()
        let token = generation
        func finishWeather(_ answer: LiveVoiceAnswer?) {
            guard generation == token else { return }
            cancelTurn()
            if answer != nil, query.city == nil {
                pendingCity = (query,ProcessInfo.processInfo.systemUptime + 45)
            }
            completion(answer)
        }
        // Keep the original utterance eligible to veto while the public lookup runs.
        // Its speculative audio is never played to the user.
        original?.resolve { [weak self, weak original] _ in
            guard self?.generation == token, original?.delegated == true else { return }
            finishWeather(nil)
        }
        guard generation == token else { return }
        lookup = Task { @MainActor [weak self] in
            guard let self, !Task.isCancelled, self.generation == token else { return }
            guard self.canReadWeather() else { finishWeather(nil); return }
            do {
                let report: String
                if query.city == nil {
                    report = query.chinese ? "你想查哪个城市的天气？" : "Which city would you like the weather for?"
                } else if let fetch = self.fetchWeather {
                    report = try await fetch(query)
                } else {
                    report = try await LiveVoiceWeather.report(query,allowed:{
                        self.generation == token && self.canReadWeather()
                    })
                }
                guard !Task.isCancelled, self.generation == token else { return }
                guard self.canReadWeather() else { finishWeather(nil); return }
                let playback = LiveVoiceSession(profile:profile,preRoll:Data(),bulletin:report)
                self.session = playback
                playback.start()
                playback.resolve { [weak self] answer in
                    guard let self, self.generation == token else { return }
                    guard let answer else { finishWeather(nil); return }
                    if let original = self.originalWeatherTurn {
                        original.resolve { [weak self, weak original] _ in
                            guard let self, self.generation == token else { return }
                            finishWeather(original?.delegated == false && self.canReadWeather() ? answer : nil)
                        }
                    } else {
                        finishWeather(self.canReadWeather() ? answer : nil)
                    }
                }
            } catch {
                guard !Task.isCancelled, self.generation == token else { return }
                finishWeather(nil)
            }
        }
    }

    private func cancelTurn() {
        generation += 1
        originalWeatherTurn?.cancel()
        originalWeatherTurn = nil
        lookup?.cancel()
        lookup = nil
        session?.cancel()
        session = nil
    }

    func reset(preserveCityQuestion: Bool = false) {
        cancelTurn()
        if !preserveCityQuestion { pendingCity = nil }
        recent = Data()
        hearing = false
        acceptsAudio = false
    }
}
