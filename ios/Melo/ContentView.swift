import SwiftUI

let meloAccent = MeloTheme.readingGold
let meloGold = MeloTheme.gold.opacity(0.85)
let meloBackground = MeloTheme.readingBase

struct MeloPanel: ViewModifier {
    @Environment(\.usesSmokeGlass) private var smoke

    @ViewBuilder func body(content: Content) -> some View {
        if smoke {
            content.padding(18)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background { SmokeCardSurface() }
        } else {
            content.padding(20).background(MeloTheme.card, in: RoundedRectangle(cornerRadius: MeloTheme.cardRadius))
                .overlay(RoundedRectangle(cornerRadius: MeloTheme.cardRadius).stroke(MeloTheme.edge))
                .shadow(color: .black.opacity(0.15), radius: 18, y: 8)
        }
    }
}
extension View { func meloPanel() -> some View { modifier(MeloPanel()) } }

struct ContentView: View {
    let openedFromNotice: () -> Void
    init(openedFromNotice: @escaping () -> Void = {}) { self.openedFromNotice = openedFromNotice }
    @EnvironmentObject var store: ChatStore
    @ObservedObject private var notifier = ReplyNotifier.shared
    /// Counts notification taps: each one shows the conversation afresh, whatever was open over it.
    @State private var noticeVisits = 0
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    @AppStorage("melo.reduceMotion") private var localReduceMotion = false
    private var reduceMotion: Bool { systemReduceMotion || localReduceMotion }
    @State private var showingRail = false
    @State private var homeDraft = ""
    @State private var section = ContentView.previewSection
    @State private var composingMessage = false
    private static var previewSection: Int {
        if ProcessInfo.processInfo.arguments.contains("-melo-open-task-space") { return 1 }
        #if DEBUG && targetEnvironment(simulator)
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-melo-preview-section"), args.count > i + 1 { return Int(args[i + 1]) ?? 0 }
        #endif
        return 0
    }
    @State private var path: [String] = []
    private var selected: Int { path.isEmpty ? section : 1 }
    private func selectModule(_ id: Int) {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
            showingRail = false
            path = []
            section = id
        }
    }
    private func openChat(_ id: String) {
        showingRail = false
        path = [id]
    }
    private func openNotice(_ chatID: String?) {
        guard let chatID else { return }
        notifier.opened = nil
        openedFromNotice()
        guard store.chats.contains(where: { $0.id == chatID }) else { return }
        noticeVisits += 1
        openChat(chatID)
    }
    var body: some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                VStack(spacing: 0) {
                    if selected != 1 && !composingMessage {
                        HStack(spacing: 10) {
                            Button { withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) { showingRail = true } } label: {
                                Image(systemName: "sidebar.left").frame(width: 44, height: 44)
                            }.accessibilityLabel("工作空间")
                            Text("melo").font(.system(.title2, design: .serif))
                            Spacer()
                            if section == 0 {
                                Button { selectModule(3) } label: { LocalProfileBadge(size: 27).frame(width: 44, height: 44) }.accessibilityLabel("系统设置")
                            } else {
                                Button { selectModule(0) } label: { Image(systemName: "house").frame(width: 44, height: 44) }.accessibilityLabel("返回总览")
                            }
                        }.padding(.horizontal, 12)
                    }
                    Group {
                        if let chatID = path.last { ChatView(chatID: chatID, navigate: selectModule).id("\(noticeVisits):\(chatID)") }
                        else { switch section {
                        case 1: ConversationWorkspace(navigate: selectModule)
                        case 2: AgentsView { openChat($0) }
                        case 3: SettingsContent()
                        case 4: ProjectsView(open: openChat)
                        case 5: KnowledgeView()
                        default: HomeView(draft: $homeDraft, railVisible: showingRail, open: openChat)
                        } }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .allowsHitTesting(!showingRail)
                .accessibilityHidden(showingRail)
                .onPreferenceChange(ComposerActiveKey.self) { composingMessage = $0 }
                .alert("Melo", isPresented: Binding(get: { store.error != nil }, set: { if !$0 { store.error = nil } })) { Button("知道了") { store.error = nil } } message: { Text(store.error ?? "") }
                .alert(LocalizedStringKey(store.pendingDeviceAction?.title ?? "确认手机数据操作"), isPresented: Binding(get: { store.pendingDeviceAction != nil }, set: { if !$0 { store.resolveDeviceAction(false) } }), presenting: store.pendingDeviceAction) { _ in
                    Button("允许") { store.resolveDeviceAction(true) }
                    Button("拒绝", role: .cancel) { store.resolveDeviceAction(false) }
                } message: { request in Text(verbatim: request.detail + "\n\n") + Text("Melo 请求在你的 iPhone 上执行这项操作。") }
                // Capability elevation card (same alert as the device-write approval): the
                // buttons are the contract's options; a tap answers this live request id only.
                .alert(Text(verbatim: store.pendingCapabilityRequest.map(CapabilityCopy.title) ?? ""), isPresented: Binding(get: { store.pendingCapabilityRequest != nil }, set: { _ in }), presenting: store.pendingCapabilityRequest) { request in
                    let choices = request.options.filter { $0 != "deny" }
                    if choices.count > 0 { Button(CapabilityCopy.option(request, choices[0])) { store.respondCapability(request.id, choices[0]) } }
                    if choices.count > 1 { Button(CapabilityCopy.option(request, choices[1])) { store.respondCapability(request.id, choices[1]) } }
                    Button(CapabilityCopy.option(request, "deny"), role: .cancel) { store.respondCapability(request.id, "deny") }
                } message: { request in Text(verbatim: CapabilityCopy.message(request)) }
                if showingRail {
                    Color.black.opacity(0.35).ignoresSafeArea().onTapGesture { showingRail = false }
                    ScrollView {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text("melo").font(.system(.title, design: .serif))
                                Spacer()
                                Button { showingRail = false } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }.accessibilityLabel("关闭")
                            }
                            Button { if let id = store.newChat() { openChat(id) } } label: {
                                Label("新对话", systemImage: "square.and.pencil").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            }.disabled(!store.storageReady)
                            ReadingDestinations(selected: selected, navigate: selectModule)
                            Divider()
                            ForEach(store.chats.filter { !store.preferences.archivedChats.contains($0.id) }.sorted { $0.updatedAt > $1.updatedAt }.prefix(10)) { chat in
                                Button { openChat(chat.id) } label: {
                                    Text(verbatim: chat.title).lineLimit(1).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                }.foregroundStyle(MeloTheme.readingMuted)
                            }
                            InterfaceLanguageMenu()
                        }.padding(.horizontal, 20)
                    }.frame(width: min(350, geometry.size.width * 0.87)).background(MeloTheme.readingRail.ignoresSafeArea()).transition(.move(edge: .leading))
                }
            }
        }.background(meloBackground.ignoresSafeArea()).tint(meloAccent)
        .onChange(of: notifier.opened, initial: true) { _, chatID in openNotice(chatID) }
    }
}

