import Foundation
import Security

enum LiveVoiceProvider: String, CaseIterable, Identifiable, Codable {
    case system, openAI, doubao, custom
    var id: String { rawValue }
    var title: String {
        switch self {
        case .system: return "Melo"
        case .openAI: return "OpenAI GPT-Live"
        case .doubao: return "豆包 Seeduplex"
        case .custom: return "自定义实时语音"
        }
    }
    var endpoint: String {
        switch self {
        case .system, .custom: return ""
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
    // Optional fields preserve v1 Keychain decoding. Only legacy slot IDs are
    // derived from provider; all newly created connections get their own UUID.
    var connectionID: String?
    var name: String?
    var protocolJSON: String?
    var usageBudgetJSON: String?
    var storageID: String { connectionID ?? provider.rawValue }
    var title: String { name?.isEmpty == false ? name! : provider.title }
    func wireProtocol() throws -> RealtimeVoiceProtocol {
        try RealtimeVoiceProtocol(json: protocolJSON ?? RealtimeVoiceProtocol.template(provider == .openAI ? "GPT-Live compatible" : provider == .doubao ? "Seeduplex compatible" : "Custom WebSocket JSON"))
    }

    init(_ provider: LiveVoiceProvider) {
        self.provider = provider
        endpoint = provider.endpoint
        model = provider == .openAI ? "gpt-live-1.1" : provider == .doubao ? "1.2.6.1" : ""
        voice = ""
        key = ""
        if provider == .custom {
            connectionID = UUID().uuidString
            protocolJSON = RealtimeVoiceProtocol.template("GPT-Live compatible")
        }
    }

    func validated() throws -> Self {
        _ = try NativeUsageBudget.policy(usageBudgetJSON)
        let wire = try wireProtocol()
        let fields = ["model":model, "voice":voice, "apiKey":key]
        guard provider != .system, let url = URLComponents(string: endpoint),
            url.scheme?.lowercased() == "wss", url.host?.isEmpty == false,
            url.user == nil, url.password == nil, url.fragment == nil, url.query == nil,
            wire.requiredFields.allSatisfy({ fields[$0]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false }),
            !key.contains(where: { $0.isNewline }),
            provider != .custom || connectionID.flatMap(UUID.init(uuidString:)) != nil
        else { throw LiveVoiceError("请填写安全 WebSocket 地址，以及协议要求的模型、凭证和音色。") }
        _ = try wire.request(self)
        guard storageID.count <= 80, (name?.count ?? 0) <= 100 else { throw LiveVoiceError(RealtimeVoiceProtocol.invalid) }
        return self
    }

    func retainingKey(from old: Self?) throws -> Self {
        var draft = self
        if draft.key.isEmpty, let old {
            guard draft.storageID == old.storageID,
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
    static var selectedID: String { UserDefaults.standard.string(forKey: selection) ?? LiveVoiceProvider.system.rawValue }
    static var selected: LiveVoiceProvider { LiveVoiceProvider(rawValue: selectedID) ?? .custom }
    static let customSlots = "melo.liveVoice.customSlots.v1"
    static func loadSelected() throws -> LiveVoiceProfile? { try load(id: selectedID) }
    static func connections() throws -> [LiveVoiceProfile] {
        let ids = [LiveVoiceProvider.openAI.rawValue, LiveVoiceProvider.doubao.rawValue] + (UserDefaults.standard.stringArray(forKey: customSlots) ?? [])
        var seen = Set<String>()
        return try ids.filter { seen.insert($0).inserted }.compactMap { try load(id: $0) }
    }
    private static func query(_ id: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "melo") + ".liveVoice.v1",
            kSecAttrAccount as String: id,
        ]
    }
    static func load(_ provider: LiveVoiceProvider) throws -> LiveVoiceProfile? {
        try load(id: provider == .custom ? selectedID : provider.rawValue)
    }
    static func load(id: String) throws -> LiveVoiceProfile? {
        guard id != LiveVoiceProvider.system.rawValue else { return nil }
        var q = query(id)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw LiveVoiceError("无法读取语音连接的钥匙串记录。") }
        let profile = try JSONDecoder().decode(LiveVoiceProfile.self, from: data)
        guard profile.storageID == id else { throw LiveVoiceError("无法读取语音连接的钥匙串记录。") }
        return profile
    }
    static func save(_ draft: LiveVoiceProfile) throws {
        if draft.provider != .system {
            let profile = try draft.retainingKey(from: load(id: draft.storageID))
            let q = query(profile.storageID)
            let value = [kSecValueData as String: try JSONEncoder().encode(profile)]
            var status = SecItemUpdate(q as CFDictionary, value as CFDictionary)
            if status == errSecItemNotFound {
                var attributes = q.merging(value) { _, new in new }
                attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
                status = SecItemAdd(attributes as CFDictionary, nil)
            }
            guard status == errSecSuccess else { throw LiveVoiceError("语音连接保存失败，请检查钥匙串。") }
        }
        if draft.provider == .custom {
            var ids = UserDefaults.standard.stringArray(forKey: customSlots) ?? []
            if !ids.contains(draft.storageID) { ids.append(draft.storageID); UserDefaults.standard.set(ids, forKey: customSlots) }
        }
        UserDefaults.standard.set(draft.storageID, forKey: selection)
    }
}
