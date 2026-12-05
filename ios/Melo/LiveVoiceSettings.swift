import SwiftUI

struct LiveVoiceSettings: View {
    var onSave: () -> Void = {}
    @Environment(\.locale) private var locale
    @State private var provider = LiveVoiceProfiles.selected
    @State private var draft = LiveVoiceProfile(.system)
    @State private var stored = false
    @State private var message = ""
    @State private var readable = true
    @State private var probe: Task<Void, Never>?
    @State private var probeID = UUID()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Picker(
                "实时语音连接",
                selection: Binding(
                    get: { provider },
                    set: { next in
                        provider = next
                        load(next)
                    })
            ) {
                ForEach(LiveVoiceProvider.allCases) { provider in Text(LocalizedStringKey(provider == .system ? "暂未启用" : provider.title)).tag(provider) }
            }
            .accessibilityIdentifier("liveVoice.provider")
            if provider != .system {
                TextField("WebSocket URL", text: $draft.endpoint).accessibilityIdentifier("liveVoice.endpoint")
                TextField("语音模型 ID", text: $draft.model).accessibilityIdentifier("liveVoice.model")
                TextField("音色 ID", text: $draft.voice)
                SecureField(LocalizedStringKey(stored ? "API Key（留空保留）" : "API Key"), text: $draft.key)
                    .accessibilityIdentifier("liveVoice.key")
                Text("麦克风音频直接发送到所选语音服务，使用该服务的 API 额度。配置仅保存在这台设备上。").font(.caption).foregroundStyle(.secondary)
            }
            if provider != .system {
                Button("测试语音连接") { testConnection() }.disabled(!readable || probe != nil)
            }
            Button("保存语音连接") {
                do {
                    cancelProbe()
                    try LiveVoiceProfiles.save(draft)
                    stored = provider != .system
                    draft.key = ""
                    message = translated("已保存，下次通话生效。")
                    onSave()
                } catch { message = describe(error) }
            }.disabled(!readable).accessibilityIdentifier("liveVoice.save")
            if !message.isEmpty { Text(verbatim: message).font(.caption) }
        }
        #if os(iOS)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
        #endif
        .onAppear { load(provider) }.onDisappear { cancelProbe() }
        .onChange(of: draft) { _ in
            if probe != nil {
                cancelProbe()
                message = ""
            }
        }
    }

    private func translated(_ key: String) -> String { InterfaceCopy.localized(key, language: locale.identifier) }
    private func describe(_ error: Error) -> String {
        if let voice = error as? LiveVoiceError { return translated(voice.message) }
        return error.localizedDescription
    }

    private func cancelProbe() {
        probe?.cancel()
        probe = nil
        probeID = UUID()
    }

    private func testConnection() {
        cancelProbe()
        let id = probeID
        do {
            let profile = try draft.retainingKey(from: LiveVoiceProfiles.load(provider))
            message = translated("正在检查语音连接…")
            probe = Task { @MainActor in
                do {
                    try await LiveVoiceSession.probe(profile)
                    if id == probeID { message = translated("语音会话握手成功。") }
                } catch { if id == probeID { message = describe(error) } }
                if id == probeID { probe = nil }
            }
        } catch { message = describe(error) }
    }

    private func load(_ next: LiveVoiceProvider) {
        cancelProbe()
        message = ""
        stored = false
        readable = true
        draft = LiveVoiceProfile(next)
        do {
            if var saved = try LiveVoiceProfiles.load(next) {
                stored = !saved.key.isEmpty
                saved.key = ""
                draft = saved
            }
        } catch {
            readable = false
            message = describe(error)
        }
    }
}

@MainActor final class DirectVoiceController: ObservableObject {
    struct Line: Identifiable {
        let id = UUID()
        let user: Bool
        var text: String
    }
    @Published private(set) var phase = "idle"
    @Published private(set) var muted = false
    @Published private(set) var error = ""
    @Published private(set) var echoCancellation = true
    @Published private(set) var lines = [Line]()
    private var session: DirectVoiceSession?
    private var audio: SystemVoiceCallAudio?
    private var generation = UUID()
    private var userLine: UUID?
    private var speaking = false
    private var outputSuppressed = false
    var active: Bool { session != nil }
    var onChange: (() -> Void)?