private struct ReadingDestinations: View {
    let selected: Int
    let navigate: (Int) -> Void
    private let icons = ["house", "bubble.left", "person.2", "slider.horizontal.3", "folder", "book"]
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { navigate(0) } label: { Label("返回总览", systemImage: icons[0]).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading) }
            ForEach(NeuralModule.all) { module in
                Button { navigate(module.id) } label: {
                    Label(LocalizedStringKey(module.name), systemImage: icons[module.id])
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .foregroundStyle(selected == module.id ? meloAccent : MeloTheme.readingText)
                }.accessibilityAddTraits(selected == module.id ? .isSelected : [])
            }
        }.font(.subheadline)
    }
}

private struct ComposerActiveKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

struct PageHeading: View {
    let eyebrow: String
    let title: String
    let detail: String
    var createLabel: LocalizedStringKey? = nil
    var createID = ""
    var onCreate: (() -> Void)? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(LocalizedStringKey(eyebrow)).font(MeloType.caption(weight: .semibold)).tracking(3).foregroundStyle(meloAccent)
            HStack(spacing: 12) {
                Text(LocalizedStringKey(title)).font(.title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if let createLabel, let onCreate {
                    Button(action: onCreate) {
                        ViewThatFits(in: .horizontal) {
                            Label("新建", systemImage: "plus").fixedSize()
                            Image(systemName: "plus")
                        }
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 12).frame(minWidth: 44, minHeight: 44)
                        .background(meloGold.opacity(0.14), in: RoundedRectangle(cornerRadius: 12))
                        .foregroundStyle(meloGold)
                    }.accessibilityLabel(Text(createLabel)).accessibilityIdentifier(createID)
                }
            }
            Text(LocalizedStringKey(detail)).font(.subheadline).foregroundStyle(.secondary)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}
private struct DismissKeyboardButton: View {
    let identifier: String
    let dismiss: () -> Void

    var body: some View {
        Button(action: dismiss) {
            Image(systemName: "keyboard.chevron.compact.down")
                .font(.body).foregroundStyle(meloAccent)
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("收起键盘")
        .accessibilityIdentifier(identifier)
    }
}

// Only the surface above the composer handles these gestures. Dragging or
// placing the cursor inside the text field must leave it focused.
private extension View {
    func composerDismissal(_ focus: FocusState<Bool>.Binding) -> some View {
        contentShape(Rectangle())
            .simultaneousGesture(TapGesture().onEnded { focus.wrappedValue = false })
            .simultaneousGesture(DragGesture(minimumDistance: 12).onEnded { gesture in
                let motion = gesture.translation
                if motion.height > 32 && motion.height > abs(motion.width) { focus.wrappedValue = false }
            })
    }
}

struct HomeView: View {
    @EnvironmentObject var store: ChatStore
    @AppStorage("modelAuthMode") private var authMode = "chatgpt"
    @AppStorage("chatgptModel") private var defaultGPT = ""
    @State private var homeTier = ReasoningAppearance.medium
    @Binding var draft: String
    let railVisible: Bool
    @FocusState private var focused: Bool
    let open: (String) -> Void
    private func submit() {
        let text = draft
        guard store.storageReady, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let id = store.newChat() else { return }
        focused = false
        store.composerDrafts[id, default: ConversationDraft()].text = text
        draft = ""
        open(id)
        store.send(text, chatID: id)
        if store.isSending(id) { store.composerDrafts[id, default: ConversationDraft()].text = "" }
    }
    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                Canvas { ctx, size in
                    let colors = [meloAccent, MeloTheme.readingPurple, MeloTheme.readingOrange]
                    var seed: UInt64 = 721
                    func sample() -> Double {
                        seed = 1664525 &* seed &+ 1013904223
                        return Double(seed & 0xffff) / 65536
                    }
                    for i in 0..<1700 {
                        let u = sample(), v = i % 5 == 0 ? sample() : 0.71 - 0.43 * u + (sample() + sample() - 1) * 0.36
                        let r = i % 37 == 0 ? 1.65 : 0.68
                        let point = CGRect(x: u * size.width, y: v * size.height, width: r, height: r)
                        ctx.fill(Path(ellipseIn: point), with: .color(colors[i % 3].opacity(0.12 + sample() * 0.54)))
                    }
                }.accessibilityHidden(true).allowsHitTesting(false)
                ConversationPortrait(composing: false, pose: .idle, tier: homeTier, hero: true)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipped()
            .composerDismissal($focused)
            HStack(alignment: .center, spacing: 6) {
                TextField("从一个想法开始…", text: $draft, axis: .vertical)
                    .focused($focused).accessibilityIdentifier("home.composer")
                    .font(.body).lineLimit(2...3).fixedSize(horizontal: false, vertical: true)
                    .frame(minHeight: 44, alignment: .leading)
                if focused {
                    DismissKeyboardButton(identifier: "home.dismissKeyboard") { focused = false }
                }
                Button(action: submit) {
                    Image(systemName: "arrow.up").font(.headline).frame(width: 44, height: 44).foregroundStyle(.black).background(meloAccent, in: RoundedRectangle(cornerRadius: 12))
                }.disabled(!store.storageReady || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityLabel("发送消息")
            }.padding(.leading, 14).padding(.trailing, 9).padding(.vertical, 8)
             .background(MeloTheme.readingPanel, in: RoundedRectangle(cornerRadius: 17))
             .overlay(RoundedRectangle(cornerRadius: 17).stroke(MeloTheme.readingMuted.opacity(0.18)))
             .padding(.horizontal, 12).padding(.bottom, 6)
             .layoutPriority(1)
        }
        // The catalog publisher supplies its current value on first display.
        // Never reload connection profiles on draft edits or animation frames.
        .onReceive(store.account.$models) { catalog in
            homeTier = store.configuredPortraitTier(catalog: catalog)
        }
        .onChange(of: [authMode, defaultGPT]) { _, _ in homeTier = store.configuredPortraitTier() }
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("MeloConnectionsChanged"))) { _ in
            homeTier = store.configuredPortraitTier()
        }
        .onChange(of: railVisible) { _, visible in if visible { focused = false } }
    }
}
struct ConversationRow: View {
    let chat: Conversation
    let agent: AgentProfile
    var pinned = false
    var body: some View {
        HStack(alignment: .top, spacing: 13) {
            AgentAvatar(agent: agent, size: 38)
            VStack(alignment: .leading, spacing: 7) {
                HStack { Text(chat.title).font(MeloType.row(weight: .medium)).lineLimit(1); if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(meloGold) } }
                Text(ReplyDocument.plainText(chat.messages.last?.content ?? "等待你的第一个想法")).font(.caption).lineLimit(2).foregroundStyle(.secondary)
                Text("\(agent.name) · \(chat.messages.count) 条消息").font(MeloType.caption()).foregroundStyle(.tertiary)
            }
            Spacer(minLength: 0)
            Image(systemName: "arrow.up.right").font(.caption2).foregroundStyle(.tertiary).padding(.top, 4)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 14).padding(.horizontal, 12).background(meloGold.opacity(0.045), in: RoundedRectangle(cornerRadius: 14)).overlay(alignment: .leading) { Rectangle().fill(meloGold.opacity(0.2)).frame(width: 0.5).padding(.vertical, 8) }
    }
}


