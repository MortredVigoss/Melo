import Foundation
import Security

enum LiveVoiceProvider: String, CaseIterable, Identifiable, Codable {
    case system, openAI, doubao
    var id: String { rawValue }
    var title: String {
        switch self {
        case .system: return "Melo"
        case .openAI: return "OpenAI GPT-Live"
        case .doubao: return "豆包 Seeduplex"
        }
    }
    var endpoint: String {
        switch self {
        case .system: return ""
        case .openAI: return "wss://api.openai.com/v1/live/sessions"
        case .doubao: return "wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue"
        }
    }
}

struct LiveVoiceError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { NSLocalizedString(message, comment: "Live voice connection error") }
}

struct LiveVoiceProfile: Codable, Equatable {
    var provider: LiveVoiceProvider
    var endpoint: String
    var model: String
    var voice: String
    var key: String

    init(_ provider: LiveVoiceProvider) {
        self.provider = provider
        endpoint = provider.endpoint
        model = provider == .openAI ? "gpt-live-1.1" : provider == .doubao ? "1.2.6.1" : ""
        voice = ""
        key = ""
    }

    func validated() throws -> Self {
        guard provider != .system, let url = URLComponents(string: endpoint),
            url.scheme?.lowercased() == "wss", url.host?.isEmpty == false,
            url.user == nil, url.password == nil, url.fragment == nil, url.query == nil,
            [model, key].allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
            !key.contains(where: { $0.isNewline }),
            provider != .doubao || !voice.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            throw LiveVoiceError("请填写安全 WebSocket 地址、语音模型和 API Key。豆包还需要音色 ID。")
        }
        return self
    }

    func retainingKey(from old: Self?) throws -> Self {
        var draft = self
        if draft.key.isEmpty, let old {
            guard draft.provider == old.provider,
                URLComponents(string: old.endpoint)?.host?.lowercased()
                    == URLComponents(string: endpoint)?.host?.lowercased(),
                URLComponents(string: old.endpoint)?.port == URLComponents(string: endpoint)?.port
            else {
                throw LiveVoiceError("连接地址已更换，请为新地址重新输入 API Key。")
            }
            draft.key = old.key
        }
        return try draft.validated()
    }
}

enum LiveVoiceProfiles {
    static let selection = "melo.liveVoice.provider.v1"
    static var selected: LiveVoiceProvider {
        LiveVoiceProvider(rawValue: UserDefaults.standard.string(forKey: selection) ?? "") ?? .system
    }
    private static func query(_ provider: LiveVoiceProvider) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "melo") + ".liveVoice.v1",
            kSecAttrAccount as String: provider.rawValue,
        ]
    }
    static func load(_ provider: LiveVoiceProvider) throws -> LiveVoiceProfile? {
        guard provider != .system else { return nil }
        var q = query(provider)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw LiveVoiceError("无法读取语音连接的钥匙串记录。") }
        return try JSONDecoder().decode(LiveVoiceProfile.self, from: data)
    }
    static func save(_ draft: LiveVoiceProfile) throws {
        if draft.provider != .system {
            let profile = try draft.retainingKey(from: load(draft.provider))
            let q = query(profile.provider)
            let value = [kSecValueData as String: try JSONEncoder().encode(profile)]
            var status = SecItemUpdate(q as CFDictionary, value as CFDictionary)
            if status == errSecItemNotFound {
                var attributes = q.merging(value) { _, new in new }
                attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
                status = SecItemAdd(attributes as CFDictionary, nil)
            }
            guard status == errSecSuccess else { throw LiveVoiceError("语音连接保存失败，请检查钥匙串。") }
        }
        UserDefaults.standard.set(draft.provider.rawValue, forKey: selection)
    }
}
