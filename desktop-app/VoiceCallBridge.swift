import Foundation
import AppKit
import SwiftUI

/// Live voice call for the desktop page (plan A, 2026-11-16,
/// docs/realtime-voice-plan-20261116.md). The page runs the conversation —
/// sending, supplements, synthesis in the Agent's voice — and this bridge owns
/// the call engine shared with the iPhone (ios/Melo/VoiceCall.swift and
/// SystemVoiceCallAudio.swift). Every event goes back to the page as a
/// `melo-voice-call` CustomEvent carrying the session id; messages for any
/// other session are ignored. One call at a time.
@MainActor final class VoiceCallBridge: NSObject, NSWindowDelegate {
    private var directWindow: NSWindow?
    private let directCall = DirectVoiceController()
    private var call: VoiceCall?
    private var sessionID = ""
    private var live: LiveVoiceHost?
    private var answer: LiveVoiceAnswer?
    private var busyTurn: String?
    private var backendBusy = false
    private var weatherAccess = false
    private var approvalPending = false
    private var settingsWindow: NSWindow?

    func showSettings(language: String?) {
        let selected = InterfaceLanguage.resolve(language)
        let title = InterfaceCopy.localized("实时语音 API", language:selected.rawValue)
        if let window = settingsWindow, window.isVisible, window.title == title { window.makeKeyAndOrderFront(nil); return }
        settingsWindow?.close()
        let content = ScrollView { LiveVoiceSettings().padding(20) }
            .frame(minWidth:450, minHeight:340)
            .environment(\.locale, Locale(identifier:selected.localeID))
        let window = NSWindow(contentViewController:NSHostingController(rootView:content))
        window.title = title
        window.isReleasedWhenClosed = false
        window.center(); window.makeKeyAndOrderFront(nil)
        settingsWindow = window
    }
    private let send: (String) -> Void

    init(send: @escaping (String) -> Void) { self.send = send; super.init() }

    var active: Bool { call != nil || directCall.active }