struct AgentsView: View {
    @EnvironmentObject var store: ChatStore
    let open: (String) -> Void
    @State private var editing: AgentProfile?
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                PageHeading(eyebrow: "工作空间", title: "Agent", detail: "为每一种工作，选择合适的思考方式。",
                            createLabel: "创建你的Agent", createID: "agents.create",
                            onCreate: { editing = AgentStarter.newAgent() })
                ForEach(AgentProfile.userFacing(store.preferences.agents)) { agent in
                    VStack(alignment: .leading, spacing: 18) {
                        HStack { AgentAvatar(agent: agent, size: 48); Spacer(); Button { editing = agent } label: { Image(systemName: "slider.horizontal.3").foregroundStyle(.secondary).padding(8) }.accessibilityLabel("查看\(agent.name)") }
                        VStack(alignment: .leading, spacing: 6) { Text(agent.name).font(.title3.weight(.medium)); Text(agent.subtitle).font(.caption).foregroundStyle(meloGold); Text(agent.instructions).font(.subheadline).foregroundStyle(.secondary).lineLimit(3).padding(.top, 4) }
                        Button { if let id = store.newChat(agentID: agent.id) { open(id) } } label: { HStack { Text("与\(agent.name)对话"); Spacer(); Image(systemName: "arrow.up.right") }.font(.subheadline.weight(.medium)).foregroundStyle(meloAccent) }
                    }.meloPanel()
                }
                Text("Agent名称、定位和回复要求会随每轮消息生效。可直接在对话中切换Agent；配置与头像保存在本机。").font(.caption).foregroundStyle(.secondary)
            }.padding(20)
        }.sheet(item: $editing) { agent in AgentEditor(agent: agent, isNew: !store.preferences.agents.contains { $0.id == agent.id }) }
    }
}

struct ConversationWorkspace: View {
    let navigate: (Int) -> Void
    @EnvironmentObject var store: ChatStore
    @State private var selected: String?
    var body: some View {
        Group {
            if let selected { ChatView(chatID: selected, navigate: navigate).id(selected) }
            else { VStack { Menu { ReadingDestinations(selected: 1, navigate: navigate) } label: { Label("工作空间", systemImage: "sidebar.left").frame(minHeight: 44) }; HistoryView { selected = $0 } } }

        }.onAppear { if selected == nil { selected = store.chats.first { $0.id == store.selectedConversationID }?.id ?? store.chats.filter { !store.preferences.archivedChats.contains($0.id) }.sorted { $0.updatedAt > $1.updatedAt }.first?.id } }
    }
}
struct ChatView: View {
    @AppStorage("melo.localName") private var localName = "你"
    @ObservedObject private var deviceSpeech = LocalDeviceServices.shared
    @EnvironmentObject var store: ChatStore
    @EnvironmentObject var account: ChatGPTAccount
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var voiceInput = ChatView.dictationController()
    @AppStorage("melo.voiceLanguage") private var voiceLanguage = "system"
    @AppStorage("melo.suggestNext") private var suggestNext = true
    // The existing call button connects only to a configured realtime voice model.
    @StateObject private var voiceCall = DirectVoiceController()
    @State private var showVoiceSettings = false
    @State var chatID: String
    let navigate: (Int) -> Void
    @State private var followReplyDraft = true
    @State private var threadEnd = ThreadEnd()
    @State private var readingExecution: String?
    /// Whether the page follows its end: until the user drags away from it, and again once they are back.
    private func follows() -> Bool {
        if threadEnd.isInView { followReplyDraft = true }
        return RunProgress.shouldFollow(followReplyDraft, reading: readingExecution)
    }
    @State private var historyVisible = ChatView.previewHistory
    private static var previewHistory: Bool {
        #if DEBUG && targetEnvironment(simulator)
        return ProcessInfo.processInfo.arguments.contains("-melo-preview-history")
        #else
        return false
        #endif
    }
    @FocusState private var composerFocused: Bool
    private var draft: String {
        get { store.composerDrafts[chatID]?.text ?? "" }
        nonmutating set { store.composerDrafts[chatID, default: ConversationDraft()].text = newValue }
    }
    private var imagePlan: ImageTaskPlan {
        get {
            var plan = store.composerDrafts[chatID]?.imagePlan ?? ImageTaskPlan()
            plan.action = .auto // Legacy drafts must not retain an invisible mode.
            return plan
        }
        nonmutating set { store.composerDrafts[chatID, default: ConversationDraft()].imagePlan = newValue }
    }

    private static func dictationController() -> VoiceInput {
        #if DEBUG && targetEnvironment(simulator)
        let flags = ProcessInfo.processInfo.arguments
        if flags.contains("-melo-preview-topics"), flags.contains("-melo-preview-dictation") {
            return VoiceInput(engine: PreviewDictation())
        }
        #endif
        return VoiceInput(engine: SystemSpeechInput())
    }

    // Only public terms and catalog names, never the user's text or custom aliases.
    private var dictationVocabulary: [String] {
        let names = account.models.map(\.display_name).filter {
            !$0.isEmpty && $0.count <= 32 && $0.split(separator: " ").count <= 2 &&
            $0.allSatisfy { $0.isLetter || $0.isNumber || " .-".contains($0) }
        }
        return ["Melo", "ChatGPT", "Codex", "Agent", "GitHub", "OpenAI", "API", "MCP"] + Array(names.prefix(24))
    }

    private func toggleDictation() {
        composerFocused = false
        guard !voiceInput.state.active else { voiceInput.stop(); return }
        let owner = chatID
        LocalDeviceServices.shared.stopSpeech()
        voiceInput.start(locale: voiceLanguage, contextualStrings: dictationVocabulary) { text in
            guard chatID == owner, chat != nil else { return }
            store.beganPortraitInput(owner)
            draft = Self.appending(text, to: draft)
        }
    }

    private static func appending(_ text: String, to draft: String) -> String {
        draft.isEmpty ? text : draft + "\n" + text
    }

    private var canSend: Bool {
        if voiceInput.state.active { return voiceInput.state.recording }
        guard chat != nil, imageImportID == nil, store.storageReady else { return false }
        if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        return !store.isSending(chatID) && ((!imagePlan.references.isEmpty && !imagePlan.makesImage) || store.pendingVideos[chatID] != nil)
    }

    // Bind the arrow to a specific draft and reply. The final words may arrive
    // after a reply ended or after the user changed what should be sent.
    private func pressSend() {
        guard voiceInput.state.active else { sendDraft(); return }
        guard voiceInput.state.recording else { return }
        let owner = chatID, before = draft, plan = imagePlan
        let target = store.dictationDestination(for: owner)
        let importing = imageImportID
        voiceInput.stopAndSend { text in
            guard chatID == owner, store.selectedConversationID == owner, chat != nil,
                  importing == nil, imageImportID == nil, imagePlan == plan,
                  store.storageReady, target == store.dictationDestination(for: owner),
                  !historyVisible, !settings, !showExecution, !promptPending,
                  UIApplication.shared.applicationState == .active,
                  draft == Self.appending(text, to: before) else { return }
            sendDraft()
        }
    }

    private func sendDraft() {
        guard canSend, !voiceInput.state.active else { return }
        let text = draft
        if store.isSending(chatID) {
            if store.supplement(text, chatID: chatID), draft == text { draft = "" }
            return
        }
        let plan = imagePlan
        store.send(text, chatID: chatID, imageTask: plan)
        guard store.isSending(chatID) else { return }
        composerFocused = false
        if draft == text { draft = "" }
        if imagePlan == plan {
            imagePlan = ImageTaskPlan(model: plan.model, size: plan.size, quality: plan.quality, connectionID: plan.connectionID)
        }
    }

