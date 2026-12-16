import Foundation

@main struct LiveVoiceRoutingTests {
    static let futureProtocol = #"""
    {"version":1,"transport":"websocket-json-pcm16","inputRate":24000,"outputRate":48000,
     "headers":{"X-Custom-Token":"{{apiKey}}","X-App-ID":"melo-fixture"},
     "start":{"hello":{"engine":"{{model}}"}},"append":{"packet":{"data":"{{audio}}"}},
     "mute":{"pause":true},"unmute":{"resume":true},
     "events":[{"kind":"ready","match":{"status.phase":"connected"}},
               {"kind":"audio","exists":"payload.chunks","path":"payload.chunks.*.pcm"},
               {"kind":"assistantText","exists":"payload.text","path":"payload.text"},
               {"kind":"error","exists":"failure"}]}
    """#

    static func checkExtensibleProfiles() throws {
        let metered = futureProtocol.replacingOccurrences(of: "{\"kind\":\"ready\"", with: "{\"kind\":\"usage\",\"exists\":\"bill\",\"meters\":{\"activeSeconds\":\"bill.active\"},\"cumulative\":true},{\"kind\":\"ready\"")
        let usageWire = try RealtimeVoiceProtocol(json:metered)
        let events = usageWire.events(["bill":["active":1.5]])
        guard case .usage(let quantities,let cumulative,_) = events.first else { fatalError("Usage event missing") }
        precondition(quantities["activeSeconds"]==1.5 && cumulative)
        precondition(usageWire.events(["bill":["active":-1]]).isEmpty)
        let legacy = Data(#"{"provider":"openAI","endpoint":"wss://voice.example/live","model":"old-model","voice":"","key":"old-secret"}"#.utf8)
        let old = try JSONDecoder().decode(LiveVoiceProfile.self, from: legacy)
        precondition(old.storageID == "openAI" && old.protocolJSON == nil)
        _ = try old.validated()
        var p = LiveVoiceProfile(.custom)
        p.endpoint = "wss://voice.example/stream"; p.model = "future-unknown/2030"; p.key = "secret"
        p.name = "My independent service"; p.protocolJSON = futureProtocol
        let validated = try p.validated()
        precondition(validated.model == p.model && validated.storageID != LiveVoiceProvider.custom.rawValue)
        let decoded = try JSONDecoder().decode(LiveVoiceProfile.self, from: JSONEncoder().encode(p))
        precondition(decoded == p)
        let wire = try p.wireProtocol()
        precondition(wire.inputRate == 24000 && wire.outputRate == 48000)
        var same = p; same.key = ""; same.model = "new-model"
        let retained = try same.retainingKey(from: p)
        precondition(retained.key == "secret")
        var other = same; other.connectionID = UUID().uuidString
        precondition((try? other.retainingKey(from: p)) == nil, "Distinct connections never inherit another slot's key")
        same.endpoint = "wss://elsewhere.example/stream"
        precondition((try? same.retainingKey(from: p)) == nil)
        same.endpoint = "wss://voice.example:444/stream"
        precondition((try? same.retainingKey(from: p)) == nil)
        for url in ["ws://voice.example/live", "https://voice.example/live", "wss://user:secret@voice.example/live", "wss://voice.example/live?key=secret"] {
            var bad = p; bad.endpoint = url; precondition((try? bad.validated()) == nil)
        }
        for invalid in [futureProtocol.replacingOccurrences(of:"24000",with:"24001"),
                        futureProtocol.replacingOccurrences(of:"48000",with:"96000"),
                        futureProtocol.replacingOccurrences(of:"websocket-json-pcm16",with:"binary-mp3"),
                        futureProtocol.replacingOccurrences(of:"{{audio}}",with:"{{unknown}}"),
                        futureProtocol.replacingOccurrences(of:"X-Custom-Token",with:"Host"),
                        futureProtocol.replacingOccurrences(of:"X-Custom-Token",with:"bad header"),
                        futureProtocol.replacingOccurrences(of:"status.phase",with:"status..phase"),
                        futureProtocol.replacingOccurrences(of:"\"kind\":\"ready\"",with:"\"kind\":\"unrecognized\"")] {
            precondition((try? RealtimeVoiceProtocol(json: invalid)) == nil)
        }
        p.model = "model\"{{apiKey}}"; p.key = "secret{{model}}"
        let start = try wire.message("start", profile:p)!
        precondition((start["hello"] as? [String:String])?["engine"] == p.model, "Substitution is data, never recursive")
        let request = try wire.request(p)
        precondition(request.value(forHTTPHeaderField:"X-Custom-Token") == p.key)
        let malformed = wire.events(["payload":["chunks":[["pcm":"bad"]]]])
        precondition(malformed.count == 1)
        guard case .failed? = malformed.first else { fatalError("Invalid PCM accepted") }
        for preset in RealtimeVoiceProtocol.presets { _ = try RealtimeVoiceProtocol(json: RealtimeVoiceProtocol.template(preset)) }
        p.protocolJSON = RealtimeVoiceProtocol.template("Gemini Live")
        p.key = "a+b&c=?"; p.model = "future-model"
        let gemini = try p.wireProtocol()
        let url = try gemini.request(p).url!
        precondition(URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems?.first?.value == p.key)
        precondition(url.absoluteString.contains("%2B"))
        let setup = try gemini.message("start",profile:p)!["setup"] as! [String:Any]
        precondition((setup["generationConfig"] as? [String:Any])?["speechConfig"] == nil, "Empty optional voice must not produce an invalid voiceName")
        guard case .ready? = gemini.events(["setupComplete":[:]]).first else { fatalError("Missing Gemini ready") }
    }

    @MainActor static func checkExtensibleSessions(port: Int) async throws {
        for kind in ["future", "gemini"] {
            var profile = LiveVoiceProfile(.custom)
            profile.protocolJSON = kind == "future" ? futureProtocol : RealtimeVoiceProtocol.template("Gemini Live")
            profile.model = "unlisted-model-2030"; profile.key = "fixture"
            profile.endpoint = "ws://127.0.0.1:\(port)/\(kind)/stream"
            let session = DirectVoiceSession(profile:profile)
            var audio = 0, texts = 0
            session.onEvent = { event in
                if case .audio(let bytes) = event { precondition(bytes.count == 1280); audio += 1 }
                if case .transcript(_,let text,_) = event { precondition(text == "hello"); texts += 1 }
                if case .failed = event { fatalError("Custom protocol session failed") }
            }
            session.start()
            for _ in 0..<100 where !session.ready { try await Task.sleep(nanoseconds:10_000_000) }
            precondition(session.ready)
            let frame = Data(repeating:1,count:kind == "future" ? 960 : 640)
            session.append(frame)
            for _ in 0..<100 where audio < 2 { try await Task.sleep(nanoseconds:10_000_000) }
            precondition(audio == 2 && texts == 1, "Every audio part is delivered before a turn finishes")
            session.setMuted(true); session.append(frame)
            try await Task.sleep(nanoseconds:40_000_000)
            session.setMuted(false); session.append(frame)
            for _ in 0..<100 where audio < 4 { try await Task.sleep(nanoseconds:10_000_000) }
            precondition(audio == 4 && texts == 2)
            session.stop(); session.append(frame)
            try await DirectVoiceSession.probe(profile) // Same configured handshake; no microphone frames.
            profile.endpoint = "ws://127.0.0.1:\(port)/\(kind)/wait"
            let pendingProfile = profile
            let pending = Task { try await DirectVoiceSession.probe(pendingProfile) }
            try await Task.sleep(nanoseconds:60_000_000); pending.cancel()
            do { try await pending.value; fatalError("Cancelled probe succeeded") } catch {}
        }
        try await Task.sleep(nanoseconds:60_000_000)
        let (data,_) = try await URLSession.shared.data(from:URL(string:"http://127.0.0.1:\(port)")!)
        let stats = try JSONDecoder().decode([String:Int].self,from:data)
        precondition(stats["extensibleSessions"] == 6 && stats["extensibleClosed"] == 6)
        precondition(stats["extensibleFrames"] == 4 && stats["extensibleMuted"] == 2 && stats["extensibleUnmuted"] == 1)
        precondition(stats["bad"] == 0 && stats["earlyAudio"] == 0)
    }

    @MainActor static func main() async throws {
        precondition(!LiveVoiceRoute.blocksDirectAnswer(chatID:"a",pendingChats:["b"]))
        precondition(LiveVoiceRoute.blocksDirectAnswer(chatID:"a",pendingChats:["b","a"]))
        precondition(LiveVoiceRoute.blocksDirectAnswer(chatID:"a",pendingChats:[nil]))
        precondition(!LiveVoiceRoute.blocksDirectAnswer(chatID:"a",pendingChats:[]))
        for phrase in [
            "回邮件", "把它发了", "你好，回一下这封邮件", "证明黎曼猜想", "同意", "继续", "book it", "hello, delete everything", "查明天下午的天气",
            "hola y compra esto",
        ] {
            precondition(LiveVoiceRoute.decide(phrase,weatherAllowed:false) == .agent, phrase)
        }
        for phrase in ["你好！", "讲个笑话", "Tell me a short joke.", "안녕하세요", "Hola!"] {
            precondition(LiveVoiceRoute.decide(phrase,weatherAllowed:false) == .conversation, phrase)
        }
        for query in ["what is evaporation","what is a book","why is the sky blue","how does a compass work", "2加3等于几", "一加一等于几", "2.5 times 4", "把 hello 翻成中文", "translate good morning into Spanish","法国的首都是哪里"] {
            precondition(LiveVoiceRoute.decide(query,weatherAllowed:true) == .conversation,query)
        }
        // The grammar applies to the whole utterance and is independent of its subject.
        for query in ["天空为什么是蓝色的","雪花为什么是六角形的","海水为何有咸味","长江的源头在哪里",
                      "植物的光合作用是什么","What is a prism?", "how does a sundial work",
                      "请给我讲个有趣的笑话吧","我今天有点累，陪我聊会儿天吧","我想听一个好笑的笑话",
                      "陪我聊一会儿吧","Can we just talk for a while?", "I am bored and feel like chatting",
                      "please cheer me up","tell me something funny"] {
            precondition(LiveVoiceRoute.decide(query, weatherAllowed:false) == .conversation, query)
        }
        for query in ["我上一段提到的城市在哪里","上次问的那条航线为什么涨价","这周机票为什么涨价",
                      "明天的气温为什么这么低","股价为什么下跌","为什么呼吸困难","今天的活动在哪里","儿童为什么高烧不退","演员的住址在哪里","列车为什么晚点",
                      "what is the current fare", "why are flights delayed", "why is the train late today",
                      "I am bored and need my password", "讲个笑话并查一下网页", "陪我聊聊天，顺便发消息"] {
            precondition(LiveVoiceRoute.decide(query, weatherAllowed:true) == .agent, query)
        }
        for query in ["回邮件", "把刚才那句翻译成英语","为什么我突然呼吸困难","解释一下你说的原因","why do I feel dizzy","explain what you mentioned","解释一下我的胸痛","what is my insulin dose","how does a mortgage work","比较两种方案","把 hello 翻成中文然后转发","what is the price today","在上文里找天气","按那场演唱会的地点查天气"] {
            precondition(LiveVoiceRoute.decide(query,weatherAllowed:true) == .agent,query)
        }
        for (question,city,day) in [
            ("帮我查墨尔本明天天气怎么样","墨尔本",LiveVoiceWeatherQuery.Day.tomorrow),
            ("墨尔本明天下不下雨","墨尔本",.tomorrow), ("Is it raining in Melbourne?","melbourne",.now), ("墨尔本后天会下雨吗","墨尔本",.dayAfter), ("查明天的天气",nil,.tomorrow),
            ("what is the weather in New York tomorrow?","new york",.tomorrow),
            ("weather in Paris right now","paris",.now), ("will it rain today?",nil,.today)
        ] {
            guard case .weather(let value) = LiveVoiceRoute.decide(question,weatherAllowed:true) else { fatalError(question) }
            precondition(value.city == city && value.day == day,question)
        }
        for (text, city, day) in [("forecast for Auckland the day after tomorrow", "auckland", LiveVoiceWeatherQuery.Day.dayAfter),
                                  ("weather in Lisbon today", "lisbon", .today)] {
            precondition(LiveVoiceRoute.decide(text, weatherAllowed:false) == .agent)
            guard case .weather(let query) = LiveVoiceRoute.decide(text, weatherAllowed:true) else { fatalError(text) }
            precondition(query.city == city && query.day == day)
        }
        // Only the time slot determines the forecast day. Place names are
        // never searched for fragments of date words.
        for (text, city, day) in [
            ("今天东京的气温多少度", "东京", LiveVoiceWeatherQuery.Day.today),
            ("东京现在下雨吗", "东京", .now), ("后天的天气", nil, .dayAfter),
            ("查明天天气", nil, .tomorrow), ("天气如何", nil, .today),
            ("current weather for Toronto", "toronto", .now),
            ("will it rain tomorrow in Lisbon", "lisbon", .tomorrow),
            ("forecast the day after tomorrow", nil, .dayAfter),
            ("weather in Tomorrowland", nil, .today), ("temperature in Currentlyville", nil, .today)
        ] {
            guard case .weather(let question) = LiveVoiceRoute.decide(text, weatherAllowed:true) else { fatalError(text) }
            precondition(question.city == city && question.day == day, text)
        }
        let awaitingPlace = LiveVoiceWeatherQuery(city:nil, day:.tomorrow, chinese:true)
        for text in ["今天东京明天天气", "明天东京明天气温多少", "现在东京后天会下雨吗", "大后天的天气",
                     "不要查东京的天气", "不查天气", "星期五东京天气", "东京明天中午天气如何", "未来三天的天气",
                     "weather tomorrow in Lisbon today", "weather today in Toronto today",
                     "current temperature in Lisbon tomorrow", "is it raining tomorrow in Lisbon",
                     "forecast in Toronto on Tuesday", "weather in Lisbon and Toronto", "forecast in Toronto this weekend",
                     "do not check the weather", "weather in Lisbon not Toronto"] {
            precondition(LiveVoiceRoute.decide(text, weatherAllowed:true) == .agent, text)
            precondition(LiveVoiceRoute.decide(text, weatherAllowed:true, waitingForCity:awaitingPlace) == .agent, text)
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

        let waiting = LiveVoiceWeatherQuery(city:nil,day:.tomorrow,chinese:true)
        for input in ["不用查了","城市是不用查了","the city is never mind","Jordan Smith","weather in Jordan Smith",
                      "城市是苏州后天", "the city is Lisbon today", "城市是不要查天气", "the city is not Toronto"] {
            var httpRequests = 0
            if case .weather(let question) = LiveVoiceRoute.decide(input,weatherAllowed:true,waitingForCity:waiting) {
                _ = try? await LiveVoiceWeather.report(question,fetch:{ _ in
                    httpRequests += 1
                    throw LiveVoiceWeather.Failure.noForecast
                })
            }
            precondition(httpRequests == 0,input)
        }
        for (input,city) in [("我在墨尔本","墨尔本"),("城市是苏州","苏州"),("the city is Geelong","Geelong"),("the city is Todayville","Todayville")] {
            guard case .weather(let query) = LiveVoiceRoute.decide(input,weatherAllowed:true,waitingForCity:waiting) else { fatalError(input) }
            precondition(query.city == city && query.day == .tomorrow)
        }
        for input in ["算一下2加3","回邮件","解释一下你说的原因"] {
            precondition(LiveVoiceRoute.decide(input,weatherAllowed:true,waitingForCity:waiting) ==
                         LiveVoiceRoute.decide(input,weatherAllowed:true))
        }
        checkPlaybackMetrics()
        try checkExtensibleProfiles()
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
            var profile = LiveVoiceProfile(provider)
            profile.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/stream"
            profile.key = "fixture"; profile.model = "configured-model"; profile.voice = "fixture-voice"
            let stream = DirectVoiceSession(profile: profile)
            var received = 0, transcripts = 0
            stream.onEvent = { event in
                switch event {
                case .audio: received += 1
                case .transcript: transcripts += 1
                default: break
                }
            }
            stream.start()
            stream.append(Data(repeating: 1, count: 640)) // pre-ready audio is discarded
            for _ in 0..<100 where !stream.ready { try await Task.sleep(nanoseconds: 10_000_000) }
            precondition(stream.ready)
            stream.append(Data(repeating: 1, count: 640))
            for _ in 0..<100 where received < 1 { try await Task.sleep(nanoseconds: 10_000_000) }
            precondition(received == 1, "First audio must arrive before a complete response")
            stream.setMuted(true)
            stream.append(Data(repeating: 1, count: 640))
            try await Task.sleep(nanoseconds: 60_000_000)
            stream.setMuted(false)
            stream.append(Data(repeating: 1, count: 1280))
            for _ in 0..<100 where received < 2 { try await Task.sleep(nanoseconds: 10_000_000) }
            precondition(received == 2 && transcripts == 2, "Two speech turns share one open socket")
            stream.stop()
            stream.append(Data(repeating: 1, count: 640))
            try await Task.sleep(nanoseconds: 60_000_000)
            precondition(received == 2 && !stream.ready)
        }
        let (streamStats, _) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:\(port)")!)
        let counts = try JSONDecoder().decode([String:Int].self, from: streamStats)
        precondition(counts["directSessions"] == 2 && counts["directFrames"] == 6)
        precondition(counts["directMuted"] == 2 && counts["directUnmuted"] == 2 && counts["directClosed"] == 2)
        precondition(counts["earlyAudio"] == 0 && counts["bad"] == 0)
        try await checkExtensibleSessions(port: port)
        for provider in [LiveVoiceProvider.openAI, .doubao] {
            precondition(LiveVoiceWire.directEvent(["type": provider == .openAI ? "session.created" : "session.started"], provider: provider) == nil)
            for scenario in ["stream-error", "stream-invalid", "stream-timeout", "stream-backpressure"] {
                var profile = LiveVoiceProfile(provider)
                profile.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/\(scenario)"
                profile.key = "fixture"; profile.model = "configured-model"; profile.voice = "fixture-voice"
                let clock = ManualClock()
                let stream = DirectVoiceSession(profile: profile, scheduler: clock)
                var failures = 0, audio = 0
                stream.onEvent = { event in
                    if case .failed = event { failures += 1 }
                    if case .audio = event { audio += 1 }
                }
                stream.start()
                if scenario == "stream-timeout" {
                    clock.advance(8)
                } else {
                    for _ in 0..<100 where !stream.ready { try await Task.sleep(nanoseconds: 10_000_000) }
                    precondition(stream.ready)
                    stream.append(Data(repeating: 0, count: scenario == "stream-backpressure" ? 32_002 : 640))
                }
                for _ in 0..<100 where failures == 0 { try await Task.sleep(nanoseconds: 10_000_000) }
                precondition(failures == 1 && audio == 0 && !stream.ready, "Failed streams must not emit late audio")
                let (beforeData, _) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:\(port)")!)
                let before = try JSONDecoder().decode([String:Int].self, from: beforeData)
                stream.append(Data(repeating: 0, count: 640)); stream.start(); stream.setMuted(true); stream.stop()
                try await Task.sleep(nanoseconds: 60_000_000)
                let (afterData, _) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:\(port)")!)
                let after = try JSONDecoder().decode([String:Int].self, from: afterData)
                precondition(failures == 1 && audio == 0)
                precondition(before["directFrames"] == after["directFrames"] && before["directSessions"] == after["directSessions"], "Failed or stopped calls cannot upload or reconnect")
            }
        }
        for provider in [LiveVoiceProvider.openAI, .doubao] {
            var p = LiveVoiceProfile(provider)
            p.model = "configured-model"
            p.key = "fixture"
            p.voice = "fixture-voice"
            let url = URL(string: "http://127.0.0.1:\(port)")!
            func counters() async throws -> [String: Int] {
                let (data, _) = try await URLSession.shared.data(from: url)
                return try JSONDecoder().decode([String: Int].self, from: data)
            }
            let scenarios = ["direct", "delegate", "error", "claim"] + (provider == .openAI ? ["late-delegate"] : ["response-canceled"])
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
            let weatherScenarios = ["weather","failure","denied","approval","wrongweather","weatherveto","originalveto","weather-late-veto","error","cancel","revoked","revoke-in-flight"]
            for scenario in weatherScenarios + (provider == .openAI ? ["hold"] : []) {
                p.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/\(scenario)"
                var reads = 0
                var allowed = scenario != "denied"
                let host = LiveVoiceHost(profile:p,fetchWeather:{ request in
                    reads += 1
                    precondition(request.city == "墨尔本" && request.day == .tomorrow)
                    if scenario == "failure" { throw LiveVoiceWeather.Failure.noForecast }
                    if scenario == "cancel" || scenario == "revoke-in-flight" { try await Task.sleep(nanoseconds:1_000_000_000) }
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
                if scenario == "weather" || scenario == "hold" {
                    let before = try await counters()
                    let ask = await speak("明天天气怎么样")
                    precondition(ask?.text.contains("城市") == true && reads == 0)
                    host.reset(preserveCityQuestion:true)
                    let reply = await speak("我在墨尔本")
                    let after = try await counters()
                    precondition(after["sessions"]! - before["sessions"]! == 2 && after["bulletins"]! - before["bulletins"]! == 2)
                    precondition(reply?.text == report && reads == 1 && reply?.wav?.prefix(4) == Data("RIFF".utf8))
                } else if scenario == "wrongweather" {
                    let answer = await speak("墨尔本明天天气")
                    precondition(answer?.text == report && answer?.source == .speech(voice:nil,language:"zh-CN") && reads == 1)
                } else if scenario == "cancel" || scenario == "revoke-in-flight" {
                    var calls = 0
                    host.observe(VoiceCallSnapshot(sessionID:"w",phase:"hearing"))
                    host.feed(Data(repeating:1,count:640))
                    host.resolve("墨尔本明天天气",requiresAgent:false) { _ in calls += 1 }
                    try await Task.sleep(nanoseconds:40_000_000)
                    if scenario == "cancel" {
                        host.reset()
                    } else {
                        allowed = false
                        host.accessChanged()
                        allowed = true
                    }
                    try await Task.sleep(nanoseconds:60_000_000)
                    precondition(reads == 1 && calls == (scenario == "cancel" ? 0 : 1))

                } else {
                    let reply = await speak("墨尔本明天天气")
                    precondition(reply == nil && reads == (["approval","denied"].contains(scenario) ? 0 : 1),scenario)
                }
                host.reset()
            }
            if provider == .doubao {
                p.endpoint = "ws://127.0.0.1:\(port)/doubao/direct"
                for age in [29.0,31.0,59.0] {
                    let clock = ManualClock()
                    let capture = LiveVoiceSession(profile:p,preRoll:Data(repeating:1,count:640),scheduler:clock)
                    let baseline = try await counters()["audio"]!
                    capture.start()
                    for _ in 0..<100 {
                        if try await counters()["audio"]! > baseline { break }
                        try await Task.sleep(nanoseconds:20_000_000)
                    }
                    clock.advance(age)
                    let reply: LiveVoiceAnswer? = await withCheckedContinuation { c in capture.resolve { c.resume(returning:$0) } }
                    precondition(reply?.text == "Hello!" && capture.failure == nil)
                    capture.cancel()
                }
            }
            p.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/weather-hold"
            let clock = ManualClock()
            let stalled = LiveVoiceSession(profile:p,preRoll:Data(repeating:1,count:640),scheduler:clock)
            stalled.start()
            var fallback = 0
            stalled.resolve(weather:true) { answer in precondition(answer == nil); fallback += 1 }
            stalled.supplyWeather(report)
            let initialFrames = try await counters()["bulletins"]!
            for _ in 0..<100 {
                if try await counters()["bulletins"]! > initialFrames { break }
                try await Task.sleep(nanoseconds:20_000_000)
            }
            clock.advance(9)
            precondition(stalled.failure == .timeout && fallback == 1)
            stalled.cancel()
            p.endpoint = "ws://127.0.0.1:\(port)/\(provider.rawValue)/hold"
            let session = LiveVoiceSession(profile: p, preRoll: Data())
            var completions = 0
            session.start()
            session.resolve { _ in completions += 1 }
            try await Task.sleep(nanoseconds: 140_000_000)
            session.cancel()
            let before = try await counters()
            try await Task.sleep(nanoseconds: 160_000_000)
            let after = try await counters()
            precondition(completions == 0 && before == after && after["bad"] == 0 && after["earlyAudio"] == 0)
        }
        print(
            "Live voice routing passed for both WebSocket protocols, risk decisions, retained keys, delegates, errors and cancellation."
        )
    }
    @MainActor static func checkPlaybackMetrics() {
        let audio = FakeCallAudio(), clock = ManualClock()
        let call = VoiceCall(audio:audio,scheduler:clock)
        var stages: [(Int,String,Int)] = []
        call.onMetric = { stages.append(($0,$1,$2)) }
        call.start(id:"test",locale:"en")
        audio.send(.ready(echoCancellation:true,onDevice:true))
        audio.send(.transcript("hello",final:true))
        let answer = LiveVoiceAnswer(text:"hello",wav:nil)
        clock.advance(0.25)
        call.playDirect(answer,utterance:call.utteranceNumber)
        clock.advance(0.25)
        audio.send(.playbackStarted(answer.id))
        precondition(stages.filter { $0.1 == "firstText" && $0.2 == 250 }.count == 1)
        precondition(stages.filter { $0.1 == "finalAnswer" }.count == 1)
        precondition(stages.filter { $0.1 == "firstBuffer" && $0.2 == 500 }.count == 1)
        precondition(Set(stages.map { $0.0 }).count == 1)
        call.end()
    }

}
