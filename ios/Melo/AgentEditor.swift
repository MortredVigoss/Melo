import SwiftUI

struct AgentEditor: View {
    @EnvironmentObject var store: ChatStore
    @Environment(\.dismiss) private var dismiss
    @State private var session: AgentEditSession
    private let draftKey: String
    @State private var draftError: String?
    @State private var confirmDiscard = false
    @State private var startSource: String?
    @State private var copyPersona = false
    @FocusState private var fieldFocused: Bool

    init(agent: AgentProfile, isNew: Bool = false) {
        draftKey = isNew ? "newRole" : "role-" + agent.id
        do {
            _session = State(initialValue: try EditDraftStorage.shared.restore(AgentEditSession.self, key: draftKey) ?? AgentEditSession(agent: agent, isNew: isNew))
        } catch {
            _session = State(initialValue: AgentEditSession(agent: agent, isNew: isNew))
            _draftError = State(initialValue: "无法恢复上次草稿，已保存Agent未改变。")
        }
    }
    private var current: AgentProfile? { store.preferences.agents.first { $0.id == session.draft.id } }
    private var draft: Binding<AgentProfile> {
        Binding(get: { session.draft }, set: { if session.isEditing { session.draft = $0 } })
    }
    var body: some View {
        MeloSheetStack {
            MeloForm {
                Section {
                    Label(LocalizedStringKey(statusText), systemImage: statusIcon)
                        .font(.subheadline.weight(.medium)).foregroundStyle(statusColor)
                        .accessibilityIdentifier("role.status")
                    if WorkspaceProjection.pending(store.preferences).contains("agent:" + session.draft.id) { Text("此 Agent 的新版人设尚未同步。全文已保留在本机，其他对话继续同步。").font(.caption).foregroundStyle(.orange) }
                    if let error = session.error { Text(error).font(.caption).foregroundStyle(.red) }
                    if session.hasConflict {
                        if let current {
                            Text("未修改的字段跟随最新值；同一字段有冲突时保留你的修改。合并后请检查并保存。").font(.caption).foregroundStyle(.secondary)
                            Button("合并最新内容，保留我的修改") { session.rebase(current: current); _ = preserveDraft() }.accessibilityIdentifier("role.mergeDraft")
                        } else {
                            Button("保留草稿，改为创建新Agent") { session.keepAsNew(); _ = preserveDraft() }
                        }
                    }
                    if let draftError { Text(draftError).font(.caption).foregroundStyle(.red) }
                    if session.needsDiscardConfirmation || session.isNew {
                        Button("暂存草稿并关闭") { fieldFocused = false; if preserveDraft() { dismiss() } }
                            .accessibilityIdentifier("role.keepDraft")
                    }
                }
                if session.isNew { startingPoint }
                if session.isEditing { editableFields } else { details }
                if !session.isNew { PhoneAgentPermissionsSection(agentID: session.draft.id); CapabilityGrantsSection(agentID: session.draft.id) }
                capabilityDetails
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(LocalizedStringKey(session.isNew ? "创建Agent" : "Agent详情"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(session.isEditing ? "取消" : "完成") {
                        fieldFocused = false
                        if session.needsDiscardConfirmation || session.isNew { confirmDiscard = true }
                        else if session.isEditing && !session.isNew { session.cancel() }
                        else { dismiss() }
                    }.accessibilityIdentifier("role.close")
                }
                ToolbarItem(placement: .confirmationAction) {
                    if session.isEditing {
                        Button { save() } label: { Text("保存").fontWeight(.semibold) }
                            .buttonStyle(.borderedProminent).tint(session.canSave ? meloAccent : .gray)
                            .disabled(!session.canSave).accessibilityIdentifier("role.save")
                    } else {
                        Button { if let current { session.begin(current: current) } } label: { Text("编辑") }
                            .tint(meloAccent).accessibilityIdentifier("role.edit")
                    }
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer(); Button("收起键盘", systemImage: "keyboard.chevron.compact.down") { fieldFocused = false }
                }
            }
            .confirmationDialog("放弃未保存的修改？", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("放弃修改", role: .destructive) {
                    let wasNew = session.isNew
                    session.cancel(); _ = preserveDraft()
                    if wasNew { dismiss() } else if let current { session.refresh(current) }
                }
                Button("继续编辑", role: .cancel) {}
            } message: { Text("已保存的Agent不会改变。") }
        }
        .interactiveDismissDisabled(session.needsDiscardConfirmation)
        .onChange(of: current) { _, value in if let value { session.refresh(value) } }
        .onChange(of: session) { _, _ in _ = preserveDraft() }
        .onDisappear { _ = preserveDraft() }
    }
    /// Capability elevation rule 6: a new Agent starts read-only, or «基于已有 Agent»
    /// (settings copied now; identity/persona only when ticked; never the name or avatar).
    @ViewBuilder private var startingPoint: some View {
        Section {
            Picker("新 Agent 的起点", selection: Binding(get: { startSource ?? "" }, set: { applyStart(source: $0.isEmpty ? nil : $0, copy: copyPersona) })) {
                Text("全部基础能力（推荐）").tag("")
                ForEach(AgentProfile.userFacing(store.preferences.agents).filter { $0.id != session.draft.id }) { agent in
                    Text(verbatim: CapabilityCopy.template("基于「{name}」", ["name": agent.name])).tag(agent.id)
                }
            }.accessibilityIdentifier("role.startingPoint")
            Toggle("同时复制身份、人设与声音", isOn: Binding(get: { copyPersona }, set: { applyStart(source: startSource, copy: $0) }))
                .disabled(startSource == nil).accessibilityIdentifier("role.copyPersona")
            Text(LocalizedStringKey(startSource == nil ? "新 Agent 默认开启全部基础能力（「联网」即可网页搜索）；委派需要单独开启。" : "新 Agent 复制所选 Agent 的能力、协作与模型设置，之后两者各自独立；消息渠道和机器人令牌不会复制。"))
                .font(.caption).foregroundStyle(.secondary)
            Text("这台手机上的联网、图片和手机数据权限不会复制；新 Agent 使用手机默认设置，保存后可在 Agent 页单独开启。").font(.caption).foregroundStyle(.secondary)
        }
    }
    private func applyStart(source: String?, copy: Bool) {
        let agents = store.preferences.agents
        let previous = startSource.flatMap { id in agents.first { $0.id == id } }, next = source.flatMap { id in agents.first { $0.id == id } }
        session.draft = AgentStarter.apply(session.draft, source: next, copyPersona: next != nil && copy, previousSource: previous, previousCopy: copyPersona)
        startSource = next?.id; copyPersona = next != nil && copy
    }
    @ViewBuilder private var capabilityDetails: some View {
        Section("电脑执行能力") {
            Text("从电脑同步，只约束这个 Agent 在电脑上的执行；放宽须在电脑确认。手机上的联网、图片和手机数据在“这台手机上”单独设置。").font(.caption).foregroundStyle(.secondary)
            if let caps=session.draft.capabilities {
                if caps["mcpServers"].array.contains(where: { ["melo-xiaohongshu","melo-douyin","melo-public-media"].contains($0.string) }) {
                    Text("这些平台的 MCP 在电脑上运行。").font(.caption).foregroundStyle(.secondary)
                }
                ForEach(["readFiles","writeFiles","runCommands","network","knowledgeMemory","generateMedia","delegate"],id: \.self) { key in
                    HStack { Text(LocalizedStringKey(["readFiles":"读取文件","writeFiles":"修改文件","runCommands":"运行命令","network":"联网","knowledgeMemory":"知识与记忆","generateMedia":"生成媒体","delegate":"委派"][key] ?? key)); Spacer(); Image(systemName:caps[key].bool ? "checkmark.circle" : "minus.circle").foregroundStyle(caps[key].bool ? .green : .secondary) }
                }
                ForEach(["mcpServers","skills","connectors"],id: \.self) { key in
                    if !caps[key].array.isEmpty {
                        // Labels, not field names (audit 2026-10-22); the ids themselves stay as they are.
                        (Text(LocalizedStringKey(["mcpServers":"MCP 服务","skills":"技能","connectors":"连接器"][key] ?? key)) + Text(verbatim: "：" + caps[key].array.map(\.string).joined(separator:", ")))
                            .font(.caption).textSelection(.enabled)
                    }
                }
            } else { Text("能力设置尚未从电脑同步") }
        }
    }
    @ViewBuilder private var details: some View {
        Section {
            HStack(spacing: 16) { AgentAvatar(agent: session.draft, size: 64); VStack(alignment: .leading, spacing: 6) { Text(session.draft.name).font(.title3.weight(.semibold)); Group { if session.draft.subtitle.isEmpty { Text("未填写介绍") } else { Text(verbatim: session.draft.subtitle) } }.foregroundStyle(.secondary) } }
        }
        Section("任务执行轮数") { Text("任务执行轮数：\(session.draft.maxTaskIterations)") }
        Section("人设与工作要求") { Text(session.draft.instructions).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
        if session.draft.model?.isEmpty == false {
            Section("更多Agent设定") {
                detail("默认模型", session.draft.model)
            }
        }
    }
    @ViewBuilder private func detail(_ title: LocalizedStringKey, _ value: String?) -> some View {
        if let value, !value.isEmpty { VStack(alignment: .leading, spacing: 6) { Text(title).font(.caption).foregroundStyle(.secondary); Text(value).textSelection(.enabled) } }
    }
    @ViewBuilder private var editableFields: some View {
        Section("头像") { AvatarPicker(agent: draft) }
        Section("Agent身份") {
            TextField("Agent名称", text: draft.name).focused($fieldFocused).accessibilityIdentifier("role.name")
            TextField("一句话介绍", text: draft.subtitle).focused($fieldFocused)
        }
        Section("人设与工作要求") {
            TextEditor(text: draft.instructions).frame(minHeight: 180).focused($fieldFocused).accessibilityIdentifier("role.instructions")
            Text("保存后，对已绑定此Agent的对话下一轮生效。").font(.caption).foregroundStyle(.secondary)
        }
        Section("高级Agent设定") {
            Stepper(value: draft.maxTaskIterations, in: AgentLoopContract.shared.minIterations...AgentLoopContract.shared.maxRounds) { Text("任务执行轮数：\(session.draft.maxTaskIterations)") }.accessibilityIdentifier("role.maxTaskIterations")
            Text("检查不占执行轮数；到顶后会汇报进度。时间与 token 预算仍有效。").font(.caption).foregroundStyle(.secondary)
            Picker("任务检索深度（本机）", selection: Binding(get: { session.draft.evaluationMode ?? "quick" }, set: { if session.isEditing { session.draft.evaluationMode = $0 } })) { Text("快速").tag("quick"); Text("标准").tag("standard"); Text("深入").tag("deep") }
            Text("调整模糊推荐的检索范围；明确数量和必要条件不变，不增加总预算。").font(.caption).foregroundStyle(.secondary)
            Picker("回复语言（本机）", selection: optional(\.replyLanguage)) { Text("跟随用户消息").tag(""); Text("中文").tag("zh"); Text("English").tag("en"); Text("日本語").tag("ja"); Text("한국어").tag("ko"); Text("Español").tag("es") }
            TextField("默认模型 ID（留空沿用系统）", text: optional(\.model)).textInputAutocapitalization(.never).autocorrectionDisabled()
        }
        Section("图标") {
            Picker("选择图标", selection: draft.symbol) {
                ForEach(Array(Set(["sparkles", "pencil.line", "chart.xyaxis.line", "person.crop.square", "book", "lightbulb", session.draft.symbol])).sorted(), id: \.self) { Image(systemName: $0).tag($0) }
            }.pickerStyle(.segmented)
        }
    }
    private func optional(_ key: WritableKeyPath<AgentProfile, String?>) -> Binding<String> {
        Binding(get: { session.draft[keyPath: key] ?? "" }, set: { if session.isEditing { session.draft[keyPath: key] = $0 } })
    }
    private var statusText: String {
        if session.error != nil { return "未保存 · 请处理后重试" }
        if !session.isEditing { return session.didSave ? "已保存" : "查看模式 · 点编辑后修改" }
        return session.hasChanges || session.isNew ? "有未保存的修改" : "尚未修改"
    }
    private var statusIcon: String { session.error != nil ? "exclamationmark.circle" : session.isEditing ? "pencil.circle" : session.didSave ? "checkmark.circle.fill" : "lock" }
    private var statusColor: Color { session.error != nil ? .red : session.isEditing ? (session.hasChanges || session.isNew ? meloGold : .secondary) : session.didSave ? .green : .secondary }
    private func save() {
        fieldFocused = false
        session.save(current: current) { value in
            store.updatePreferences({ preferences in
                if let index = preferences.agents.firstIndex(where: { $0.id == value.id }) { preferences.agents[index] = value }
                else { preferences.agents.append(value) }
            }, reportFailure: false)
        }
    }
    @discardableResult private func preserveDraft() -> Bool {
        do {
            if session.isEditing && (session.needsDiscardConfirmation || session.isNew) { try EditDraftStorage.shared.save(session, key: draftKey) }
            else { try EditDraftStorage.shared.remove(key: draftKey) }
            draftError = nil; return true
        } catch { draftError = "草稿尚未写入本机，请保持编辑页面并重试。"; return false }
    }
}