    private var sendLabel: String {
        if voiceInput.state.recording {
            return InterfaceCopy.localized(store.isSending(chatID) ? "停止听写并补充" : "停止听写并发送")
        }
        return InterfaceCopy.localized(store.isSending(chatID) ? "补充到正在进行的回复" : "发送消息")
    }

    @ViewBuilder private var dictationButtons: some View {
        Button(action: toggleDictation) {
            Image(systemName: voiceInput.state.recording ? "stop.fill" : "mic.fill")
                .font(MeloType.control()).foregroundStyle(voiceInput.state.active ? meloGold : meloAccent)
                .frame(width: 44, height: 44).background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 13))
        }
        .disabled(voiceInput.state.status == "stopping" || voiceCall.active)
        .accessibilityIdentifier("chat.dictation")
        .accessibilityLabel(InterfaceCopy.localized(voiceInput.state.active ? "停止语音输入" : "语音输入，转为文字后确认发送"))
        Button(action: pressSend) {
            Image(systemName: store.isSending(chatID) ? "text.badge.plus" : "arrow.up")
                .font(.headline).frame(width: 44, height: 44)
                .background(meloAccent, in: RoundedRectangle(cornerRadius: 13)).foregroundStyle(.black)
        }
        .disabled(!canSend)
        .accessibilityLabel(sendLabel)
    }

    @State private var imagePreview: LocalImage?
    @State private var imageImportID: UUID?
    @State private var settings = false
    @State private var sourcePage: SourcePage?
    @State private var showExecution = false
    @State private var executionRunID: String?
    private var liveRecord: ExecutionRecord? { store.scenes(for: chatID).last }
    // A system prompt shown from this screen cannot appear over the war room sheet.
    private var promptPending: Bool { store.pendingDeviceAction != nil || store.pendingCapabilityRequest != nil }
    private var needsUser: Bool { promptPending || (liveRecord?.needsUser ?? false) }
    @State private var renaming = false
    @State private var editedTitle = ""
    private var chat: Conversation? { store.chats.first { $0.id == chatID } }
    @ViewBuilder private func row(_ message: ChatMessage, divider: TopicDivider?, open: (messageID: String, choices: MessageChoices)?, reader: ScrollViewProxy) -> some View {
        if let divider { TopicDividerView(divider: divider) { target in withAnimation { reader.scrollTo(target, anchor: .top) } } }
        if PhoneToolTrace.isTrace(message) {
            ToolTraceRow(content: message.content).id(message.id)
            MessageImages(messageID: message.id, preview: { imagePreview = $0 }, edit: useImage)
        } else {
        VStack(alignment: .leading, spacing: 10) {
            HStack { if message.role == "user" { LocalProfileBadge(size: 24) } else if let persona = store.preferences.messageAgents?[message.id], let agent = store.preferences.agents.first(where: { $0.id == persona.agentID }) { AgentAvatar(agent: agent, size: 24) } else { Image(systemName: "sparkles") }; Text(message.role == "user" ? localName : (store.preferences.messageAgents?[message.id]?.name ?? "Melo")).font(.caption.weight(.semibold)); Spacer(); Button { UIPasteboard.general.string = ReplyDocument.plainText(message.content) } label: { Image(systemName: "doc.on.doc").font(.caption2).foregroundStyle(.tertiary) }.accessibilityLabel("复制消息") }.foregroundStyle(message.role == "user" ? Color.secondary : meloAccent)
            let parts = ChatReplyParts(message.content, assistant: message.role == "assistant")
            if !parts.body.isEmpty { ReplyContentView(blocks: parts.body) }
            MessageImages(messageID: message.id, preview: { imagePreview = $0 }, edit: useImage)
            // Right below what the answer says; its records follow.
            if let open, open.messageID == message.id {
                MessageChoicesView(choices: open.choices, extend: { option in
                    draft = PhoneAsking.draft(draft, option: option, of: open.choices); composerFocused = true
                }) { store.send($0, chatID: chatID) }.disabled(needsUser).id("choices")
            }
            let run = store.execution(for: message.id)
            if run != nil || !parts.patches.isEmpty {
                RunDisclosure(selection: $readingExecution, key: message.id, reader: reader,
                              record: run, patches: parts.patches)
            }
            if let run {
                HStack {
                    Button { executionRunID = run.runId; showExecution = true } label: { Label("回看任务空间", systemImage: "atom").font(.caption) }.disabled(needsUser)
                    Spacer()
                    Menu {
                        Text("请求模型：\(run.requestedModel.isEmpty ? CapabilityCopy.localized("未选择") : run.requestedModel)")
                        Text("服务返回：\(run.returnedModel ?? CapabilityCopy.localized("未提供，不推断"))")
                    } label: { Text(run.returnedModel ?? "返回模型未提供").font(MeloType.meta()).foregroundStyle(.secondary).lineLimit(1) }.accessibilityLabel("查看本轮模型信息")
                }
            }
            if let receipts = store.preferences.messageModels?[message.id], !receipts.isEmpty {
                Menu {
                    ForEach(Array(receipts.enumerated()), id: \.offset) { _, receipt in
                        if receipt.purpose == "intent-judge" { Text("用途：额外快速 · 意图判断") }
                        if receipt.simulated { Text("模拟调用 · 未验证真实模型") }
                        Text("请求模型：\(receipt.requestedModel)")
                        Text("服务返回：\(receipt.reportedModel.isEmpty ? CapabilityCopy.localized("未提供，不推断") : receipt.reportedModel)")
                    }
                } label: { Label("本轮模型记录", systemImage: "cpu").font(.caption2) }
            }
            if store.preferences.searchedMessages?.contains(message.id) == true { Label("已联网检索", systemImage: "globe").font(.caption2).foregroundStyle(meloGold) }
            ForEach(store.preferences.messageSources?[message.id] ?? []) { source in
                if let url = URL(string: source.url) {
                    HStack {
                        Link(destination: url) { Label(source.title, systemImage: "arrow.up.right").font(.caption).lineLimit(2) }
                        Spacer(minLength: 6)
                        Button { UIPasteboard.general.url = url } label: { Image(systemName: "doc.on.doc").font(.caption).touchTarget() }.accessibilityLabel("复制来源链接：\(source.title)")
                    }
                }
            }
        }.padding(.vertical, 12).padding(.leading, 18).padding(.trailing, 10)
        .background(message.role == "user" ? meloGold.opacity(0.065) : Color.clear, in: RoundedRectangle(cornerRadius: 22))
        .overlay(alignment: .leading) {
            VStack(spacing: 6) { Circle().fill(meloGold.opacity(0.7)).frame(width: 4, height: 4); Rectangle().fill(LinearGradient(colors: [meloGold.opacity(0.3), meloGold.opacity(0.04)], startPoint: .top, endPoint: .bottom)).frame(width: 0.5) }.padding(.vertical, 20).padding(.leading, 10)
        }.id(message.id)
        .onAppear { if message.role == "assistant" { store.markRendered(message.id) } }
        }
    }
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button { withAnimation(.easeInOut(duration: 0.3)) { historyVisible.toggle() } } label: {
                    Image(systemName: "sidebar.left").frame(width: 44, height: 44)
                }.accessibilityLabel("展开历史对话")
                Button { editedTitle = chat?.title ?? ""; renaming = true } label: {
                    Text(chat?.title ?? CapabilityCopy.localized(InterfaceTerm.conversation.key))
                        .font(.headline).lineLimit(1).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                }.foregroundStyle(.primary).accessibilityLabel("重命名当前对话")
                Button { settings = true } label: {
                    Image(systemName: "slider.horizontal.3").frame(width: 44, height: 44)
                }.accessibilityLabel("模型设置")
            }.padding(.horizontal, 12).padding(.vertical, 4)
                .overlay(alignment: .bottom) { Divider() }
            ConversationControls(chatID: chatID, settings: { settings = true })
                .simultaneousGesture(TapGesture().onEnded { composerFocused = false })
        GeometryReader { viewport in
            // The figure sits over the scroll viewport. Leave scrollable clearance
            // beyond the usual end anchor so the last line can pass above it.
            let portraitHeight = composerFocused || readingExecution != nil || viewport.size.height < 272
                ? CGFloat.zero : min(138, max(94, viewport.size.height * 0.31))
        ScrollViewReader { reader in
            let dividers = TopicDividers.dividers(chatID: chatID, messages: chat?.messages ?? [])
            let open = store.openChoices(chatID, suggestNext: suggestNext)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if chat == nil {
                        Text("这段对话已被删除").foregroundStyle(.secondary)
                        Button("开启新对话") { if let id = store.newChat() { chatID = id } }
                    } else if chat?.messages.isEmpty != false {
                        VStack(alignment: .leading, spacing: 14) {
                            AgentAvatar(agent: store.agent(for: chatID), size: 52).padding(.bottom, 8)
                            Text("对话 / \(store.agent(for: chatID).name)").font(MeloType.chatTitle(weight: .medium, design: .rounded))
                            Text(store.agent(for: chatID).subtitle).font(.subheadline).foregroundStyle(.secondary)
                            ForEach(["帮我梳理一个想法", "一起拟一份今天的计划", "帮我润色一段文字"], id: \.self) { text in Button { draft = text } label: { HStack { Text(text); Spacer(); Image(systemName: "arrow.up.left") }.font(.subheadline).padding(15).background(.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 15)) }.foregroundStyle(.secondary) }
                        }.padding(.top, 45).padding(.horizontal, 8)
                    }
                    let messages = chat?.messages ?? [], older = ThreadEnd.older(of: messages.count)
                    if older > 0 {
                        LazyVStack(alignment: .leading, spacing: 16) {
                            ForEach(messages.prefix(older)) { row($0, divider: dividers[$0.id], open: open, reader: reader) }
                        }
                    }
                    ForEach(messages.dropFirst(older)) { row($0, divider: dividers[$0.id], open: open, reader: reader) }
                    // The answer while it is being written: the card of a reply, without the rail that marks a
                    // saved message. It is replaced by the saved message when the reply ends.
                    if store.isSending(chatID) {
                        let parts = ChatReplyParts(store.replyDrafts[chatID] ?? "")
                        if !parts.body.isEmpty {
                            VStack(alignment: .leading, spacing: 10) {
                                Label("回复草稿 · 核验完成后保存", systemImage: "text.bubble").font(.caption).foregroundStyle(.secondary)
                                ReplyContentView(blocks: parts.body)
                            }.padding(.horizontal, 12).accessibilityIdentifier("chat.replyDraft")
                        }
                        let run = store.liveExecution(for: chatID)
                        let notice = store.backgroundNotice(for: chatID)
                        RunDisclosure(selection: $readingExecution, key: run?.runId ?? chatID, reader: reader,
                                      record: run, patches: parts.patches,
                                      status: store.activeImageAction(for: chatID).map { $0.title + "…" } ?? account.replyStatus(for: chatID),
                                      background: notice.text, stop: { store.cancel(chatID: chatID) },
                                      requiresForeground: notice.requiresForeground)
                            .id(run?.runId ?? chatID).padding(.horizontal, 8)
                        ForEach(Array((store.pendingSupplements[chatID] ?? []).enumerated()), id: \.offset) { _, text in
                            Text("补充已送达，会在下一步加入：\(text)").font(.caption2).foregroundStyle(meloGold).lineLimit(2)
                        }
                    }
                    else if store.awaitingReply(chatID) {
                        if let notice = store.interruptionNotice(for: chatID) { Label(notice, systemImage: "pause.circle").font(.caption).foregroundStyle(meloGold).padding(.horizontal) }
                        if store.canContinueReply(chatID) {
                            Button { store.continueReply(chatID) } label: {
                                Label("继续任务", systemImage: "play.fill").font(.subheadline)
                            }.padding(.horizontal)
                        }
                        if store.hasSavedReply(chatID) {
                            if !store.canContinueReply(chatID), let run = store.scenes(for: chatID).last {
                                RunDisclosure(selection: $readingExecution, key: run.runId, reader: reader, record: run)
                                    .padding(.horizontal)
                            }
                            Button("保存当前进度并结束") { store.finishWithSavedProgress(chatID) }
                                .font(.footnote).padding(.horizontal)
                        } else {
                            Button { store.send("", chatID: chatID, retry: true, imageTask: imagePlan) } label: { Label("重新生成回复", systemImage: "arrow.clockwise").font(.subheadline) }.padding(.horizontal)
                        }
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }.frame(maxWidth: .infinity, alignment: .leading).padding(16)
                .background { ThreadEnd.Probe(end: threadEnd, clearance: portraitHeight) }
                .padding(.bottom, portraitHeight)
            }.scrollDismissesKeyboard(.interactively)
            .composerDismissal($composerFocused)
            .accessibilityIdentifier("chat.messages")
            .simultaneousGesture(DragGesture(minimumDistance: 8).onChanged { _ in followReplyDraft = false })
            .onChange(of: store.isSending(chatID)) { _, sending in
                if sending {
                    readingExecution = nil
                    followReplyDraft = true
                } else if let key = readingExecution, chat?.messages.contains(where: { $0.id == key }) != true {
                    readingExecution = nil
                }
            }
            .onChange(of: chatID) { _, _ in readingExecution = nil; followReplyDraft = true }
            // The keyboard and composer resize this viewport after send.
            // Follow until the user starts reading a previous message or a file.
            .onChange(of: viewport.size.height) { _, _ in
                if store.isSending(chatID) && follows() {
                    reader.scrollTo("bottom", anchor: .bottom)
                }
            }
            .onChange(of: store.replyDrafts[chatID]) { _, _ in if follows() { reader.scrollTo("bottom", anchor: .bottom) } }
            .onChange(of: chat?.messages.count) { _, _ in
                guard follows() else { return }
                if store.isSending(chatID) { reader.scrollTo("bottom", anchor: .bottom) }
                else { withAnimation { reader.scrollTo("bottom", anchor: .bottom) } }
            }
            // The answers come into view once they are laid out: they are added after the message was scrolled to.
            .onChange(of: open?.messageID) { _, shown in if shown != nil && follows() { Task { withAnimation { reader.scrollTo("choices") } } } }
            .onAppear {
                reader.scrollTo("bottom", anchor: .bottom)
                if open != nil { Task { reader.scrollTo("choices") } }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity).clipped()
        .overlay(alignment: .bottomTrailing) {
         if portraitHeight > 0 {
             let until = store.portraitReadingDeadline(for: chatID)
             let dates = scenePhase == .active ? [Date.distantPast] + [until].compactMap { $0 } : [.distantPast]
             TimelineView(.explicit(dates)) { _ in
                 ConversationPortrait(composing: composerFocused, pose: store.conversationPose(for: chatID, readingUntil: until),
                                      tier: store.portraitTier(for: chatID))
             }
             .frame(width: min(viewport.size.width, portraitHeight * 204 / 129 + 5), height: portraitHeight)
             .allowsHitTesting(false)
             .accessibilityHidden(true)
         }
        }
        }
            if !composerFocused {
                Text("回复可能有误，请核实重要信息").font(.caption2).foregroundStyle(.secondary)
                    .padding(.horizontal, 18).padding(.vertical, 4)
            }
            VStack(alignment: .leading, spacing: 3) {
                voiceInputPanel
                voiceCallPanel
                    if deviceSpeech.speechFailed { Text(deviceSpeech.speechStatus).font(.caption2).foregroundStyle(.red) }
                    if deviceSpeech.speechActive { Button { LocalDeviceServices.shared.stopSpeech() } label: { Image(systemName: "speaker.slash") }.accessibilityLabel("停止朗读") }
                HStack(spacing: 4) {
                    TextField(store.isSending(chatID) ? "输入补充要求" : "给\(store.agent(for: chatID).name)发消息", text: Binding(get: { draft }, set: { value in
                        if value != draft && !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { store.beganPortraitInput(chatID) }
                        draft = value
                    }), axis: .vertical)
                    .focused($composerFocused).accessibilityIdentifier("chat.composer")
                    .font(.footnote).lineLimit(2...3).fixedSize(horizontal: false, vertical: true)
                    .frame(minHeight: 44, alignment: .leading)
                    .preference(key: ComposerActiveKey.self, value: composerFocused)
                    .padding(.horizontal, 9).padding(.vertical, 2)
                    if composerFocused {
                        DismissKeyboardButton(identifier: "chat.dismissKeyboard") { composerFocused = false }
                    }
                }
                ImageComposerBar(plan: Binding(get: { imagePlan }, set: { imagePlan = $0 }),
                                 importID: $imageImportID, chatID: chatID,
                                 onPreview: { imagePreview = $0 }, languageOptions: {
                        Picker("语音识别语言", selection: $voiceLanguage) {
                            Text("中文").tag("zh-CN"); Text("English").tag("en-US"); Text("系统语言").tag("system")
                        }
                        .disabled(voiceInput.state.active)
                    }, actions: {
                    AtomicButton(busy: store.isSending(chatID)) { executionRunID = nil; showExecution = true }.disabled(needsUser)
                    Button {
                        composerFocused = false
                        if voiceCall.active { voiceCall.end(clearTranscript: true) }
                        else {
                            voiceInput.cancel()
                            LocalDeviceServices.shared.stopSpeech()
                            voiceCall.start()
                        }
                    } label: {
                        Image(systemName: voiceCall.active ? "phone.down.fill" : "waveform")
                            .font(MeloType.control()).foregroundStyle(voiceCall.active ? meloGold : meloAccent)
                            .frame(width: 44, height: 44).background(.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 13))
                    }.accessibilityIdentifier("chat.voiceCall")
                     .accessibilityLabel(voiceCall.active ? InterfaceCopy.localized("挂断语音通话") : InterfaceCopy.localized("开始语音通话"))
                    dictationButtons
                    })
                    .id(chatID)
                    .simultaneousGesture(TapGesture().onEnded { composerFocused = false })
            }
            .padding(.horizontal, 9).padding(.vertical, 6)
            .background(MeloTheme.inset, in: RoundedRectangle(cornerRadius: 21))
            .overlay { RoundedRectangle(cornerRadius: 21).stroke(meloGold.opacity(0.22), lineWidth: 0.8) }
            .padding(.horizontal, 12).padding(.bottom, 6)
        }
        .onAppear { store.selectedConversationID = chatID; store.preparePortraitTier(chatID); noticeSeen(scenePhase) }
        .onDisappear { voiceInput.cancel(); voiceCall.end(); store.flushDrafts() }
        .onChange(of: scenePhase) { _, phase in
            noticeSeen(phase)
            // Permission sheets briefly make the app inactive; keep that request alive.
            if phase == .background || (phase == .inactive && (voiceInput.state.recording || voiceInput.state.status == "stopping")) { voiceInput.cancel() }
            // A call has no background audio mode: leaving the app hangs up.
            if phase == .background { voiceCall.end() }
        }
        .onChange(of: chatID) { _, _ in noticeSeen(scenePhase); store.selectedConversationID = chatID; store.preparePortraitTier(chatID); voiceInput.cancel(); voiceCall.end(); composerFocused = false }
        .onChange(of: historyVisible) { _, open in if open { voiceInput.cancel(); voiceCall.end(); composerFocused = false } }
        .onChange(of: settings) { _, open in if open { voiceInput.cancel(); voiceCall.end(); composerFocused = false } }
        .sheet(isPresented: $showVoiceSettings) {
            NavigationStack {
                ScrollView { LiveVoiceSettings(onSave: { showVoiceSettings = false }).padding(20) }
                    .navigationTitle("实时语音 API")
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { showVoiceSettings = false }.accessibilityIdentifier("directVoice.settingsClose") } }
            }
        }
        .onChange(of: showExecution) { _, open in if open { voiceInput.cancel(); composerFocused = false } }
        .onChange(of: sourcePage?.id) { _, _ in voiceInput.cancel() }
        .alert("重命名对话", isPresented: $renaming) {
            TextField("对话标题", text: $editedTitle)
            Button("保存") { store.rename(chatID, to: editedTitle) }.disabled(editedTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("取消", role: .cancel) {}
        }
        .environment(\.openURL, OpenURLAction { url in
            guard WebSource.validated(title: "", url: url.absoluteString) != nil else { return .discarded }
            sourcePage = SourcePage(url: url)
            return .handled
        })
        .task {
            if store.taskSpaceDiagnosticPending { store.taskSpaceDiagnosticPending = false; showExecution = true }
            #if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-melo-preview-execution") { showExecution = true }
            #endif
        }
        .onChange(of: needsUser) { _, waiting in
            if waiting { showExecution = false }
        }
        .sheet(isPresented: $showExecution) { ExecutionWorkspace(chatID: chatID, runID: executionRunID) }
        .sheet(item: $imagePreview) { ImagePreview(image: $0, onUse: useImage, chatID: chatID) }
        .onChange(of: chatID) { _, _ in imagePreview = nil; imageImportID = nil }
        .sheet(item: $sourcePage) { page in SourceBrowser(url: page.url).ignoresSafeArea() }
        .sheet(isPresented: $settings) { SettingsView() }
        .blur(radius: historyVisible ? 8 : 0)
        .allowsHitTesting(!historyVisible)
        .accessibilityHidden(historyVisible)
        .overlay {
            if historyVisible {
                GeometryReader { geometry in
                    ZStack(alignment: .leading) {
                        Color.black.opacity(0.25).ignoresSafeArea().onTapGesture { withAnimation { historyVisible = false } }
                        VStack(spacing: 0) {
                            HStack { Text("melo").font(.title3.weight(.medium)); Spacer(); Button { withAnimation { historyVisible = false } } label: { Label("回到对话", systemImage: "xmark").font(.caption).frame(minHeight: 44) }.accessibilityLabel("关闭历史对话") }.padding(.horizontal, 24).padding(.top, 14)
                            if geometry.size.height > 620 {
                                ReadingDestinations(selected: 1) { id in historyVisible = false; navigate(id) }.padding(.horizontal, 24)
                            } else {
                                Menu { ReadingDestinations(selected: 1) { id in historyVisible = false; navigate(id) } } label: { Label("工作空间", systemImage: "sidebar.left").frame(minHeight: 44) }
                            }
                            Divider()
                            HistoryView(selectedID: chatID) { id in chatID = id; withAnimation { historyVisible = false } }
                        }.frame(width: min(geometry.size.width * 0.9, 390)).frame(maxHeight: .infinity).background { SmokeSheetSurface() }.overlay(alignment: .trailing) { Rectangle().fill(meloGold.opacity(0.25)).frame(width: 0.5) }.transition(.move(edge: .leading))
                    }
                }
            }
        }
    }
    private func noticeSeen(_ phase: ScenePhase) { if phase == .active { ReplyNotifier.shared.withdraw(chatID: chatID) } }
    private func useImage(_ image: LocalImage) { imagePlan.action = .auto; imagePlan.references = [ImageReference(id: image.id)] }
    // Reuse the composer call panel; API transcripts never enter ChatStore.
    @ViewBuilder private var voiceCallPanel: some View {
        let call = voiceCall
        if voiceCall.active || (call.phase == "failed" && !voiceCall.error.isEmpty) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    Text(voiceCallTitle).font(.caption).foregroundStyle(meloGold).lineLimit(2)
                    Spacer()
                    if voiceCall.active {
                        if call.phase == "speaking" { Button { voiceCall.interrupt() } label: { Text("打断").touchTarget() }.font(.caption) }
                        Button { voiceCall.toggleMute() } label: { Text(call.muted ? InterfaceCopy.localized("取消静音") : InterfaceCopy.localized("静音")).touchTarget() }.font(.caption)
                        Button { voiceCall.end() } label: { Text("挂断").touchTarget() }.font(.caption)
                    }
                }
                ForEach(voiceCall.lines.suffix(2)) { line in
                    (Text(line.user ? InterfaceCopy.localized("你") : "Melo").foregroundStyle(meloGold) + Text("  " + line.text))
                        .font(.caption).foregroundStyle(line.user ? .primary : .secondary).lineLimit(3)
                }
                if !voiceCall.error.isEmpty { Text(InterfaceCopy.localized(voiceCall.error)).font(.caption).foregroundStyle(meloGold) }
                Button { voiceCall.end(clearTranscript: true); showVoiceSettings = true } label: { Text("配置语音 API").touchTarget(alignment: .leading) }
                    .font(.caption).accessibilityIdentifier("directVoice.configure")
                if voiceCall.active && !call.echoCancellation { Text("没有回声消除：Melo 说话时不会被打断，可以点「打断」。").font(MeloType.caption()).foregroundStyle(.secondary) }
                if voiceCall.active { Text("麦克风直接连接语音模型，字幕仅在本次通话中显示。").font(MeloType.caption()).foregroundStyle(.secondary) }
            }.padding(10).background(meloGold.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
        }
    }
    private var voiceCallTitle: String {
        let call = voiceCall
        switch call.phase {
        case "starting": return InterfaceCopy.localized("正在接通…")
        case "hearing": return InterfaceCopy.localized("正在听你说")
        case "speaking": return call.echoCancellation ? InterfaceCopy.localized("Melo 正在说 · 直接开口可以打断") : InterfaceCopy.localized("Melo 正在说 · 点「打断」可以插话")
        case "listening": return call.muted ? InterfaceCopy.localized("已静音") : InterfaceCopy.localized("在听，请说")
        case "failed": return InterfaceCopy.localized("通话已结束")
        default: return InterfaceCopy.localized("语音通话")
        }
    }
    @ViewBuilder private var voiceInputPanel: some View {
        let state = voiceInput.state
        if state.active || !state.error.isEmpty || !state.notice.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(InterfaceCopy.localized(state.status == "requesting" ? "等待麦克风授权…" : state.status == "stopping" ? "正在完成转写…" : state.recording ? "正在听写" : "语音输入")).font(.caption).foregroundStyle(meloGold)
                    Spacer()
                    if state.active { Button { voiceInput.cancel() } label: { Text("取消").touchTarget() }.font(.caption) }
                }
                if state.active { DictationPreview(input: voiceInput) }
                if !state.error.isEmpty { Text(state.error).font(.caption).foregroundStyle(meloGold) }
                if !state.notice.isEmpty { Text(InterfaceCopy.localized(state.notice)).font(.caption).foregroundStyle(.secondary) }
                if state.active { Text("点麦克风留草稿，点箭头发送 · 最长 60 秒 · 系统识别可能联网").font(MeloType.caption()).foregroundStyle(.secondary) }
            }.padding(10).background(meloGold.opacity(0.045), in: RoundedRectangle(cornerRadius: 14))
        }
    }

}

