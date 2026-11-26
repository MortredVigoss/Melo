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
        for query in ["what is evaporation","why is the sky blue","how does a compass work", "2加3等于几", "一加一等于几", "2.5 times 4", "把 hello 翻成中文", "translate good morning into Spanish","法国的首都是哪里"] {
            precondition(LiveVoiceRoute.permitsDirect(query),query)
        }
        for query in ["回邮件", "把刚才那句翻译成英语","解释一下我的胸痛","what is my insulin dose","how does a mortgage work","比较两种方案","把 hello 翻成中文然后转发","what is the price today","在上文里找天气","按那场演唱会的地点查天气"] {
            precondition(!LiveVoiceRoute.permitsDirect(query) && LiveVoiceWeatherQuery.parse(query) == nil,query)
        }
        for (question,city,day) in [
            ("帮我查墨尔本明天天气怎么样","墨尔本",LiveVoiceWeatherQuery.Day.tomorrow),
            ("墨尔本后天会下雨吗","墨尔本",.dayAfter), ("查明天的天气",nil,.tomorrow),
            ("what is the weather in New York tomorrow?","new york",.tomorrow),
            ("weather in Paris right now","paris",.now), ("will it rain today?",nil,.today)
        ] {
            let value = LiveVoiceWeatherQuery.parse(question)
            precondition(value != nil && value?.city == city && value?.day == day,question)
        }
        let melbourne = LiveVoiceWeatherQuery(city:"墨尔本",day:.tomorrow,chinese:true)
        let fixed = ISO8601DateFormatter().date(from:"2026-11-25T15:00:00Z")! // already Nov 26 in Melbourne
        let place = #"{"name":"墨尔本","latitude":-37.8,"longitude":144.9,"country":"澳大利亚","population":5300000}"#
        let geocode = #"{"results":["# + place + "]}"
        let daily = #"{"timezone":"Australia/Melbourne","daily":{"time":["2026-11-27"],"temperature_2m_min":[11.0],"temperature_2m_max":[21],"precipitation_probability_max":[65],"weather_code":[80]}}"#
        var urls = [URL]()
        let report = try await LiveVoiceWeather.report(melbourne,fetch:{ url in
            urls.append(url); return Data((urls.count == 1 ? geocode : daily).utf8)
        },now:fixed)
        precondition(urls.map(\.host) == ["geocoding-api.open-meteo.com","api.open-meteo.com"])
        precondition(report.contains("2026-11-27") && report.contains("阵雨") && report.contains("65%"))
        for payload in [daily.replacingOccurrences(of:"2026-11-27",with:"2026-11-26"), daily.replacingOccurrences(of:"[65]",with:"[null]"), daily.replacingOccurrences(of:"[21]",with:"[1e100]")] {
            let invalid = try? await LiveVoiceWeather.report(melbourne,fetch:{ url in Data((url.host!.hasPrefix("geo") ? geocode : payload).utf8) },now:fixed)
            precondition(invalid == nil)
        }
        let nowQuery = LiveVoiceWeatherQuery(city:"墨尔本",day:.now,chinese:true)
        let current = #""current":{"time":"2026-11-26T02:00","temperature_2m":13,"precipitation":0.2,"weather_code":61},"#
        let withCurrent = "{" + current + daily.dropFirst()
        for (payload,expected) in [(withCurrent,true),(withCurrent.replacingOccurrences(of:"T02:00",with:"T00:00"),false)] {
            let observed = try? await LiveVoiceWeather.report(nowQuery,fetch:{ url in
                Data((url.host!.hasPrefix("geo") ? geocode : payload).utf8)
            },now:fixed)
            precondition((observed?.contains("当前气温 13") == true) == expected)
        }
        var permissionChecks = 0
        var privateReads = 0
        let revoked = try? await LiveVoiceWeather.report(melbourne,fetch:{ _ in
            privateReads += 1
            return Data(geocode.utf8)
        },now:fixed,allowed:{ permissionChecks += 1; return permissionChecks == 1 })
        precondition(revoked == nil && privateReads == 1)
        for text in [report.replacingOccurrences(of:"阵雨",with:"晴"), report.replacingOccurrences(of:"最低 11、最高 21",with:"最低 21、最高 11")] {
            precondition(!LiveVoiceWire.matchesBulletin(text,bulletin:report,provider:.openAI))
        }
        var hits = 0
        let ambiguous = try? await LiveVoiceWeather.report(melbourne,fetch:{ _ in
            hits += 1; return Data(("{\"results\":[" + place + "," + place + "]}").utf8)
        },now:fixed)
        precondition(ambiguous == nil && hits == 1)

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
                    precondition(answer?.text == "Hello!" && answer?.wav?.prefix(4) == Data("RIFF".utf8))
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
            for scenario in ["weather","failure","denied","approval","wrongweather","weatherveto","originalveto","cancel","revoked"] {
                p.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/\(scenario)"
                var reads = 0
                var allowed = scenario != "denied"
                let host = LiveVoiceHost(profile:p,fetchWeather:{ request in
                    reads += 1
                    precondition(request.city == "墨尔本" && request.day == .tomorrow)
                    if scenario == "failure" { throw LiveVoiceWeather.Failure.noForecast }
                    if scenario == "cancel" { try await Task.sleep(nanoseconds:1_000_000_000) }
                    if scenario == "revoked" { allowed = false }
                    return report
                })
                host.canReadWeather = { allowed }
                func speak(_ words:String) async -> LiveVoiceAnswer? {
                    host.observe(VoiceCallSnapshot(sessionID:"w",phase:"hearing"))
                    host.feed(Data(repeating:1,count:1280))
                    host.observe(VoiceCallSnapshot(sessionID:"w",phase:"listening"))
                    return await withCheckedContinuation { c in host.resolve(words,requiresAgent:scenario == "approval") { c.resume(returning:$0) } }
                }
                if scenario == "weather" {
                    let ask = await speak("明天天气怎么样")
                    precondition(ask?.text.contains("城市") == true && reads == 0)
                    host.reset(preserveCityQuestion:true)
                    let reply = await speak("我在墨尔本")
                    precondition(reply?.text == report && reads == 1 && reply?.wav?.prefix(4) == Data("RIFF".utf8))
                } else if scenario == "wrongweather" {
                    let answer = await speak("墨尔本明天天气")
                    precondition(answer?.text == report && answer?.source == .speech(voice:nil,language:"zh-CN") && reads == 1)
                } else if scenario == "cancel" {
                    var calls = 0
                    host.resolve("墨尔本明天天气",requiresAgent:false) { _ in calls += 1 }
                    try await Task.sleep(nanoseconds:40_000_000)
                    host.reset()
                    try await Task.sleep(nanoseconds:60_000_000)
                    precondition(reads == 1 && calls == 0)
                } else {
                    let reply = await speak("墨尔本明天天气")
                    precondition(reply == nil && reads == (["approval","denied"].contains(scenario) ? 0 : 1),scenario)
                }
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
