import SwiftUI
import AuthenticationServices
import CryptoKit

struct LLMConnection: Codable, Identifiable, Equatable {
    var id: String
    var name: String
    var baseURL: String
    var model = ""
    var key = ""
    var apiProtocol = "chat-completions"
    var probe: ConnectionProbe?
    var models: [String]?
    var contextWindows: [String: Int]?
    var modelCapabilities: [String: [String: Bool]]?
    var modelMetadata: [String: [String: Bool]]?
    var modelReasoningDefaults: [String: String]?
    func capabilities(for model: String) -> [String: Bool] { (modelMetadata?[model] ?? [:]).merging(modelCapabilities?[model] ?? [:]) { _, explicit in explicit } }
    var usageBudgetJSON: String?
    var providerID: String?
    var platform: String { providerID ?? id }
    static func newProfile(_ preset: Self, alongside profiles: [Self]) -> Self {
        var value = preset
        value.id = "key-" + UUID().uuidString.lowercased()
        value.providerID = preset.id
        let names = Set(profiles.map(\.name))
        var number = 1
        while names.contains(value.name) { number += 1; value.name = preset.name + " " + String(number) }
        return value
    }
    static let presets: [LLMConnection] = [
        .init(id: "openai", name: "OpenAI API", baseURL: "https://api.openai.com/v1"),
        .init(id: "deepseek", name: "DeepSeek", baseURL: "https://api.deepseek.com"),
        .init(id: "doubao", name: "豆包 · 火山方舟", baseURL: "https://ark.cn-beijing.volces.com/api/v3"),
        .init(id: "gemini", name: "Google Gemini", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai"),
        .init(id: "anthropic", name: "Anthropic Claude", baseURL: "https://api.anthropic.com/v1", apiProtocol: "anthropic"),
        .init(id: "kimi", name: "Kimi · Moonshot", baseURL: "https://api.moonshot.cn/v1"),
        .init(id: "qwen", name: "通义千问 · 百炼", baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1"),
        .init(id: "openrouter", name: "OpenRouter", baseURL: "https://openrouter.ai/api/v1"),
        .init(id: "custom", name: "自定义兼容服务", baseURL: "")
    ]
    func endpoint() throws -> String {
        let url = try Network.endpoint(baseURL)
        guard url.query == nil else { throw MeloError.message("服务地址不能包含查询参数。") }
        var base = url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        for suffix in ["/chat/completions", "/messages"] where base.hasSuffix(suffix) { base = String(base.dropLast(suffix.count)) }
        return base + (apiProtocol == "anthropic" ? "/messages" : "/chat/completions")
    }
    static func saved() throws -> [LLMConnection] {
        let raw = try Secrets.readChecked("llmConnections")
        if !raw.isEmpty { return try JSONDecoder().decode([Self].self, from: Data(raw.utf8)) }
        let defaults = UserDefaults.standard
        guard let endpoint = defaults.string(forKey:"modelEndpoint"), !endpoint.isEmpty else { return [] }
        return [.init(id:"existing",name:"原有 API 连接",baseURL:endpoint,model:defaults.string(forKey:"modelName") ?? "",
                      key:try Secrets.readChecked("modelKey"),apiProtocol:defaults.string(forKey:"modelProtocol") ?? "chat-completions")]
    }
    static func resolve(_ selection: ConversationModel, in connections: [LLMConnection]) -> LLMConnection? {
        guard let baseURL = selection.baseURL, !baseURL.isEmpty else { return connections.first { $0.id == selection.connectionID } }
        let matches = connections.filter { WorkspaceProjection.base($0.baseURL) == WorkspaceProjection.base(baseURL) && $0.apiProtocol == (selection.apiProtocol ?? "chat-completions") }
        let id = selection.connectionID == "unconnected-sync" ? selection.syncConnectionID : selection.connectionID
        if let exact = matches.first(where: { $0.id == id }) { return exact }
        guard let remoteID = selection.syncConnectionID, !remoteID.hasPrefix("key-"), matches.count == 1 else { return nil }
        return matches[0]
    }
    func save(activate: Bool = false) throws {
        let endpoint = try endpoint()
        _ = try NativeUsageBudget.policy(usageBudgetJSON)
        var profiles = try Self.saved()
        profiles.removeAll { $0.id == id }; profiles.append(self)
        if activate {
            guard !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !key.isEmpty else { throw MeloError.message("请填写模型 ID 和密钥，或完成登录。") }
        }
        try Secrets.write(String(decoding: JSONEncoder().encode(profiles), as: UTF8.self), key: "llmConnections")
        let defaults = UserDefaults.standard
        if activate || (defaults.string(forKey: "modelAuthMode") == "api" && defaults.string(forKey: "activeLLMConnection") == id) {
            try Secrets.write(key, key: "modelKey")
            defaults.set(endpoint, forKey: "modelEndpoint"); defaults.set(model, forKey: "modelName"); defaults.set(apiProtocol, forKey: "modelProtocol")
            defaults.set(contextWindows?[model], forKey: "modelContextWindow"); defaults.set(id, forKey: "activeLLMConnection"); defaults.set("api", forKey: "modelAuthMode")
        } else if defaults.string(forKey: "modelAuthMode") == "api", defaults.string(forKey: "activeLLMConnection") == nil, profiles.contains(where: { $0.id == "existing" }) {
            defaults.set("existing", forKey: "activeLLMConnection")
        }
        NotificationCenter.default.post(name: Notification.Name("MeloConnectionsChanged"), object: nil)
    }
}

private struct ConnectionEditCheckpoint: Codable, Equatable {
    var draft: LLMConnection
    var original: LLMConnection
    var storedOriginal: LLMConnection?
    var key: String
    var clearKey: Bool
    var editing: Bool
}

/// UIKit exposes the selected segment fill while retaining native focus, VoiceOver and switching.
private struct ConnectionMethodPicker: UIViewRepresentable {
    @Binding var selection: String
    @Environment(\.isEnabled) private var enabled
    @Environment(\.locale) private var locale

    func makeUIView(context: Context) -> UISegmentedControl {
        let control = UISegmentedControl(items: ["", ""])
        control.accessibilityIdentifier = "connection.method"
        control.addTarget(context.coordinator, action: #selector(Coordinator.choose(_:)), for: .valueChanged)
        return control
    }

    func updateUIView(_ control: UISegmentedControl, context: Context) {
        context.coordinator.selection = $selection
        for (index, title) in ["ChatGPT 账号登录", "API Key"].enumerated() {
            control.setTitle(InterfaceCopy.localized(title, language: locale.identifier), forSegmentAt: index)
        }
        control.accessibilityLabel = InterfaceCopy.localized("连接方式", language: locale.identifier)
        control.isEnabled = enabled
        control.selectedSegmentIndex = selection == "chatgpt" ? 0 : 1
        control.backgroundColor = UIColor(MeloTheme.readingPanel)
        control.selectedSegmentTintColor = UIColor(MeloTheme.readingGold.opacity(0.18))
        let preferred = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: control.traitCollection)
        control.setTitleTextAttributes([.foregroundColor: UIColor(MeloTheme.muted), .font: preferred], for: .normal)
        control.setTitleTextAttributes([.foregroundColor: UIColor(MeloTheme.readingGold), .font: preferred], for: .selected)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UISegmentedControl, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? uiView.intrinsicContentSize.width,
               height: max(44, uiView.intrinsicContentSize.height))
    }

    func makeCoordinator() -> Coordinator { Coordinator($selection) }
    class Coordinator: NSObject {
        var selection: Binding<String>
        init(_ selection: Binding<String>) { self.selection = selection }
        @objc func choose(_ control: UISegmentedControl) {
            selection.wrappedValue = control.selectedSegmentIndex == 0 ? "chatgpt" : "api"
        }
    }
}

struct LLMConnectionsView: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @EnvironmentObject var account: ChatGPTAccount
    @AppStorage("modelAuthMode") private var authMode = "chatgpt"
    @AppStorage("activeLLMConnection") private var activeID = ""
    @AppStorage("lastSavedLLMConnection") private var lastSavedID = ""
    @StateObject private var oauth = OpenRouterLogin()
    @State private var connectionMethod = "chatgpt"
    @State private var selected = "openai"
    @State private var draft = LLMConnection.presets[0]
    @State private var profiles: [LLMConnection] = []
    @State private var key = ""
    @State private var clearKey = false
    @State private var models: [String] = []
    @State private var status = ""
    @State private var busy = false
    @State private var editing = false
    @State private var saved = false
    @State private var saveError: String?
    @State private var original = LLMConnection.presets[0]
    @State private var storedOriginal: LLMConnection?
    @State private var draftError: String?
    @State private var confirmDiscard = false
    private var checkpoint: ConnectionEditCheckpoint { .init(draft: draft, original: original, storedOriginal: storedOriginal, key: key, clearKey: clearKey, editing: editing) }
    private var dirty: Bool { draft != original || !key.isEmpty || clearKey }
    private var currentProbe: ConnectionProbe? { (try? prepared())?.probe }
    private var adding: Bool { editing && storedOriginal == nil && draft.id.hasPrefix("key-") }
    private var options: [LLMConnection] { (adding ? [draft] : []) + profiles + LLMConnection.presets.filter { p in !profiles.contains { $0.id == p.id } } }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("连接模型服务").font(.headline)
            Group {
                if typeSize.isAccessibilitySize {
                    Picker("连接方式", selection: $connectionMethod) {
                        Text("ChatGPT 账号登录").tag("chatgpt")
                        Text("API Key").tag("api")
                    }.pickerStyle(.menu).accessibilityIdentifier("connection.method")
                } else {
                    ConnectionMethodPicker(selection: $connectionMethod)
                }
            }.disabled(editing)
            if connectionMethod == "chatgpt" {
                CodexLoginCard()
                if account.signedIn { ModelSettingsSection() }
                if authMode != "chatgpt" {
                    Button("设为默认连接") { authMode = "chatgpt"; status = "已设为默认连接。" }
                        .buttonStyle(.borderedProminent).disabled(!account.signedIn)
                } else { Label("当前默认连接", systemImage: "checkmark.circle").font(.caption).foregroundStyle(meloGold) }
            } else {
                apiEditor
            }
        }.disabled(busy || oauth.busy)
        .overlay(alignment: .bottom) { if oauth.busy { Button("取消登录") { oauth.cancel() }.buttonStyle(.borderedProminent) } }
        .onAppear { restoreDraft() }
        .onChange(of: checkpoint) { _, _ in preserveDraft() }
        .onDisappear { preserveDraft(); oauth.cancel() }
        .confirmationDialog("放弃未保存的连接修改？", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { discardEdit() }
            Button("继续编辑", role: .cancel) {}
        }
        .onChange(of: oauth.message) { _, message in if !message.isEmpty { status = message } }
    }
    private var apiEditor: some View {
        VStack(alignment: .leading, spacing: 14) {
            Menu {
                ForEach(LLMConnection.presets) { preset in Button(preset.name) { add(preset) } }
            } label: { Label("添加 API Key 连接", systemImage: "plus") }.buttonStyle(.borderedProminent).tint(meloGold).foregroundStyle(.black).disabled(editing)
            Text(adding ? "模型平台" : "选择连接").font(.caption).foregroundStyle(.secondary)
            if adding {
                Picker("模型平台", selection: Binding(get: { draft.platform }, set: { id in
                    if let preset = LLMConnection.presets.first(where: { $0.id == id }) { add(preset) }
                })) { ForEach(LLMConnection.presets) { Text($0.name).tag($0.id) } }.disabled(dirty)
            } else {
                Picker("选择连接", selection: $selected) { ForEach(options) { Text($0.name).tag($0.id) } }
                    .disabled(editing).onChange(of: selected) { _, id in
                        if id != draft.id {
                            if let preset = LLMConnection.presets.first(where: { $0.id == id }), !profiles.contains(where: { $0.id == id }) { add(preset) }
                            else { select(id) }
                        }
                    }
            }
            HStack {
                EditStatus(editing: editing, dirty: dirty, saving: busy, saved: saved, error: saveError)
                Spacer()
                if editing {
                    Button("取消") { if dirty { confirmDiscard = true } else { discardEdit() } }
                    Button("保存连接") { runSave() }.accessibilityIdentifier("connection.save").buttonStyle(.borderedProminent).tint(dirty ? meloGold : .gray).foregroundStyle(.black).disabled(!dirty)
                } else { Button("编辑连接") { editing = true; saved = false; saveError = nil }.accessibilityIdentifier("connection.edit") }
            }
            if let draftError { Text(draftError).font(.caption).foregroundStyle(.red) }
            if !editing, let connection = storedOriginal {
                LabeledContent("模型 ID", value: connection.model)
                if !connection.key.isEmpty {
                    Label("API Key 已保存", systemImage: "checkmark.circle.fill").font(.subheadline).foregroundStyle(meloGold)
                }
                DisclosureGroup("服务地址") { Text(connection.baseURL).font(.callout).textSelection(.enabled) }
            } else {
            Group {
            Text("连接名称").font(.caption).foregroundStyle(.secondary)
            TextField("连接名称", text: $draft.name).meloInput()
            if storedOriginal?.key.isEmpty == false {
                Label("API Key 已保存", systemImage: "checkmark.circle.fill").font(.subheadline).foregroundStyle(meloGold)
                if draft.model.isEmpty { Text("选择或填写模型后即可使用这条连接。").font(.caption).foregroundStyle(.secondary) }
            }
            if editing || storedOriginal?.key.isEmpty != false {
                Text("API Key").font(.caption).foregroundStyle(.secondary)
                SecureField(storedOriginal?.key.isEmpty == false ? "已保存密钥；留空保留" : "API Key", text: $key).meloInput()
                    .accessibilityIdentifier("connection.apiKey")
            }
            Text("服务地址").font(.caption).foregroundStyle(.secondary)
            TextField("服务 Base URL（HTTPS）", text: Binding(get: { draft.baseURL }, set: { draft.baseURL = $0; draft.modelCapabilities = nil; draft.modelMetadata = nil; draft.modelReasoningDefaults = nil })).keyboardType(.URL).meloInput()
            if draft.platform == "custom" { Picker("接口格式", selection: Binding(get: { draft.apiProtocol }, set: { draft.apiProtocol = $0; draft.modelCapabilities = nil; draft.modelMetadata = nil; draft.modelReasoningDefaults = nil })) { Text("Chat Completions").tag("chat-completions"); Text("Anthropic Messages").tag("anthropic") } }
            Text("模型 ID").font(.caption).foregroundStyle(.secondary)
            TextField(draft.platform == "doubao" ? "模型 ID 或 ep-… 接入点" : "模型 ID", text: $draft.model).meloInput()
            if !models.isEmpty { Picker("从列表选择", selection: $draft.model) { Text("选择或手填").tag(draft.model); ForEach(models.filter { $0 != draft.model }, id: \.self) { Text($0).tag($0) } } }
            DisclosureGroup("模型能力（高级）") {
            ForEach(["vision", "reasoning", "imageGen"], id: \.self) { capability in
                Picker(["vision":"图片输入", "reasoning":"推理参数", "imageGen":"图片输出"][capability]!, selection: Binding(get: { (draft.modelCapabilities?[draft.model]?[capability]).map { $0 ? "true" : "false" } ?? "" }, set: { value in
                    var declarations = draft.modelCapabilities ?? [:], entry = declarations[draft.model] ?? [:]
                    entry[capability] = value.isEmpty ? nil : value == "true"
                    declarations[draft.model] = entry; draft.modelCapabilities = declarations
                })) { Text("自动（目录或实测）").tag(""); Text("支持").tag("true"); Text("不支持").tag("false") }
            }
            }
            if editing && profiles.first(where: { $0.id == selected })?.key.isEmpty == false { Toggle("清除此连接的已保存密钥", isOn: $clearKey).font(.caption) }
            }.disabled(!editing)
            }
            HStack(spacing: 16) {
                Button { runSave(activate: true) } label: { Text(authMode == "api" && activeID == selected ? "当前默认连接" : "设为默认连接").touchTarget(alignment: .leading) }.disabled(editing || profiles.first { $0.id == selected } == nil)
                Button { Task { await test() } } label: { Text("测试已保存连接").touchTarget(alignment: .leading) }.disabled(editing || profiles.first { $0.id == selected } == nil)
            }.font(.subheadline)
            if editing { Button { Task { await loadModels() } } label: { Text("读取模型列表").touchTarget(alignment: .leading) }.font(.subheadline) }
            UsageBudgetEditor(json: Binding(get: { draft.usageBudgetJSON ?? "{}" }, set: { draft.usageBudgetJSON = $0 }), model:draft.model, connectionID:draft.id, editing:editing)
            if draft.platform == "openrouter" {
                Button("登录 OpenRouter") { Task {
                    do {
                        let connection = try prepared()
                        guard connection.baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == "https://openrouter.ai/api/v1" else { throw MeloError.message("OAuth 需要使用 OpenRouter 官方地址。") }
                        await oauth.start { grantedKey in guard editing else { return }; key = grantedKey; status = "授权已完成，点击保存后才更新连接。" }
                    } catch { status = error.localizedDescription }
                } }
                .disabled(!editing)
                Text("使用 OpenRouter 账号额度，不继承其他平台订阅额度。").font(.caption).foregroundStyle(.secondary)
            }
            Text(status).font(.caption).foregroundStyle(.secondary)
            if let probe = currentProbe {
                VStack(alignment: .leading, spacing: 6) {
                    Label("实际请求已通过", systemImage: "checkmark.circle").foregroundStyle(meloGold)
                    Text("请求模型：\(probe.requestedModel)")
                    Text("返回模型：\(probe.returnedModel ?? CapabilityCopy.localized("服务未提供"))")
                    Text("\(probe.elapsedMS) ms · \(probe.response)").lineLimit(3)
                    Text(probe.testedAt).foregroundStyle(MeloTheme.soft)
                }.font(.caption).frame(maxWidth: .infinity, alignment: .leading).padding(12).background(MeloTheme.inset, in: RoundedRectangle(cornerRadius: MeloTheme.controlRadius))
            } else { Text("当前配置尚未通过实际请求测试").font(.caption).foregroundStyle(MeloTheme.soft) }
            Text("连接测试会发送一次简短请求。模型只提供回答，Melo 保留自己的Agent、记忆与执行逻辑。API 模式暂未接入手机搜索工具。").font(.caption).foregroundStyle(.secondary)
        }
    }
    private func add(_ preset: LLMConnection) {
        connectionMethod = "api"
        draft = LLMConnection.newProfile(preset, alongside: profiles)
        original = draft; storedOriginal = nil; selected = draft.id; editing = true
        key = ""; clearKey = false; models = []; status = ""; saveError = nil; saved = false
    }
    private func discardEdit() { select(adding ? (profiles.first { $0.id == activeID }?.id ?? "openai") : selected) }
    private func select(_ id: String) { editing = false; selected = id; draft = options.first { $0.id == id } ?? LLMConnection.presets[0]; original = draft; storedOriginal = profiles.first { $0.id == id }; saved = false; saveError = nil; key = ""; clearKey = false; models = draft.models ?? []; status = "" }
    private func restoreDraft() {
        do {
            profiles = try LLMConnection.saved()
            if let value = try EditDraftStorage.shared.restore(ConnectionEditCheckpoint.self, key: "modelConnection", secure: true), value.editing {
                connectionMethod = "api"
                draft = value.draft; original = value.original; storedOriginal = value.storedOriginal
                selected = draft.id; key = value.key; clearKey = value.clearKey; editing = true; models = draft.models ?? []
                status = "已恢复未保存的连接草稿，保存前不会影响当前模型。"
            } else {
                let lastSaved = profiles.first { $0.id == lastSavedID }
                select(lastSaved?.id ?? profiles.first { $0.id == activeID }?.id ?? "openai")
                connectionMethod = lastSaved != nil ? "api" : authMode
            }
        } catch { draftError = "无法恢复连接草稿，已保存连接未改变。" }
    }
    private func preserveDraft() {
        do {
            if editing && dirty { try EditDraftStorage.shared.save(checkpoint, key: "modelConnection", secure: true) }
            else { try EditDraftStorage.shared.remove(key: "modelConnection", secure: true) }
            draftError = nil
        } catch { draftError = "连接草稿暂时只保留在本次运行中，请勿退出；密钥未写入普通文件。" }
    }
    private func prepared() throws -> LLMConnection {
        var value = draft
        value.name = value.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.name.isEmpty, value.name.utf16.count <= 100 else { throw MeloError.message("连接名称需为 1–100 个字符。") }
        let previous = profiles.first { $0.id == selected }
        if let previous, !previous.key.isEmpty, previous.baseURL != draft.baseURL, key.isEmpty, !clearKey { throw MeloError.message("服务地址改变后，请重新填写密钥或先清除旧密钥。") }
        if let previous, previous.baseURL != value.baseURL || previous.apiProtocol != value.apiProtocol { value.modelMetadata = nil }
        value.key = clearKey ? "" : key.isEmpty ? previous?.key ?? "" : key
        let endpoint = try value.endpoint()
        if value.probe?.matches(endpoint: endpoint, model: value.model, apiProtocol: value.apiProtocol, key: value.key) != true { value.probe = nil }
        return value
    }
    private func runSave(activate: Bool = false) {
        do {
            guard activate ? !editing : editing && dirty else { return }
            let stored = try LLMConnection.saved().first { $0.id == selected }
            guard stored == storedOriginal else { throw MeloError.message("连接已在其他地方更新，草稿已保留，请取消并重新编辑。") }
            let value = try prepared(); try value.save(activate: activate)
            profiles = try LLMConnection.saved(); draft = value; original = value; storedOriginal = value; key = ""; clearKey = false; editing = false; saved = true; saveError = nil
            lastSavedID = value.id
            status = activate ? "已设为当前模型。" : "连接已保存；设为当前后才会切换。"
        } catch { saveError = error.localizedDescription }
    }
    private func test() async {
        busy = true; defer { busy = false }
        do {
            guard !editing, var value = profiles.first(where: { $0.id == selected }) else { return }
            let tested = value
            let start = Date(); status = "正在发送真实模型请求…"
            var reported = ""
            let reply = try await Network.reply(messages: [.init(role: "user", content: "2 + 2 = ? Reply only with the number.")], endpoint: value.endpoint(), model: value.model, token: value.key, apiProtocol: value.apiProtocol, onObservation: { reported = $0.returnedModel ?? reported })
            value.probe = ConnectionProbe(signature: ConnectionProbe.signature(endpoint: try value.endpoint(), model: value.model, apiProtocol: value.apiProtocol, key: value.key), requestedModel: value.model, returnedModel: reported.isEmpty ? nil : reported, response: String(reply.text.prefix(100)), elapsedMS: Int(Date().timeIntervalSince(start) * 1000), testedAt: timestamp())
            guard try LLMConnection.saved().first(where: { $0.id == selected }) == tested else { throw MeloError.message("测试期间连接已变化，未覆盖新配置。") }
            try value.save(); profiles = try LLMConnection.saved(); draft = value; original = value; storedOriginal = value; key = ""; clearKey = false
            status = "测试与连接已保存；设为当前后才会切换。"
        } catch { status = error.localizedDescription }
    }
    private func loadModels() async {
        busy = true; defer { busy = false }
        do {
            let value = try prepared(), endpoint = try value.endpoint()
            let suffix = value.apiProtocol == "anthropic" ? "/messages" : "/chat/completions"
            var request = URLRequest(url: URL(string: String(endpoint.dropLast(suffix.count)) + "/models")!); request.timeoutInterval = 20
            if value.apiProtocol == "anthropic" { request.setValue(value.key, forHTTPHeaderField: "x-api-key"); request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version") }
            else { request.setValue("Bearer \(value.key)", forHTTPHeaderField: "Authorization") }
            let (data, response) = try await Network.session.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200, let json = try JSONSerialization.jsonObject(with: data) as? [String: Any], let rows = json["data"] as? [[String: Any]] else { throw MeloError.message("服务不提供模型列表或凭证不可用；可以手填模型 ID 并测试。") }
            models = rows.compactMap { $0["id"] as? String }
            draft.models = models
            var metadata: [String: [String: Bool]] = [:]
            for row in rows { if let id = row["id"] as? String, let values = SharedLoopPolicy.value("modelCapabilities", ["action":"metadata", "row":row]) as? [String: Any] { metadata[id] = values.reduce(into: [:]) { if let flag = $1.value as? Bool { $0[$1.key] = flag } } } }
            draft.modelReasoningDefaults = rows.reduce(into: [:]) { defaults, row in
                guard let id = row["id"] as? String else { return }
                let capabilities = row["capabilities"] as? [String: Any]
                let value = row["default_reasoning_level"] ?? row["default_reasoning_effort"] ?? capabilities?["defaultReasoningEffort"]
                if let tier = ReasoningAppearance.level(value) { defaults[id] = tier.rawValue }
            }
            draft.modelMetadata = metadata
            var windows = draft.contextWindows ?? [:]
            for row in rows {
                guard let id = row["id"] as? String, let n = (row["context_window"] ?? row["context_length"]) as? NSNumber,
                      n.doubleValue.isFinite, n.doubleValue >= 4096 else { continue }
                windows[id] = PhoneReadHistory.boundedInteger(n.doubleValue, minimum: 4096, maximum: 400000)
            }
            draft.contextWindows = windows
            status = "读取到 \(models.count) 个模型；保存后可在对话中选择。列表不代表已验证调用权限。"
        } catch { status = error.localizedDescription }
    }
}