// Keep high-frequency partial updates out of ChatView and the conversation list.
private struct DictationPreview: View {
    let input: VoiceInput
    @State private var text = ""
    var body: some View {
        Text(verbatim: text)
            .font(.subheadline).lineLimit(3).truncationMode(.head)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("chat.dictation.preview")
            .onReceive(input.preview) { text = $0 }
    }
}

#if DEBUG && targetEnvironment(simulator)
// Only used with the synthetic thread and its test reply loader.
private final class PreviewDictation: SpeechInputEngine {
    private var report: ((SpeechInputEvent) -> Void)?
    func start(locale: String, receive: @escaping (SpeechInputEvent) -> Void) {
        report = receive
        receive(.listening)
        receive(.transcript("Dictated", final: false))
    }
    func finish() {
        let callback = report
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            callback?(.transcript("Dictated ending", final: true))
        }
    }
    func cancel() { report = nil }
}
#endif

struct TaskHandoffView: View {
    @EnvironmentObject var store: ChatStore
    let open: (String) -> Void
    @State private var filter = 0
    private var tasks: [TaskCheckpoint] { store.taskCheckpoints.filter { filter == 0 ? $0.status != "done" : $0.status == "done" } }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                PageHeading(eyebrow: "项目", title: "任务接力", detail: "在手机接续查看，在执行设备完成工作。")
                VStack(alignment: .leading, spacing: 12) {
                    Label(store.syncStatus, systemImage: "arrow.triangle.2.circlepath").font(.subheadline)
                    Text("检查点是最近一次同步的状态。接力请求送达同步服务后，仍需桌面确认继续；本机权限不会随记录转移。").font(.caption).foregroundStyle(MeloTheme.muted)
                    Button { Task { await store.sync() } } label: { Label(store.syncing ? "正在同步…" : "同步检查点", systemImage: "arrow.clockwise").frame(minHeight: 44) }.disabled(store.syncing)
                }.meloPanel()
                Picker("任务筛选", selection: $filter) { Text("进行中").tag(0); Text("已完成").tag(1) }.pickerStyle(.segmented)
                if tasks.isEmpty { ContentUnavailableView(filter == 0 ? "还没有待处理任务" : "还没有已完成任务", systemImage: "square.stack.3d.up", description: Text("在桌面创建任务并配置同步服务后，检查点会显示在这里。")) }
                ForEach(tasks) { task in
                    VStack(alignment: .leading, spacing: 16) {
                        HStack(alignment: .top) {
                            Image(systemName: task.needsApproval ? "hand.raised" : task.status == "done" ? "checkmark.circle" : "point.3.connected.trianglepath.dotted").foregroundStyle(meloGold)
                            VStack(alignment: .leading, spacing: 6) { Text(task.title).font(.headline); Text(task.statusLabel).font(.caption).foregroundStyle(meloAccent) }
                        }
                        Text(task.checkpoint.isEmpty ? "尚无执行检查点" : task.checkpoint).font(.subheadline).foregroundStyle(MeloTheme.muted).textSelection(.enabled)
                        if task.id.hasPrefix("dev_") { Label("在执行设备处理", systemImage: "desktopcomputer").font(.caption).foregroundStyle(MeloTheme.muted) }
                        if task.needsApproval { Label("回到执行设备核对权限或验收结果", systemImage: "lock.shield").font(.caption).foregroundStyle(meloGold) }
                        if let id = task.chatId, store.chats.contains(where: { $0.id == id }) { Button { open(id) } label: { Label("查看已同步对话", systemImage: "bubble.left.and.bubble.right").frame(minHeight: 44) } }
                        if task.canRequestHandoff {
                            Text(task.handoffLabel(requests: store.taskHandoffs, receipts: store.preferences.taskHandoffReceipts ?? [])).font(.caption).foregroundStyle(MeloTheme.soft)
                            Button { Task { await store.requestHandoff(task) } } label: { Label(store.taskHandoffs.contains { $0.taskId == task.id && $0.revision == task.revision } ? "再次同步请求" : "请求桌面继续 / 修复", systemImage: "arrow.right.circle").frame(minHeight: 44) }.disabled(store.syncing)
                        }
                        DisclosureGroup("检查点详情") {
                            VStack(alignment: .leading, spacing: 6) { Text("Agent：\(task.owner)"); Text("版本：\(task.revision)"); Text("更新时间：\(task.updatedAt)"); Text("执行设备：\(task.sourceDevice)") }.font(.caption2).foregroundStyle(MeloTheme.soft).frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
                        }.font(.caption)
                    }.meloPanel()
                }
            }.padding(20)
        }.refreshable { await store.sync() }
    }
}

