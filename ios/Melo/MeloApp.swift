import SwiftUI
import UserNotifications

@main struct MeloApp: App {
    init() {
        PhoneAgentPermissions.initializeAtLaunch()
        DeviceToolPolicy.initializeAtLaunch()
        IOSReplyBackground.discardPreviousRequests()
        // Set before launch ends, or the tap that started Melo is lost.
        UNUserNotificationCenter.current().delegate = ReplyNotifier.shared
    }

    @Environment(\.dynamicTypeSize) private var systemTextSize
    @AppStorage("melo.interfaceLanguage") private var interfaceLanguage = InterfaceLanguage.system.rawValue
    @AppStorage("melo.textSize") private var textSize = "system"
    private var effectiveTextSize: DynamicTypeSize { textSize == "large" ? max(systemTextSize,.xLarge) : textSize == "larger" ? max(systemTextSize,.xxxLarge) : systemTextSize }
    @StateObject private var store: ChatStore = {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("-melo-preview-device-approval") { return DeviceDataVerification.approvalStore() }
        if ProcessInfo.processInfo.arguments.contains("-melo-preview-team") { return TeamVerification.previewStore() }
        if ProcessInfo.processInfo.arguments.contains("-melo-preview-compact") { return TopicPreview.compact() }
        if ProcessInfo.processInfo.arguments.contains("-melo-preview-topics") { return TopicPreview.store() }
        #endif
        return ChatStore()
    }()
    @Environment(\.scenePhase) private var scenePhase
    @State private var opening = true
    @State private var workspaceAppeared = false
    @Environment(\.accessibilityReduceMotion) private var reducedMotion
    @AppStorage("melo.reduceMotion") private var workspaceReducedMotion = false

    private var showsOpening: Bool {
        opening && !reducedMotion && !workspaceReducedMotion && store.error == nil
                && store.pendingDeviceAction == nil && store.pendingCapabilityRequest == nil
    }
    private func closeOpening(_ fade: Bool) {
        withAnimation(fade ? .easeOut(duration: 0.45) : nil) { opening = false }
    }
    var body: some Scene {
        WindowGroup {
            ContentView(openedFromNotice: { closeOpening(false) })
                // ChatStore has already restored its local records when the workspace mounts.
                .onAppear { workspaceAppeared = true }
                .accessibilityHidden(showsOpening)
                .overlay {
                    if showsOpening {
                        ZStack {
                            MeloTheme.openingBackground
                            WorkspaceOpening(language: InterfaceLanguage.resolve(interfaceLanguage).rawValue,
                                             workspaceReady: workspaceAppeared, finish: closeOpening)
                        }.ignoresSafeArea().transition(.opacity)
                         .task(id: workspaceAppeared) {
                            // Recover from an unresponsive opening page only once there is a workspace to show.
                            guard workspaceAppeared else { return }
                            do { try await Task.sleep(for: .seconds(22)) } catch { return }
                            closeOpening(false)
                         }
                    }
                }
                .onChange(of: showsOpening, initial: true) { _, shown in if !shown { opening = false } }
                .environmentObject(store).environmentObject(store.account).preferredColorScheme(.dark)
                .environment(\.dynamicTypeSize,effectiveTextSize)
                .environment(\.locale, Locale(identifier: InterfaceLanguage.resolve(interfaceLanguage).localeID))
                .tint(meloAccent).foregroundStyle(MeloTheme.text)
                .task {
                    if scenePhase == .active { store.becameActive() }
                    RuntimeDiagnostics.journal.record("launch", requestActive: store.anySending)
                    #if DEBUG && targetEnvironment(simulator)
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-interactions") { InteractionVerification.run(); InteractionVerification.seed(store); InteractionVerification.seedReview(store) }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-sync-audit") { await SyncAuditVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-images") { await ImageWorkflowVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-preview-images") { ImageWorkflowVerification.seedPreview(store) }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-speech-playback") { await SpeechPlaybackVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-connections") { LocalSettingsVerification.connections(reopened: false) }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-connections-reopened") { LocalSettingsVerification.connections(reopened: true) }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-local-settings") { await LocalSettingsVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-local-files") { await LocalFileVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-conversation") { await ConversationVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-continuity-seed") { await ReplyBackgroundVerification.coldLaunch(resume: false) }
                    if ProcessInfo.processInfo.arguments.contains("-melo-continuity-resume") { await ReplyBackgroundVerification.coldLaunch(resume: true) }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-background") { await ReplyBackgroundVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-device-data") { await DeviceDataVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-team") { await TeamVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-parity") { await ParityVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-concurrency") { await ConcurrencyVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-media") { await MediaVerification.run() }
                    if ProcessInfo.processInfo.arguments.contains("-melo-preview-device-approval") { DeviceDataVerification.startApproval(store) }
                    #endif
                    #if DEBUG
                    if ProcessInfo.processInfo.arguments.contains("-melo-verify-search") {
                        await store.verifySearch()
                    }
                    #endif
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in store.leavingForeground() }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.willTerminateNotification)) { _ in RuntimeDiagnostics.journal.record("termination-callback", requestActive: store.anySending) }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in RuntimeDiagnostics.journal.record("memory-warning", requestActive: store.anySending) }
                .onChange(of: store.sendingChats.isEmpty) { _, idle in RuntimeDiagnostics.journal.record(idle ? "request-end" : "request-start", requestActive: !idle) }
                .onChange(of: scenePhase) { _, phase in
                    RuntimeDiagnostics.journal.record(phase == .background ? "background" : phase == .active ? "active" : "inactive", requestActive: store.anySending)
                    store.account.setApplicationActive(phase == .active)
                    if phase == .inactive { store.leavingForeground() }
                    if phase == .background { closeOpening(false); store.enteredBackground(); ReplyNotifier.shared.enteredBackground() }
                    if phase == .active {
                        store.becameActive()
                        // Keep account authorization and its settings view stable on return.
                        // Nobody asked for this sync: a failure stays in the sync status on the page.
                        if !store.account.busy { Task { await store.sync(reportErrors: false) } }
                    }
                }
        }
    }
}