    func handle(_ payload: [String: Any], action: String) {
        if action == "callOpen" { showDirect(language: payload["language"] as? String); return }
        if action == "callStart" { start(payload); return }
        guard let call, payload["sessionID"] as? String == sessionID else { return }
        switch action {
        case "callWeatherAccess":
            weatherAccess = payload["allowed"] as? Bool == true
            approvalPending = payload["approvalPending"] as? Bool == true
            live?.accessChanged()
        case "callBusy":
            let turn = payload["turn"] as? String
            let busy = payload["busy"] as? Bool == true
            guard busy || busyTurn == nil || turn == busyTurn else { return }
            busyTurn = busy ? turn : nil
            backendBusy = busy
            if backendBusy { live?.reset(preserveCityQuestion:payload["direct"] as? Bool == true) }
        case "callPlayDirect":
            guard let stored = answer, payload["id"] as? String == stored.id, !approvalPending, !stored.weather || weatherAccess else { answer = nil; return }
            answer = nil
            call.playDirect(stored, utterance:call.utteranceNumber, turn:payload["turn"] as? String)
        case "callEnd":
            end()
        case "callMark":
            if let turn = payload["turn"] as? String, let stage = payload["stage"] as? String,
               ["voiceTurn", "typedTurn", "firstText", "finalAnswer"].contains(stage) { call.mark(stage, turn: turn, utterance: payload["utterance"] as? Int) }
        case "callPlay":
            let id = payload["id"] as? String ?? ""
            guard !id.isEmpty, let base64 = payload["data"] as? String, let data = Data(base64Encoded: base64), !data.isEmpty else {
                emit(sessionID, ["type": "clipFailed", "id": id, "reason": "这句语音的数据无效"]); return
            }
            call.speak(VoiceCallClip(id: id, text: payload["text"] as? String ?? "",
                                     source: .audio(data, mimeType: payload["mimeType"] as? String ?? "audio/mpeg"), answerTurn: payload["answerTurn"] as? String))
        case "callSpeak":
            let id = payload["id"] as? String ?? "", text = payload["text"] as? String ?? ""
            guard !id.isEmpty, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                emit(sessionID, ["type": "clipFailed", "id": id, "reason": "没有要朗读的文字"]); return
            }
            call.speak(VoiceCallClip(id: id, text: text, source: .speech(voice: payload["voice"] as? String, language: payload["language"] as? String), answerTurn: payload["answerTurn"] as? String))
        case "callStopPlayback":
            call.stopSpeaking()
        case "callInterrupt":
            call.interrupt()
        case "callMute":
            call.setMuted(payload["muted"] as? Bool ?? false)
        case "callTiming":
            call.updateTiming(Self.timing(payload))
        default:
            break
        }
    }

    /// Hang up (page message, navigation, app exit). The final state still reaches the page.
    func end() {
        directCall.end()
        live?.reset(); live = nil; answer = nil; backendBusy = false; busyTurn = nil
        let ending = call
        ending?.end()
        if call === ending { call = nil }
    }

    private func showDirect(language: String?) {
        if let directWindow, directWindow.isVisible { directWindow.makeKeyAndOrderFront(nil); return }
        end()
        let selected = InterfaceLanguage.resolve(language)
        let view = DirectVoiceView(call: directCall, onClose: { [weak self] in self?.directWindow?.close() }).frame(minWidth: 370, idealWidth: 440, minHeight: 520, idealHeight: 640)
            .environment(\.locale, Locale(identifier: selected.localeID))
        let window = NSWindow(contentViewController: NSHostingController(rootView: view))
        window.title = InterfaceCopy.localized("实时语音", language: selected.rawValue)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center(); window.makeKeyAndOrderFront(nil)
        directWindow = window
    }

    func windowWillClose(_ notification: Notification) {
        if notification.object as? NSWindow === directWindow { directCall.end(clearTranscript: true) }
    }

    private func start(_ payload: [String: Any]) {
        end()
        guard let id = payload["sessionID"] as? String, !id.isEmpty else { return }
        let audio = SystemVoiceCallAudio()
        let live: LiveVoiceHost
        do { live = try LiveVoiceHost.configured() }
        catch { emit(id, ["type":"state","phase":"failed","error":error.localizedDescription]); return }
        weatherAccess = payload["weatherAllowed"] as? Bool == true
        approvalPending = payload["approvalPending"] as? Bool == true
        live.canReadWeather = { [weak self] in
            guard let self else { return false }
            return self.weatherAccess && !self.approvalPending && !self.backendBusy
        }
        self.live = live
        backendBusy = payload["busy"] as? Bool == true
        if live.enabled { audio.setCloudFeed { [weak live] data in live?.feed(data) } }
        let timing = Self.timing(payload)
        live.captureLimit = timing.utteranceLimit
        let call = VoiceCall(audio: audio, timing: timing)
        let stopWords = Set((payload["stopPhrases"] as? [String] ?? []).map { String(VoiceCallText.normalized($0)) })
        call.isStopPhrase = { stopWords.contains(String(VoiceCallText.normalized($0))) }
        call.onMetric = SystemVoiceCallAudio.recordTiming
        sessionID = id
        call.onUpdate = { [weak self, weak call] state in
            guard let self else { return }
            if !self.backendBusy { live.observe(state) }
            if !state.active { self.answer = nil; live.reset() }
            self.emit(id, ["type": "state", "phase": state.phase, "partial": state.partial, "muted": state.muted,
                           "echoCancellation": state.echoCancellation, "onDevice": state.onDeviceRecognition,
                           "error": state.error, "notice": state.noticeCode])
            if ["ended", "failed"].contains(state.phase), let call, self.call === call { self.call = nil }
        }
        call.onUtterance = { [weak self, weak call] text in
            guard let self, let call else { return }
            let number = call.utteranceNumber
            self.answer = nil
            live.resolve(text, requiresAgent:self.backendBusy || self.approvalPending || call.isStopPhrase(text)) { [weak self, weak call] direct in
                guard let self, let call, self.call === call, call.utteranceNumber == number, call.state.active else { return }
                self.answer = direct
                var event: [String:Any] = ["type":"utterance","text":text,"utteranceID":number]
                if live.serviceUnavailable { event["serviceUnavailable"] = true }
                if let direct { event["directAnswer"] = direct.text; event["directID"] = direct.id; event["weather"] = direct.weather }
                self.emit(id,event)
            }
        }
        call.onBargeIn = { [weak self] in self?.emit(id, ["type": "bargeIn"]) }
        call.onPlaybackIdle = { [weak self] in self?.emit(id, ["type": "playbackIdle"]) }
        call.onClipFinished = { [weak self] clip in self?.emit(id, ["type": "clipFinished", "id": clip]) }
        call.onClipFailed = { [weak self] clip, reason in self?.emit(id, ["type": "clipFailed", "id": clip, "reason": reason]) }
        self.call = call
        call.start(id: id, locale: payload["language"] as? String ?? "system")
    }

    private static func timing(_ payload: [String: Any]) -> VoiceCallTiming {
        func number(_ key: String) -> Double? { (payload[key] as? NSNumber)?.doubleValue }
        return VoiceCallTiming(endpointMs: number("endpointMs"), bargeInMs: number("bargeInMs"), utteranceLimitMs: number("utteranceLimitMs"),
                               echoTailMs: number("echoTailMs"), echoSimilarity: number("echoSimilarity"))
    }

    private func emit(_ id: String, _ fields: [String: Any]) {
        var payload = fields
        payload["sessionID"] = id
        guard let data = try? JSONSerialization.data(withJSONObject: payload), let json = String(data: data, encoding: .utf8) else { return }
        send(json)
    }
}