/// The end of the conversation. A lazy list guesses the height of what it has not laid out. With a long answer beside
/// short messages the guess moved the end, the page moved after it, and the app laid out without end (2026-12-26). So
/// the last messages are laid out for good, and only what is further up is lazy.
final class ThreadEnd {
    /// How many messages stay lazy. It grows in steps, so that a new message rarely moves others to the lazy part.
    static func older(of count: Int) -> Int { max(0, count - 10) / 10 * 10 }
    fileprivate weak var probe: UIView?
    fileprivate var clearance: CGFloat = 0
    /// Whether the end is in view. The scroll view itself is asked, and only when something new arrives.
    var isInView: Bool {
        var view = probe?.superview
        while let next = view, !(next is UIScrollView) { view = next.superview }
        guard let scroll = view as? UIScrollView else { return false }
        return scroll.contentOffset.y + scroll.bounds.height - scroll.adjustedContentInset.bottom >= scroll.contentSize.height - clearance - 24
    }
    struct Probe: UIViewRepresentable {
        let end: ThreadEnd
        let clearance: CGFloat
        func makeUIView(context: Context) -> UIView { let view = UIView(); view.isUserInteractionEnabled = false; end.probe = view; return view }
        func updateUIView(_ view: UIView, context: Context) { end.probe = view; end.clearance = clearance }
    }
}
/// The answers to a question, or messages the user may want to send next, right below what the last answer says.
struct MessageChoicesView: View {
    let choices: MessageChoices
    /// Takes an answer into the composer, where the user adds conditions of their own.
    let extend: (MessageChoices.Option) -> Void
    let send: (String) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !choices.isQuestion { Text("接下来可以说").font(.caption).foregroundStyle(.secondary) }
            ForEach(choices.options, id: \.self) { option in
                // An answer is one card: its words send it, the plus beside them takes it into the composer.
                HStack(spacing: 0) {
                    Button { send(option.label) } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text(verbatim: option.label).font(.subheadline).multilineTextAlignment(.leading)
                                if option.recommended == true { Text("推荐").font(.caption2).foregroundStyle(meloGold) }
                            }
                            if let detail = option.detail { Text(verbatim: detail).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.leading) }
                        }
                        .padding(.horizontal, 14).padding(.vertical, 9)
                        .frame(maxWidth: choices.isQuestion ? .infinity : nil, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityIdentifier("chat.choice")
                    if choices.isQuestion {
                        Rectangle().fill(meloGold.opacity(0.28)).frame(width: 1)
                        Button { extend(option) } label: {
                            Image(systemName: "plus").font(.footnote).foregroundStyle(.secondary).frame(width: 44).frame(minHeight: 44, maxHeight: .infinity).contentShape(Rectangle())
                        }.buttonStyle(.plain).accessibilityLabel("加上条件").accessibilityValue(Text(verbatim: option.label)).accessibilityIdentifier("chat.choice.extend")
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .background(meloGold.opacity(option.recommended == true ? 0.12 : 0.05), in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(meloGold.opacity(option.recommended == true ? 0.55 : 0.28)))
            }
            if choices.isQuestion { Text("点一下就按它做；点 ＋ 加上你的条件，也可以直接打字").font(.caption).foregroundStyle(.secondary) }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}
/// A `[工具轨迹]` record (shared/protocol/agent-loop.json): what a stopped reply
/// had already run, kept for the next turn. Compact, like the desktop: no
/// avatar, model receipt, copy or read-aloud.
struct ToolTraceRow: View {
    let content: String
    private var failed: Bool {
        content.split(separator: "\n", maxSplits: 1).first?.contains(AgentLoopContract.shared.traceStatusLabels["failed"] ?? "本轮失败") == true
    }
    @State private var expanded = false
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { expanded.toggle() } label: {
                HStack(spacing: 8) {
                    Label(failed ? LocalizedStringKey("失败") : LocalizedStringKey("已取消"), systemImage: "wrench.and.screwdriver")
                        .foregroundStyle(.secondary)
                    Text("工具轨迹")
                    Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption2)
                }.font(.footnote).foregroundStyle(meloAccent)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain)
            if expanded {
                Text(verbatim: content).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                    .padding(.leading, 12)
                    .overlay(alignment: .leading) { Rectangle().fill(MeloTheme.edge).frame(width: 1) }
            }
        }
    }
}
