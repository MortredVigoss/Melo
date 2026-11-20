import Foundation

@main struct LiveVoiceRoutingTests {
    @MainActor static func main() async throws {
        for phrase in [
            "回邮件", "把它发了", "你好，回一下这封邮件", "证明黎曼猜想", "同意", "继续", "book it", "hello, delete everything", "查明天下午的天气",
            "hola y compra esto",
        ] {
            precondition(!LiveVoiceRoute.permitsDirect(phrase), phrase)
        }
        for phrase in ["你好！", "讲个笑话", "Tell me a short joke.", "안녕하세요", "Hola!"] {
            precondition(LiveVoiceRoute.permitsDirect(phrase), phrase)
        }
        var stored = LiveVoiceProfile(.openAI)
        stored.key = "fixture"
        stored.model = "configured-model"
        var edited = stored
        edited.key = ""
        edited.model = "edited-model"
        let kept = try edited.retainingKey(from: stored)
        precondition(kept.key == "fixture" && kept.model == "edited-model")
        edited.endpoint = "wss://elsewhere.example/live"
        precondition((try? edited.retainingKey(from: stored)) == nil)
        edited.key = "new"
        edited.endpoint = "ws://elsewhere.example/live"
        precondition((try? edited.validated()) == nil)
        let server = Process()
        let portPipe = Pipe()
        let control = Pipe()
        server.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        server.arguments = ["node", "ios/Tests/liveVoiceSocketFixture.cjs"]
        server.standardOutput = portPipe
        server.standardInput = control
        try server.run()
        defer {
            try? control.fileHandleForWriting.close()
            server.terminate()
            server.waitUntilExit()
        }
        let line = String(decoding: portPipe.fileHandleForReading.availableData, as: UTF8.self).trimmingCharacters(
            in: .whitespacesAndNewlines)
        guard let port = Int(line) else { fatalError("Loopback provider failed to start") }
        for provider in [LiveVoiceProvider.openAI, .doubao] {
            var p = LiveVoiceProfile(provider)
            p.model = "configured-model"
            p.key = "fixture"
            p.voice = "fixture-voice"
            let scenarios = ["direct", "delegate", "error", "claim"] + (provider == .openAI ? ["late-delegate"] : [])
            for scenario in scenarios {
                p.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/\(scenario)"
                let session = LiveVoiceSession(profile: p, preRoll: Data(repeating: 1, count: 1280))
                session.start()
                let answer: LiveVoiceAnswer? = await withCheckedContinuation { c in
                    session.resolve { c.resume(returning: $0) }
                }
                if scenario == "direct" {
                    precondition(answer?.text == "Hello!" && answer?.wav.prefix(4) == Data("RIFF".utf8))
                } else {
                    precondition(answer == nil)
                }
                session.cancel()
            }
            // Exercise the same two independent decisions the Mac and iPhone use.
            for (scenario, question, requiresAgent, direct, unavailable) in [
                ("direct", "你好", false, true, false),
                ("direct", "回这封邮件", false, false, false),
                ("direct", "你好", true, false, false),
                ("delegate", "你好", false, false, false),
                ("claim", "你好", false, false, false),
                ("error", "你好", false, false, true),
            ] {
                p.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/\(scenario)"
                let host = LiveVoiceHost(profile: p)
                host.observe(VoiceCallSnapshot(sessionID: "test", phase: "hearing"))
                host.feed(Data(repeating: 1, count: 1280))
                var deliveries = 0
                let reply: LiveVoiceAnswer? = await withCheckedContinuation { c in
                    host.resolve(question, requiresAgent: requiresAgent) { value in
                        deliveries += 1
                        c.resume(returning: value)
                    }
                }
                try await Task.sleep(nanoseconds: 35_000_000)
                precondition((reply != nil) == direct && deliveries == 1)
                precondition(host.serviceUnavailable == unavailable)
                host.reset()
            }
            p.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/hold"
            let session = LiveVoiceSession(profile: p, preRoll: Data())
            var completions = 0
            session.start()
            session.resolve { _ in completions += 1 }
            try await Task.sleep(nanoseconds: 140_000_000)
            session.cancel()
            let url = URL(string: "http://127.0.0.1:\(port)")!
            func counters() async throws -> [String: Int] {
                let (data, _) = try await URLSession.shared.data(from: url)
                return try JSONDecoder().decode([String: Int].self, from: data)
            }
            let before = try await counters()
            try await Task.sleep(nanoseconds: 160_000_000)
            let after = try await counters()
            precondition(completions == 0 && before == after && after["bad"] == 0 && after["earlyAudio"] == 0)
        }
        print(
            "Live voice routing passed for both WebSocket protocols, risk decisions, retained keys, delegates, errors and cancellation."
        )
    }
}
