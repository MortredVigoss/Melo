import Foundation
import AppKit
import SwiftUI

/// The existing composer call owns one direct voice session. Transcripts are
/// display-only; no system recognizer, Agent turn, or text-to-speech fallback.
@MainActor final class VoiceCallBridge {
    private let call = DirectVoiceController()
    private var sessionID = ""
    private var settingsWindow: NSWindow?
    private let send: (String) -> Void

    init(send: @escaping (String) -> Void) { self.send = send }
    var active: Bool { call.active }

    func showSettings(language: String?) {
        end()
        let selected = InterfaceLanguage.resolve(language)
        let title = InterfaceCopy.localized("实时语音 API", language: selected.rawValue)
        if let window = settingsWindow, window.isVisible, window.title == title { window.makeKeyAndOrderFront(nil); return }
        settingsWindow?.close()
        let content = ScrollView { LiveVoiceSettings().padding(20) }
            .frame(minWidth: 450, minHeight: 340)
            .environment(\.locale, Locale(identifier: selected.localeID))
        let window = NSWindow(contentViewController: NSHostingController(rootView: content))
        window.title = title
        window.isReleasedWhenClosed = false
        window.center(); window.makeKeyAndOrderFront(nil)
        settingsWindow = window
    }

    func handle(_ payload: [String: Any], action: String) {
        if action == "callStart" {
            end()
            guard let id = payload["sessionID"] as? String, !id.isEmpty else { return }
            sessionID = id
            guard payload["direct"] as? Bool == true else {
                emit(id, ["type": "state", "phase": "failed", "error": InterfaceCopy.localized("当前安装的 Melo 还不支持语音通话，更新 Melo 后再试。")])
                return
            }
            let language = InterfaceLanguage.resolve(payload["language"] as? String).rawValue
            call.onChange = { [weak self] in
                guard let self, self.sessionID == id else { return }
                self.emit(id, ["type": "state", "phase": self.call.phase, "muted": self.call.muted,
                               "echoCancellation": self.call.echoCancellation,
                               "error": InterfaceCopy.localized(self.call.error, language: language),
                               "lines": self.call.lines.suffix(6).map { ["user": $0.user, "text": $0.text] as [String: Any] }])
            }
            call.start()
            return
        }
        guard payload["sessionID"] as? String == sessionID else { return }
        switch action {
        case "callEnd": end()
        case "callMute":
            if let muted = payload["muted"] as? Bool, muted != call.muted { call.toggleMute() }
        case "callInterrupt": call.interrupt()
        default: break
        }
    }

    /// Navigation, hang-up and app exit release the microphone and WebSocket.
    func end() {
        call.end(clearTranscript: true)
        call.onChange = nil
        sessionID = ""
    }

    private func emit(_ id: String, _ fields: [String: Any]) {
        var payload = fields
        payload["sessionID"] = id
        guard let data = try? JSONSerialization.data(withJSONObject: payload), let json = String(data: data, encoding: .utf8) else { return }
        send(json)
    }
}
