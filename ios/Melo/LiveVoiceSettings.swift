import SwiftUI
import UniformTypeIdentifiers

struct LiveVoiceSettings: View {
    var onSave: () -> Void = {}
    @Environment(\.locale) private var locale
    @State private var selectedID = LiveVoiceProfiles.selectedID
    @State private var connections = [LiveVoiceProfile]()
    @State private var draft = LiveVoiceProfile(.system)
    @State private var preset = "GPT-Live compatible"
    @State private var importing = false
    @State private var stored = false
    @State private var message = ""
    @State private var readable = true
    @State private var probe: Task<Void, Never>?
    @State private var probeID = UUID()
    private var enabled: Bool { draft.provider != .system }
    private var choices: [LiveVoiceProfile] {
        var values = [LiveVoiceProfile(.openAI), LiveVoiceProfile(.doubao)]
        for profile in connections {
            if let index = values.firstIndex(where: { $0.storageID == profile.storageID }) { values[index] = profile }
            else { values.append(profile) }
        }
        if enabled && !values.contains(where: { $0.storageID == draft.storageID }) { values.append(draft) }
        return values
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Picker("实时语音连接", selection: Binding(get: { selectedID }, set: { load($0) })) {
                    Text("暂未启用").tag(LiveVoiceProvider.system.rawValue)
                    ForEach(choices, id: \.storageID) { profile in
                        Text(verbatim: profile.name?.isEmpty == false ? profile.name! : translated(profile.provider.title)).tag(profile.storageID)
                    }
                }.accessibilityIdentifier("liveVoice.provider")
                Button("新增连接") {
                    cancelProbe(); message = ""; stored = false; readable = true
                    draft = LiveVoiceProfile(.custom); draft.name = translated("自定义连接")
                    selectedID = draft.storageID; applyTemplate("GPT-Live compatible")
                }.accessibilityIdentifier("liveVoice.add")
            }
            if enabled {
                TextField("连接名称", text: Binding(get: { draft.name ?? "" }, set: { draft.name = $0 })).accessibilityIdentifier("liveVoice.name")
                Picker("协议模板", selection: Binding(get: { preset }, set: { applyTemplate($0) })) {
                    ForEach(RealtimeVoiceProtocol.presets, id: \.self) { Text(verbatim: translated($0)).tag($0) }
                }.accessibilityIdentifier("liveVoice.protocol")
                Text("模板只负责填入协议，可修改或导入其他服务的配置；模型 ID 不限名单。").font(.caption).foregroundStyle(.secondary)
                TextField("WebSocket URL", text: $draft.endpoint).accessibilityIdentifier("liveVoice.endpoint")
                TextField("语音模型 ID", text: $draft.model).accessibilityIdentifier("liveVoice.model")
                TextField("音色 ID", text: $draft.voice).accessibilityIdentifier("liveVoice.voice")
                SecureField(LocalizedStringKey(stored ? "API Key（留空保留）" : "API Key"), text: $draft.key).accessibilityIdentifier("liveVoice.key")
                UsageBudgetEditor(json: Binding(get: { draft.usageBudgetJSON ?? "{}" }, set: { draft.usageBudgetJSON = $0 }), model:draft.model, connectionID:draft.storageID)
                DisclosureGroup("协议配置（高级）") {
                    Button("导入协议 JSON") { importing = true }.accessibilityIdentifier("liveVoice.import")
                    TextEditor(text: Binding(get: { draft.protocolJSON ?? defaultProtocol }, set: { draft.protocolJSON = $0; preset = "Custom WebSocket JSON" }))
                        .font(.system(.caption, design: .monospaced)).frame(height: 180).accessibilityIdentifier("liveVoice.protocolJSON")
                    Text("支持 WebSocket JSON 和 Base64 PCM16 单声道。配置包含鉴权、采样率、发送模板及返回事件映射；其他传输或编码需要对应适配。").font(.caption).foregroundStyle(.secondary)
                }
                Text("麦克风音频直接发送到所选语音服务，使用该服务的 API 额度。配置仅保存在这台设备上。").font(.caption).foregroundStyle(.secondary)
                Button("测试语音连接") { testConnection() }.disabled(!readable || probe != nil)
            }
            Button("保存语音连接") {
                do {
                    cancelProbe()
                    try LiveVoiceProfiles.save(draft)
                    stored = enabled; draft.key = ""
                    connections = try LiveVoiceProfiles.connections()
                    message = translated("已保存，下次通话生效。")
                    onSave()
                } catch { message = describe(error) }
            }.disabled(!readable).accessibilityIdentifier("liveVoice.save")
            if !message.isEmpty { Text(verbatim: message).font(.caption).textSelection(.enabled) }
        }
        #if os(iOS)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
        #endif
        .onAppear {
            do { connections = try LiveVoiceProfiles.connections(); load(selectedID) }
            catch { readable = false; message = describe(error) }
        }.onDisappear { cancelProbe() }
        .onChange(of: draft) { _ in if probe != nil { cancelProbe(); message = "" } }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.json]) { result in
            do {
                let url = try result.get()
                let access = url.startAccessingSecurityScopedResource()
                defer { if access { url.stopAccessingSecurityScopedResource() } }
                guard (try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) <= 65_536 else { throw LiveVoiceError(RealtimeVoiceProtocol.invalid) }
                let json = try String(contentsOf: url, encoding: .utf8)
                _ = try RealtimeVoiceProtocol(json: json)
                draft.protocolJSON = json; preset = "Custom WebSocket JSON"; message = ""
            } catch { message = describe(error) }
        }
    }

    private var defaultProtocol: String { RealtimeVoiceProtocol.template(draft.provider == .doubao ? "Seeduplex compatible" : "GPT-Live compatible") }
    private func translated(_ key: String) -> String { InterfaceCopy.localized(key, language: locale.identifier) }
    private func describe(_ error: Error) -> String {
        if let voice = error as? LiveVoiceError { return translated(voice.message) }
        // File/probe errors may contain request URLs. Never echo credentials.
        return translated("语音连接操作失败，请检查配置后重试。")
    }
    private func cancelProbe() { probe?.cancel(); probe = nil; probeID = UUID() }
    private func applyTemplate(_ next: String) {
        let endpoints = ["GPT-Live compatible": LiveVoiceProvider.openAI.endpoint,
                         "Seeduplex compatible": LiveVoiceProvider.doubao.endpoint,
                         "Gemini Live": "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"]
        let oldEndpoint = draft.endpoint
        if oldEndpoint.isEmpty || endpoints[preset] == oldEndpoint {
            draft.endpoint = endpoints[next] ?? ""
            if draft.endpoint != oldEndpoint { draft.key = "" }
        }
        cancelProbe(); preset = next; draft.protocolJSON = RealtimeVoiceProtocol.template(next)
        // Model and saved credentials are user data; template changes preserve them.
    }
    private func testConnection() {
        cancelProbe(); let id = probeID
        do {
            let profile = try draft.retainingKey(from: LiveVoiceProfiles.load(id: draft.storageID))
            message = translated("正在检查语音连接…")
            probe = Task { @MainActor in
                do { try await DirectVoiceSession.probe(profile); if id == probeID { message = translated("语音会话握手成功。") } }
                catch { if id == probeID { message = describe(error) } }
                if id == probeID { probe = nil }
            }
        } catch { message = describe(error) }
    }
    private func load(_ id: String) {
        cancelProbe(); selectedID = id; message = ""; stored = false; readable = true
        draft = LiveVoiceProfile(LiveVoiceProvider(rawValue: id) ?? .custom)
        do {
            if var saved = try LiveVoiceProfiles.load(id: id) {
                stored = !saved.key.isEmpty; saved.key = ""; draft = saved
            } else if LiveVoiceProvider(rawValue: id) == nil {
                throw LiveVoiceError("找不到已选的实时语音连接。")
            }
            let json = draft.protocolJSON ?? defaultProtocol
            preset = RealtimeVoiceProtocol.presets.first(where: { RealtimeVoiceProtocol.template($0) == json }) ?? "Custom WebSocket JSON"
        } catch { readable = false; message = describe(error) }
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
            guard let profile = try LiveVoiceProfiles.loadSelected() else {
                throw LiveVoiceError("请先配置实时语音 API。")
            }
            let selected = try profile.validated()
            let protocolSpec = try selected.wireProtocol()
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
                    if !self.outputSuppressed { audio.playDirectPCM(bytes, sampleRate: Double(protocolSpec.outputRate)) }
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
                case .usage: break
                case .budgetStopped(let message): self.fail(message)
                case .failed: self.fail("实时语音连接中断，请检查 API 配置和网络后重新连接。")
                case .closed: self.end()
                default: break
                }
            }
            audio.startDirect(sampleRate: Double(protocolSpec.inputRate), feed: { [weak connection] bytes in connection?.append(bytes) }) { [weak self, weak connection] event in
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
