import SwiftUI

struct LiveVoiceSettings: View {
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
                ForEach(LiveVoiceProvider.allCases) { provider in Text(verbatim: provider.title).tag(provider) }
            }
            .accessibilityIdentifier("liveVoice.provider")
            if provider != .system {
                TextField("WebSocket URL", text: $draft.endpoint).accessibilityIdentifier("liveVoice.endpoint")
                TextField("语音模型 ID", text: $draft.model).accessibilityIdentifier("liveVoice.model")
                TextField("音色 ID", text: $draft.voice)
                SecureField(LocalizedStringKey(stored ? "API Key（留空保留）" : "API Key"), text: $draft.key)
                    .accessibilityIdentifier("liveVoice.key")
                Text("通话音频发给所选语音服务。询问天气时，会用城市名查询 Open-Meteo。需要审批的操作请在屏幕上确认。").font(.caption).foregroundStyle(.secondary)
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