@MainActor final class OpenRouterLogin: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    @Published var busy = false
    @Published var message = ""
    private var listener: OAuthLoopback?
    private var browser: ASWebAuthenticationSession?
    private var window: UIWindow?
    private var attempt: UUID?
    private var timeout: Task<Void, Never>?
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window! }
    func cancel() { attempt = nil; timeout?.cancel(); timeout = nil; listener?.stop(); listener = nil; browser?.cancel(); browser = nil; busy = false }
    func start(save: @escaping (String) throws -> Void) async {
        guard !busy else { return }
        window = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }
        guard window != nil else { message = "请回到 Melo 页面再登录。"; return }
        busy = true; message = "等待 OpenRouter 授权"; let id = UUID(); attempt = id
        do {
            let state = try ChatGPTProtocol.random(), verifier = try ChatGPTProtocol.random()
            let callback = OAuthLoopback(); listener = callback
            var redirect: URL?
            let url = try await callback.start { [weak self] url in
                guard let self, let redirect, self.attempt == id else { return }
                self.listener?.stop(); self.listener = nil
                // Consume browser callback once; retain the attempt until the exchange is saved.
                Task { await self.complete(url, redirect: redirect, state: state, verifier: verifier, id: id, save: save) }
            }
            redirect = url
            var auth = URLComponents(string: "https://openrouter.ai/auth")!
            auth.queryItems = ["callback_url": url.absoluteString, "state": state, "key_label": "Melo", "code_challenge_method": "S256", "code_challenge": ChatGPTProtocol.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))].map { URLQueryItem(name: $0.key, value: $0.value) }
            let session = ASWebAuthenticationSession(url: auth.url!, callbackURLScheme: nil) { [weak self] _, error in Task { @MainActor in if let self, self.attempt == id, self.listener != nil, error != nil { self.cancel(); self.message = "授权已取消" } } }
            browser = session; session.presentationContextProvider = self
            guard session.start() else { throw MeloError.message("无法打开登录窗口。") }
            timeout = Task { [weak self] in do { try await Task.sleep(for: .seconds(300)) } catch { return }; guard let self, self.attempt == id else { return }; self.cancel(); self.message = "授权已过期，请重试。" }
        } catch { cancel(); message = error.localizedDescription }
    }
    private func complete(_ url: URL, redirect: URL, state: String, verifier: String, id: UUID, save: (String) throws -> Void) async {
        browser?.cancel(); browser = nil
        defer { if attempt == id { cancel() } }
        do {
            guard url.scheme == redirect.scheme, url.host == redirect.host, url.port == redirect.port, url.path == redirect.path,
                  let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
                  items.filter({ $0.name == "state" }).count == 1, items.first(where: { $0.name == "state" })?.value == state,
                  items.filter({ $0.name == "code" }).count == 1, let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty,
                  !items.contains(where: { $0.name == "error" }) else { throw MeloError.message("授权校验失败或已取消，请重试。") }
            message = "正在保存授权"
            var request = URLRequest(url: URL(string: "https://openrouter.ai/api/v1/auth/keys")!); request.httpMethod = "POST"; request.timeoutInterval = 20
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: ["code": code, "code_verifier": verifier, "code_challenge_method": "S256"])
            let (data, response) = try await Network.session.data(for: request)
            guard attempt == id else { return }
            guard (response as? HTTPURLResponse)?.statusCode == 200, let json = try JSONSerialization.jsonObject(with: data) as? [String: Any], let key = json["key"] as? String, !key.isEmpty else { throw MeloError.message("授权交换失败，请重新登录。") }
            try save(key); message = "授权成功；请点击保存应用到连接。"
        } catch { if attempt == id { message = error.localizedDescription } }
    }
}
