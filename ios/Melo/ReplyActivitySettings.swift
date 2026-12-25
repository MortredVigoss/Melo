import SwiftUI

/// Whether a reply may go on in a system task after the person leaves Melo. iOS shows such a task in
/// the Dynamic Island or on the lock screen and offers no way to hide it, so off means doing without.
/// Kept on this device.
enum ReplyActivityPreference {
    static let key = "melo.replyActivity"
    static var enabled: Bool { UserDefaults.standard.object(forKey: key) as? Bool ?? true }
}

struct ReplyActivitySettingsValue: Equatable, Codable {
    var enabled = true
    static func read() -> Self { .init(enabled: ReplyActivityPreference.enabled) }
}

struct ReplyActivitySettings: View {
    var body: some View {
        // Earlier versions of iOS have no such task and never show one.
        if #available(iOS 26.0, *) {
            DisclosureGroup {
                EditableSection("切换应用后的回复", read: ReplyActivitySettingsValue.read, commit: { value in
                    UserDefaults.standard.set(value.enabled, forKey: ReplyActivityPreference.key)
                    return value
                }) { value, _ in
                    Toggle("用灵动岛继续回复", isOn: value.enabled)
                    Text("开启时，切走后由系统继续运行，几段回复合用一个灵动岛，大小由 iOS 决定。").font(.caption).foregroundStyle(.secondary)
                    Text("关闭后不再出现灵动岛，但切走后只有约 30 秒后台时间。没写完的回复会暂停，回到 Melo 后自动接着写。").font(.caption).foregroundStyle(.secondary)
                    Text("在灵动岛上停止也只是暂停。要彻底停止，请在对话里点“停止”。").font(.caption).foregroundStyle(.secondary)
                }.padding(.top, 16)
            } label: { Label("后台回复与灵动岛", systemImage: "iphone").font(.headline) }.meloPanel()
        }
    }
}
