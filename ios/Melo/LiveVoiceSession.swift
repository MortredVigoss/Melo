import Foundation

struct LiveVoiceAnswer {
    let id = UUID().uuidString
    let text: String
    let wav: Data?
    var weather = false

    var source: VoiceCallClip.Source {
        if let wav { return .audio(wav,mimeType:"audio/wav") }
        return .speech(voice:nil,language:text.range(of:#"\p{Han}"#,options:.regularExpression) == nil ? "en" : "zh-CN")
    }
}

extension VoiceCall {
    func playDirect(_ answer: LiveVoiceAnswer, utterance: Int, turn: String? = nil) {
        let id = turn ?? answer.id
        mark("voiceTurn", turn:id, utterance:utterance)
        mark("firstText", turn:id)
        mark("finalAnswer", turn:id)
        speak(VoiceCallClip(id:answer.id,text:answer.text,source:answer.source,answerTurn:id))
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
    private var bulletin: String?
    private var readingWeather = false
    private var bulletinSent = false
    private var userFrameSent = false
    private let scheduler: VoiceCallScheduling
    private let captureLimit: TimeInterval
    private let connection: URLSession
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var writer: Task<Void, Never>?
    private var deadline: VoiceCallCancellable?
    private var handshake: VoiceCallCancellable?
    private var sealedAt: TimeInterval?
    private var lastVoice: TimeInterval?
    private var input = Data()
    private var output = Data()
    private var text = ""
    private var ready = false
    private var closingForDelivery = false
    private var providerDone = false
    enum Failure { case unavailable, timeout, delegated }
    private(set) var failure: Failure?
    var delegated: Bool { failure == .delegated }
    private(set) var sealed = false
    private var finished = false
    private var callback: ((LiveVoiceAnswer?) -> Void)?
    private var resolvedAnswer: LiveVoiceAnswer?
    private let silence = Data(repeating: 0, count: 640)

    init(profile: LiveVoiceProfile, preRoll: Data, captureLimit: TimeInterval = VoiceCallTiming().utteranceLimit,
         scheduler: VoiceCallScheduling = MainQueueVoiceCallScheduling()) {
        self.captureLimit = captureLimit
        self.scheduler = scheduler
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
        handshake = scheduler.schedule(after: 8) { [weak self] in self?.fail(.timeout) }
        // The recognizer owns the utterance endpoint. Allow a small scheduling
        // margin for its commit before expiring an abandoned capture.
        armDeadline(after: captureLimit + 2)
        reader = Task { @MainActor [weak self, weak ws] in
            guard let self, let ws else { return }
            do {
                try await Self.send(LiveVoiceWire.start(self.profile), to: ws)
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

    func resolve(weather: Bool = false, _ callback: @escaping (LiveVoiceAnswer?) -> Void) {
        if finished { callback(resolvedAnswer); return }
        sealed = true
        readingWeather = weather
        sealedAt = scheduler.now
        self.callback = callback
        armDeadline(after: 30)
        if providerDone && !weather { deliver() }
    }

    func revokeWeather() {
        if readingWeather { fail(.delegated) }
    }

    func supplyWeather(_ text: String) {
        guard readingWeather, !finished, bulletin == nil else { return }
        bulletin = text
        armDeadline(after: 8)
    }

    private func armDeadline(after seconds: TimeInterval) {
        deadline?.cancel()
        deadline = scheduler.schedule(after: seconds) { [weak self] in self?.fail(.timeout) }
    }

    private func fail(_ reason: Failure) {
        guard !finished else { return }
        failure = reason
        finish(nil)
    }

    static func request(_ profile: LiveVoiceProfile) -> URLRequest? {
        guard [.openAI, .doubao].contains(profile.provider), let url = URL(string: profile.endpoint) else { return nil }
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
            handshake?.cancel()
            writer = Task { @MainActor [weak self] in
                do {
                    while !Task.isCancelled, let self, !self.finished, !self.closingForDelivery {
                        // Send the caller's audio before the evidence. Doubao's text
                        // synthesis is separate from its decision on the original input.
                        if let bulletin = self.bulletin, !self.bulletinSent, self.input.isEmpty,
                           self.userFrameSent, self.profile.provider == .openAI || self.providerDone {
                            self.bulletinSent = true
                            if !LiveVoiceRoute.permitsSpokenAnswer(self.text) { self.fail(.delegated); return }
                            self.output.removeAll()
                            self.text = ""
                            self.lastVoice = nil
                            try await Self.send(LiveVoiceWire.readAloud(bulletin, provider:self.profile.provider), to:ws)
                        }
                        let frameStart = DispatchTime.now().uptimeNanoseconds
                        var frame = self.silence
                        let count = min(frame.count, self.input.count)
                        if count > 0 {
                            frame.replaceSubrange(0..<count, with: self.input.prefix(count))
                            self.input.removeFirst(count)
                            self.userFrameSent = true
                        }
                        try await Self.send(LiveVoiceWire.append(frame, provider: self.profile.provider), to: ws)
                        self.checkEndpoint()
                        let elapsed = DispatchTime.now().uptimeNanoseconds - frameStart
                        if elapsed < 20_000_000 { try await Task.sleep(nanoseconds: 20_000_000 - elapsed) }
                    }
                } catch { self?.finish(nil) }
            }
        case .delegate:
            fail(.delegated)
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
            if audible { lastVoice = scheduler.now }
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
            if !part.isEmpty, lastVoice != nil { lastVoice = scheduler.now }
        case .closed:
            if closingForDelivery { deliver() } else { finish(nil) }
        case .audioDone:
            if bulletinSent && providerDone && profile.provider == .doubao { deliver() }
        case .done:
            providerDone = true
            if sealed && !readingWeather { deliver() }
        case .ignore: break
        }
    }

    private func checkEndpoint() {
        let now = scheduler.now
        if !readingWeather, let sealedAt, now - sealedAt > 12 && lastVoice == nil {
            fail(.timeout)
            return
        }
        guard profile.provider == .openAI, sealed, !readingWeather || bulletinSent, input.isEmpty, let lastVoice, now - lastVoice > 1.1,
            (!text.isEmpty && bulletinSent || text.trimmingCharacters(in:.whitespacesAndNewlines).last.map { ".!?。！？…".contains($0) } == true), let ws = socket, !closingForDelivery
        else { return }
        // Live has no turn-end event. Ask it to finalize before releasing any
        // buffered answer, so a delegation still in flight can veto playback.
        closingForDelivery = true
        Task { @MainActor [weak self] in
            do { try await Self.send(["type": "session.close"], to: ws) } catch { self?.finish(nil) }
        }
        armDeadline(after: 4)
    }

    private func deliver() {
        let spoken = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard LiveVoiceRoute.permitsSpokenAnswer(spoken) else { fail(.delegated); return }
        if let bulletin, !LiveVoiceWire.matchesBulletin(spoken, bulletin:bulletin, provider:profile.provider) {
            // Providers can paraphrase temperatures or conditions. Discard their audio
            // and speak the verified text locally after the provider finalized this turn.
            finish(LiveVoiceAnswer(text:bulletin,wav:nil,weather:true))
            return
        }
        let words = bulletin ?? spoken
        guard !words.isEmpty, !output.isEmpty else {
            finish(nil)
            return
        }
        finish(
            LiveVoiceAnswer(
                text: words, wav: LiveVoiceWire.wav(output, sampleRate: profile.provider == .openAI ? 16000 : 24000), weather:bulletin != nil))
    }

    private func finish(_ answer: LiveVoiceAnswer?) {
        guard !finished else { return }
        finished = true
        resolvedAnswer = answer
        if answer == nil && failure == nil { failure = .unavailable }
        handshake?.cancel()
        handshake = nil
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
    var captureLimit = VoiceCallTiming().utteranceLimit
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
            let next = LiveVoiceSession(profile: profile, preRoll: recent, captureLimit: captureLimit)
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
        let pending = waiting.flatMap { $0.expires > ProcessInfo.processInfo.systemUptime ? $0.query : nil }
        let decision: LiveVoiceRoute.Decision = requiresAgent ? .agent :
            LiveVoiceRoute.decide(text, weatherAllowed:canReadWeather(), waitingForCity:pending)
        if case .weather(let question) = decision, let profile {
            resolveWeather(question, profile:profile, completion:completion)
            return
        }
        let allowsSpeech = decision == .conversation
        if allowsSpeech, session == nil, let profile, !recent.isEmpty {
            let next = LiveVoiceSession(profile: profile, preRoll: recent, captureLimit: captureLimit)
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
        if session == nil, !recent.isEmpty {
            session = LiveVoiceSession(profile:profile, preRoll:recent, captureLimit:captureLimit)
            session?.start()
        }
        recent.removeAll()
        guard let current = session else { serviceUnavailable = true; completion(nil); return }
        let token = generation
        current.resolve(weather:true) { [weak self, weak current] value in
            guard let self, let current, self.generation == token else { return }
            let answer = self.canReadWeather() ? value : nil
            self.serviceUnavailable = current.failure == .unavailable || current.failure == .timeout
            self.cancelTurn()
            if answer != nil, query.city == nil {
                self.pendingCity = (query,ProcessInfo.processInfo.systemUptime + 45)
            }
            completion(answer)
        }
        guard generation == token else { return }
        lookup = Task { @MainActor [weak self, weak current] in
            guard let self, let current, self.generation == token, !Task.isCancelled else { return }
            do {
                guard self.canReadWeather() else { throw LiveVoiceWeather.Failure.noForecast }
                let report: String
                if query.city == nil {
                    report = query.chinese ? "你想查哪个城市的天气？可以在城市名前加上“城市是”。" :
                        "Which city would you like the forecast for? You can say “the city is” followed by its name."
                } else if let fetch = self.fetchWeather {
                    report = try await fetch(query)
                } else {
                    report = try await LiveVoiceWeather.report(query,allowed:{
                        self.generation == token && self.canReadWeather()
                    })
                }
                guard !Task.isCancelled, self.generation == token else { return }
                guard self.canReadWeather() else { throw LiveVoiceWeather.Failure.noForecast }
                current.supplyWeather(report)
            } catch {
                guard !Task.isCancelled, self.generation == token else { return }
                self.cancelTurn()
                completion(nil)
            }
        }
    }

    private func cancelTurn() {
        generation += 1
        lookup?.cancel()
        lookup = nil
        session?.cancel()
        session = nil
    }

    func accessChanged() {
        if !canReadWeather() {
            pendingCity = nil
            session?.revokeWeather()
        }
    }

    func reset(preserveCityQuestion: Bool = false) {
        cancelTurn()
        if !preserveCityQuestion { pendingCity = nil }
        recent = Data()
        hearing = false
        acceptsAudio = false
    }
}

// Main-queue confined, one transport per call. Audio is delivered as each frame
// arrives, independently of transcript punctuation or response completion.
@MainActor final class DirectVoiceSession {
    let profile: LiveVoiceProfile
    private var usage: UsageReservation?
    private var usageTimer: VoiceCallCancellable?
    private var quantities=[String:Double]()
    private var usageIDs=Set<String>()
    private var usageStart: TimeInterval?
    private var wire: RealtimeVoiceProtocol?
    var onEvent: ((DirectVoiceEvent) -> Void)?
    private let connection: URLSession
    private var socket: URLSessionWebSocketTask?
    private var reader: Task<Void, Never>?
    private var writer: Task<Void, Never>?
    private var handshake: VoiceCallCancellable?
    private let scheduler: VoiceCallScheduling
    private var audio = Data()
    private var controls = [[String: Any]]()
    private(set) var ready = false
    private(set) var muted = false
    private var finished = false
    private var lastPing: TimeInterval = 0
    private var pingPending: TimeInterval?

    init(profile: LiveVoiceProfile, scheduler: VoiceCallScheduling = MainQueueVoiceCallScheduling()) {
        self.profile = profile
        self.scheduler = scheduler
        connection = URLSession(configuration: .ephemeral, delegate: LiveVoiceNoRedirect(), delegateQueue: nil)
    }

    static func probe(_ profile: LiveVoiceProfile) async throws {
        let session = DirectVoiceSession(profile: profile)
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                guard !Task.isCancelled else { continuation.resume(throwing: CancellationError()); return }
                var settled = false
                session.onEvent = { event in
                    guard !settled else { return }
                    switch event {
                    case .ready: settled = true; session.stop(); session.onEvent = nil; continuation.resume()
                    case .budgetStopped(let message): settled=true;session.stop();session.onEvent=nil;continuation.resume(throwing:UsageBudgetFailure(message:message))
                    case .failed, .closed: settled = true; session.stop(); session.onEvent = nil; continuation.resume(throwing: LiveVoiceError("实时语音连接中断，请检查 API 配置和网络后重新连接。"))
                    default: break
                    }
                }
                session.start()
            }
        } onCancel: {
            Task { @MainActor in session.stop(); session.onEvent?(.failed) }
        }
    }

    func start() {
        guard socket == nil, !finished else { return }
        let request: URLRequest
        do {
            let wire = try profile.wireProtocol()
            request = try wire.request(profile)
            let policy=try NativeUsageBudget.policy(profile.usageBudgetJSON)
            let reserve=policy["reserve"] as? [String:Double] ?? [:]
            if !(policy["limits"] as? [[String:Any]] ?? []).isEmpty && (reserve["seconds"] ?? 0)<=0 { throw UsageBudgetFailure(message:"Set a per-call duration reservation before enabling voice limits.") }
            usage=try NativeUsageBudget.begin(endpoint:profile.endpoint,key:profile.key,model:profile.model,connectionID:profile.storageID,json:profile.usageBudgetJSON)
            usageStart=scheduler.now
            if let seconds=reserve["seconds"], seconds>0 { usageTimer=scheduler.schedule(after:seconds) { [weak self] in self?.budgetStop("语音已到本次预留上限，请调整额度后重新通话。") } }
            self.wire = wire
        } catch { budgetStop(error.localizedDescription); return }
        let ws = connection.webSocketTask(with: request)
        ws.maximumMessageSize = 2 * 1024 * 1024
        socket = ws
        ws.resume()
        handshake = scheduler.schedule(after: 8) { [weak self] in self?.fail() }
        reader = Task { [weak self] in
            guard let self else { return }
            do {
                guard let start = try wire?.message("start", profile: profile) else { fail(); return }
                try await send(start, to: ws)
                while !Task.isCancelled, !finished {
                    let message = try await ws.receive()
                    guard !finished else { return }
                    let bytes: Data
                    switch message {
                    case .data(let data): bytes = data
                    case .string(let text): bytes = Data(text.utf8)
                    @unknown default: fail(); return
                    }
                    guard let item = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else { fail(); return }
                    for event in wire?.events(item) ?? [] { receive(event) }
                }
            } catch { if !finished { fail() } }
        }
    }

    func append(_ bytes: Data) {
        guard ready, !finished, !muted else { return }
        // A slow transport must fail visibly instead of replaying old speech later.
        guard bytes.count % 2 == 0, audio.count + bytes.count <= (wire?.inputRate ?? 16_000) * 2 else { fail(); return }
        audio.append(bytes)
    }

    func setMuted(_ value: Bool) {
        guard !finished, value != muted else { return }
        muted = value
        audio.removeAll(keepingCapacity: true)
        if ready { control(value ? "mute" : "unmute") }
    }

    private func control(_ name: String, delegationID: String = "") {
        do {
            if let event = try wire?.message(name, profile: profile, delegationID: delegationID) { enqueue(event) }
        } catch { fail() }
    }

    private func enqueue(_ event: [String: Any]) {
        guard controls.count < 32 else { fail(); return }
        controls.append(event)
    }

    private func receive(_ event: DirectVoiceEvent) {
        guard !finished else { return }
        switch event {
        case .ready:
            guard !ready, let ws = socket else { return }
            ready = true
            handshake?.cancel(); handshake = nil
            lastPing = scheduler.now
            if muted { control("mute") }
            writer = Task { [weak self] in
                guard let self else { return }
                do {
                    while !Task.isCancelled, !finished {
                        if !controls.isEmpty { try await send(controls.removeFirst(), to: ws) }
                        else if let wire, audio.count >= wire.inputRate / 50 * 2 {
                            let frameBytes = wire.inputRate / 50 * 2
                            let packet = Data(audio.prefix(frameBytes))
                            audio.removeFirst(frameBytes)
                            guard let message = try wire.message("append", profile: profile, audio: packet) else { fail(); return }
                            try await send(message, to: ws)
                        } else { try await Task.sleep(nanoseconds: 10_000_000) }
                        if let pending = pingPending, scheduler.now - pending > 8 { fail(); return }
                        if scheduler.now - lastPing > 15, pingPending == nil {
                            lastPing = scheduler.now; pingPending = lastPing
                            ws.sendPing { [weak self] error in
                                Task { @MainActor in
                                    guard let self, !self.finished else { return }
                                    if error != nil { self.fail() } else { self.pingPending = nil }
                                }
                            }
                        }
                    }
                } catch { if !finished { fail() } }
            }
        case .usage(let meters, let cumulative, let id):
            if !cumulative { guard !id.isEmpty, usageIDs.insert(id).inserted else { return } }
            for (key,value) in meters { quantities[key]=cumulative ? max(quantities[key] ?? 0,value) : (quantities[key] ?? 0)+value }
            let reserved=usage?.policy["reserve"] as? [String:Double] ?? [:]
            if NativeUsageBudget.reachedVoiceReservation(quantities,reserved:reserved) { budgetStop("语音已到本次预留上限，请调整额度后重新通话。");return }
            return
        case .budgetStopped(let message): budgetStop(message);return
        case .delegation(let id):
            control("delegationReply", delegationID: id)
        case .failed: fail(); return
        case .closed: stop(); onEvent?(.closed); return
        default:
            guard ready else { fail(); return }
        }
        onEvent?(event)
    }

    private func send(_ event: [String: Any], to socket: URLSessionWebSocketTask) async throws {
        let data = try JSONSerialization.data(withJSONObject: event)
        try await socket.send(.string(String(decoding: data, as: UTF8.self)))
    }

    private func budgetStop(_ message: String) { stop();onEvent?(.budgetStopped(message)) }

    private func fail() {
        guard !finished else { return }
        stop()
        onEvent?(.failed)
    }

    func stop() {
        guard !finished else { return }
        finished = true; ready = false
        usageTimer?.cancel(); usageTimer=nil
        if let usageStart { quantities["seconds"]=max(0,scheduler.now-usageStart) }
        if let usage { do { try usage.settle(quantities:quantities) } catch { onEvent?(.budgetStopped(error.localizedDescription)) } }
        usage=nil
        handshake?.cancel(); handshake = nil
        reader?.cancel(); writer?.cancel(); reader = nil; writer = nil
        socket?.cancel(with: .normalClosure, reason: nil); socket = nil
        connection.invalidateAndCancel()
        audio.removeAll(); controls.removeAll()
    }
}