    func start() {
        end(notify: false)
        defer { onChange?() }
        outputSuppressed = false
        error = ""; lines = []; userLine = nil; muted = false
        do {
            guard let profile = try LiveVoiceProfiles.load(LiveVoiceProfiles.selected) else {
                throw LiveVoiceError("请先配置实时语音 API。")
            }
            let selected = try profile.validated()
            let token = UUID(); generation = token
            let audio = SystemVoiceCallAudio()
            let connection = DirectVoiceSession(profile: selected)
            self.audio = audio; session = connection; phase = "starting"
            #if os(iOS)
            LocalDeviceServices.shared.stopSpeech()
            LocalDeviceServices.shared.callActive = true
            #endif
            audio.onDirectPlayback = { [weak self] playing in
                guard let self, self.generation == token, self.speaking != playing else { return }
                defer { self.onChange?() }
                self.speaking = playing
                if self.phase != "hearing", connection.ready { self.phase = playing ? "speaking" : "listening" }
            }
            connection.onEvent = { [weak self] event in
                guard let self, self.generation == token else { return }
                // PCM packets do not change the UI. Playback transitions below
                // publish once; captions publish only when provider text arrives.
                if case .audio(let bytes) = event {
                    if !self.outputSuppressed { audio.playDirectPCM(bytes, sampleRate: selected.provider == .openAI ? 16_000 : 24_000) }
                    return
                }
                defer { self.onChange?() }
                switch event {
                case .ready: self.phase = "listening"
                case .transcript(let user, let text, let final): self.append(user: user, text: text, final: final)
                case .inputStarted:
                    self.userLine = nil
                    self.outputSuppressed = false
                    audio.stopPlayback()
                case .interrupted: audio.stopPlayback()
                case .failed: self.fail("实时语音连接中断，请检查 API 配置和网络后重新连接。")
                case .closed: self.end()
                default: break
                }
            }
            audio.startDirect(feed: { [weak connection] bytes in connection?.append(bytes) }) { [weak self, weak connection] event in
                guard let self, let connection, self.generation == token else { return }
                defer { self.onChange?() }
                switch event {
                case .ready(let echo, _): self.echoCancellation = echo; connection.start()
                case .voiceActivity(let heard):
                    guard connection.ready, !self.muted else { return }
                    if heard {
                        self.outputSuppressed = false
                        if self.echoCancellation { audio.stopPlayback() }
                    }
                    self.phase = heard ? "hearing" : self.speaking ? "speaking" : "listening"
                case .failure(let message, _): self.fail(message)
                default: break
                }
            }
        } catch {
            self.error = (error as? LiveVoiceError)?.message ?? error.localizedDescription
            phase = "failed"
        }
    }

    private func append(user: Bool, text: String, final: Bool) {
        guard !text.isEmpty else { return }
        if user, final, let id = userLine, let index = lines.firstIndex(where: { $0.id == id }) {
            lines[index].text = String(text.prefix(4000)); userLine = nil
        } else if lines.last?.user == user, !final, let index = lines.indices.last {
            lines[index].text = String((lines[index].text + text).suffix(4000))
            if user { userLine = lines[index].id }
        } else {
            let line = Line(user: user, text: String(text.prefix(4000)))
            lines.append(line)
            if user { userLine = final ? nil : line.id }
            if lines.count > 60 { lines.removeFirst(lines.count - 60) }
        }
    }

    func toggleMute() {
        guard active else { return }
        defer { onChange?() }
        muted.toggle()
        audio?.setMuted(muted)
        session?.setMuted(muted)
        if muted { phase = speaking ? "speaking" : "listening" }
    }

    private func fail(_ message: String) {
        end(notify: false); phase = "failed"; error = message
    }

    func interrupt() {
        guard active else { return }
        outputSuppressed = true
        audio?.stopPlayback()
    }

    func end(clearTranscript: Bool = true, notify: Bool = true) {
        defer { if notify { onChange?() } }
        generation = UUID()
        session?.onEvent = nil; session?.stop(); session = nil
        audio?.onDirectPlayback = nil; audio?.stop(); audio = nil
        speaking = false; muted = false
        #if os(iOS)
        LocalDeviceServices.shared.callActive = false
        #endif
        phase = "ended"
        if clearTranscript { lines = []; userLine = nil }
    }
}
