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
    var active: Bool { session != nil }

    func start() {
        end()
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
            audio.onDirectPlayback = { [weak self] playing in
                guard let self, self.generation == token else { return }
                self.speaking = playing
                if self.phase != "hearing", connection.ready { self.phase = playing ? "speaking" : "listening" }
            }
            connection.onEvent = { [weak self] event in
                guard let self, self.generation == token else { return }
                switch event {
                case .ready: self.phase = "listening"
                case .audio(let bytes): audio.playDirectPCM(bytes, sampleRate: selected.provider == .openAI ? 16_000 : 24_000)
                case .transcript(let user, let text, let final): self.append(user: user, text: text, final: final)
                case .inputStarted:
                    self.userLine = nil
                    audio.stopPlayback()
                case .interrupted: audio.stopPlayback()
                case .failed: self.fail("实时语音连接中断，请检查 API 配置和网络后重新连接。")
                case .closed: self.end()
                default: break
                }
            }
            audio.startDirect(feed: { [weak connection] bytes in connection?.append(bytes) }) { [weak self, weak connection] event in
                guard let self, let connection, self.generation == token else { return }
                switch event {
                case .ready(let echo, _): self.echoCancellation = echo; connection.start()
                case .voiceActivity(let heard):
                    guard connection.ready, !self.muted else { return }
                    if heard && self.echoCancellation { audio.stopPlayback() }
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
        muted.toggle()
        audio?.setMuted(muted)
        session?.setMuted(muted)
        if muted { phase = speaking ? "speaking" : "listening" }
    }

    private func fail(_ message: String) {
        end(); phase = "failed"; error = message
    }

    func end(clearTranscript: Bool = false) {
        generation = UUID()
        session?.onEvent = nil; session?.stop(); session = nil
        audio?.onDirectPlayback = nil; audio?.stop(); audio = nil
        speaking = false; muted = false
        phase = "ended"
        if clearTranscript { lines = []; userLine = nil }
    }
}

struct DirectVoiceView: View {
    @ObservedObject var call: DirectVoiceController
    var onClose: (() -> Void)? = nil
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @State private var showSettings = false
    @State private var configured = false
    @State private var providerName = ""

    private var status: String {
        if !configured { return "请先配置实时语音 API。" }
        if call.muted { return "已静音" }
        switch call.phase {
        case "starting": return "正在连接语音服务…"
        case "hearing": return "在听，请说"
        case "speaking": return "正在说话"
        case "listening": return "可以说话了"
        case "failed": return "连接失败"
        default: return "开始语音通话"
        }
    }

    var body: some View {
        VStack(spacing: 20) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("实时语音").font(.title2.bold())
                    Text(LocalizedStringKey(providerName)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button { call.end(); showSettings = true } label: { Image(systemName: "slider.horizontal.3") }
                    .accessibilityLabel("实时语音 API").accessibilityIdentifier("directVoice.settings")
                Button { call.end(); if let onClose { onClose() } else { dismiss() } } label: { Image(systemName: "xmark") }.accessibilityLabel("关闭语音页面")
            }
            Spacer(minLength: 12)
            Image(systemName: call.muted ? "mic.slash.fill" : "waveform")
                .font(.largeTitle.weight(.light))
                .foregroundStyle(call.active ? Color.accentColor : .secondary)
                .frame(width: 140, height: 140)
                .background(Color.accentColor.opacity(call.active ? 0.14 : 0.05), in: Circle())
            Text(LocalizedStringKey(status)).font(.headline).accessibilityIdentifier("directVoice.status")
            if !call.error.isEmpty { Text(verbatim: InterfaceCopy.localized(call.error, language: locale.identifier)).font(.callout).foregroundStyle(.red).textSelection(.enabled) }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(call.lines) { line in
                            HStack {
                                if line.user { Spacer(minLength: 30) }
                                Text(verbatim: line.text).font(.body).textSelection(.enabled)
                                    .padding(12).background(Color.accentColor.opacity(line.user ? 0.1 : 0.04), in: RoundedRectangle(cornerRadius: 14))
                                if !line.user { Spacer(minLength: 30) }
                            }.id(line.id)
                        }
                    }
                }
                .frame(minHeight: 90, maxHeight: .infinity)
                .onChange(of: call.lines.last?.text) { _ in if let id = call.lines.last?.id { proxy.scrollTo(id, anchor: .bottom) } }
            }
            if !call.echoCancellation && call.active { Text("建议使用耳机，减少扬声器回声。").font(.caption).foregroundStyle(.secondary) }
            HStack(spacing: 20) {
                if call.active {
                    Button(call.muted ? "取消静音" : "静音") { call.toggleMute() }.accessibilityIdentifier("directVoice.mute")
                    Button("挂断", role: .destructive) { call.end() }.accessibilityIdentifier("directVoice.end")
                } else if configured {
                    Button("开始语音通话") { call.start() }.buttonStyle(.borderedProminent).accessibilityIdentifier("directVoice.start")
                } else {
                    Button("配置语音 API") { showSettings = true }.buttonStyle(.borderedProminent).accessibilityIdentifier("directVoice.configure")
                }
            }.controlSize(.large)
            Text("直接连接所选语音模型，支持连续对话。字幕仅保留在本次通话页面。").font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        .padding(24)
        .onAppear { refresh() }
        .onDisappear { call.end(clearTranscript: true) }
        .onChange(of: scenePhase) { phase in if phase == .background { call.end() } }
        .sheet(isPresented: $showSettings, onDismiss: refresh) {
            VStack(alignment: .leading, spacing: 20) {
                HStack {
                    Text("实时语音 API").font(.headline)
                    Spacer()
                    Button("完成") { showSettings = false }.accessibilityIdentifier("directVoice.settingsClose")
                }
                ScrollView { LiveVoiceSettings(onSave: { showSettings = false; refresh() }) }
            }.padding(24).frame(minWidth: 300, minHeight: 360).environment(\.locale, locale)
        }
    }

    private func refresh() {
        let provider = LiveVoiceProfiles.selected
        providerName = provider == .system ? "" : provider.title
        configured = (try? LiveVoiceProfiles.load(provider)?.validated()) != nil
    }
}
