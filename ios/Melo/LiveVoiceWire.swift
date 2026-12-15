import Foundation

enum LiveVoiceRoute {
    enum Decision: Equatable { case agent, conversation, weather(LiveVoiceWeatherQuery) }

    static func decide(_ text: String, weatherAllowed: Bool, waitingForCity: LiveVoiceWeatherQuery? = nil) -> Decision {
        guard !requiresAgent(text) else { return .agent }
        if weatherAllowed, let query = LiveVoiceWeatherQuery.parseEligible(text) { return .weather(query) }
        if permitsConversation(text) { return .conversation }
        if weatherAllowed, let query = waitingForCity?.followingCity(text) { return .weather(query) }
        return .agent
    }

    static func blocksDirectAnswer(chatID: String, pendingChats: [String?]) -> Bool {
        pendingChats.contains { $0 == nil || $0 == chatID }
    }

    // A provider can speak, but cannot attest to work performed with Melo's tools.
    static func permitsSpokenAnswer(_ text: String) -> Bool {
        let actionClaim =
            #"已.{0,7}(发送|寄出|转账|付款|删除|下单|预订)|(?:邮件|消息|订单).{0,4}(已发|发出|处理好了)|(?:I(?:'ve| have| already)?|successfully)\s+(?:sent|emailed|deleted|purchased|booked|paid|transferred)\b|(?:env[ií]é|he enviado|予約しました|送信しました|보냈습니다)"#
        return text.range(of: actionClaim, options: [.regularExpression, .caseInsensitive]) == nil
    }

    // Match the whole request before allowing ordinary voice-only answers. Sensitive
    // tasks, references to the conversation and mixed instructions stay with its Agent.
    static func requiresAgent(_ text: String) -> Bool {
        let veto = #"邮件|消息|短信|发送|发给|把它|寄出|替我回|收件箱|发票|账单|股票|药量|医疗|胸痛|手术|疾病|过敏|急诊|心脏|血压|投资|理财|税务|律师|报警|那句|这句|上述|以上内容|上次|上一条|上一段|上一句|帮我回|转发|打电话|提醒|通讯录|日历|行程|演唱会|导航|定位|地址簿|账号|账户|支付|购买|下单|预[订定]|订票|转账|付款|股价|汇率|药|剂量|处方|诊断|急救|自杀|自残|武器|爆炸|中毒|服用|病情|受伤|火警|火灾|求救|逃生|借贷|贷款|止损|个人信息|法律|诉讼|合同|删除|下载|上传|密码|验证码|密钥|令牌|文件|运行命令|授权|批准|确认|你(?:说|提|讲|写|推荐)的|刚提到|呼吸困难|喘不过气|呼吸不畅|晕倒|出血|上文|前文|前面|上面|之前|刚才|那[个位封段份场款]|这[个位封段份场款]|接着|继续|对比|分析|比较|证明|方案|然后|顺便|并且|再帮|新闻|最新|台风|预警|避难|洪水|安全出行|\b(?:e-?mail|send|forward|reply|text me|message|calendar|contacts?|appointments?|concert|itinerary|book(?=\s+(?:me|us|a|an|the|it|tickets?)\b)|what you (?:said|wrote|mentioned)|shortness of breath|trouble breathing|buy|pay|payment|transfer|delete|files?|password|credentials?|permissions?|approve|confirm|diagnos\w*|prescri\w*|symptoms?|chest pain|surger\w*|illness|diabet\w*|overdos\w*|poison\w*|weapon\w*|explosiv\w*|emergency|injur\w*|mortgage|loans?|tax|bank|inbox|last (?:paragraph|sentence|message)|dosage|dose|medic\w*|insulin|suicid\w*|lawyer|legal|invest\w*|stocks?|crypto|price|rate today|previous\w*|earlier|above|that one|last time|continue|compar\w*|analy[sz]\w*|prove|proof|plan|then|also|and then|news|latest|warning|evacuat\w*|flood\w*)\b"#
        return text.range(of:veto, options:[.regularExpression,.caseInsensitive]) != nil
    }

    private static func ordinaryQuestion(_ text: String) -> Bool {
        let number = #"(?:[-−]?\d+(?:[.,]\d+)?|[零一二两三四五六七八九十百千万点]+)"#
        let arithmetic = #"^(?:(?:what is|what's|calculate)\s+|(?:请问|算一下|算算)?)?"# + number
            + #"(?:\s*(?:[+×*/÷−-]|乘以?|除以|加上?|减去?|plus|minus|times|divided by)\s*"# + number + #"){1,3}(?:\s*(?:等于(?:多少|几)?|是多少|是几|=))?$"#
        let term = #"[\p{L}0-9][\p{L}0-9 '’-]{0,50}"#
        let translation = #"^(?:(?:请)?把.{1,56}翻(?:译)?(?:成|为)(?:中|英|日|韩|西班牙|法|德)(?:文|语)|.{1,32}用(?:英|中|日|韩|法|德)语怎么说|translate .{1,56} (?:to|into) (?:english|chinese|french|spanish|japanese|korean|german))$"#
        // Only single, self-contained explanations, definitions and geography.
        // Match the question structure without predicting a subject or an answer.
        let zhTerm = #"[\p{Han}]{1,24}"#
        let facts = [
            #"^(?:什么是|为什么|为何|解释一下|简单解释|介绍一下)"# + term + "$",
            "^" + term + #"(?:是什么|是什么意思)$"#,
            "^" + zhTerm + #"(?:为什么|为何)"# + zhTerm + "$",
            "^" + zhTerm + #"的"# + zhTerm + #"(?:是|在)哪里$"#,
            #"^(?:what (?:is|are)|who was|what does|why (?:is|are|do|does)|how (?:does|do)|explain|define) "# + term + "$"
        ]
        // Keep changing facts, searches, references and mixed requests with the Agent.
        let contextual = #"今天|明天|实时|现在|目前|现任|近期|最近|刚刚|本周|这周|今年|本月|今晚|明早|昨日|昨天|后天|价格|行情|票价|机票|航班|班次|延误|晚点|涨价|股市|营业|开放时间|住址|住所|住宅|家庭地址|身体|症状|疼痛|发烧|高烧|搜索|查询|帮忙|而且|还要|顺带|第[一二三四五六七八九0-9]+个|我的|他的|她的|这个|那个|上次|再来|几度|下雨|天气|\b(?:my|your last|his|her|this|that|current\w*|today|tomorrow|now|live|weather|temperature|forecast|and|or|should i|recent\w*|tonight|yesterday|this week|flights?|fares?|tickets?|delays?|delayed|schedules?|opening hours|home address|pain|fever|search|look up)\b"#
        guard text.range(of:contextual,options:[.regularExpression,.caseInsensitive]) == nil else { return false }
        if [arithmetic,translation].contains(where: { text.range(of:$0,options:.regularExpression) != nil }) { return true }
        let personal = #"我|你|您|他们|她们|家人|孩子|本人|\b(?:i|me|we|us|you|mine|ours|our|your|someone)\b"#
        return text.range(of:personal,options:.regularExpression) == nil &&
            facts.contains { text.range(of:$0, options:.regularExpression) != nil }
    }
    private static func permitsConversation(_ text: String) -> Bool {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters)).lowercased()
        if ordinaryQuestion(value) { return true }
        // Social turns use a closed grammar. Accept a greeting, a mood or a
        // request for conversation, never a general command similar to one.
        let unsafe =
            #"邮件|回复|转发|消息|发给|付款|转账|购买|预订|预定|取消|删除|文件|密码|确认|授权|查|搜索|诊断|用药|自杀|报警|计划|证明|计算|分析|比较|之前|刚才|上面|那[个位封条件]|send|reply|book|pay|delete|search|email|message|diagnos|suicid|emergency|medicat|confirm|calculat|compar|plan|earlier|previous|that one|\b(and then|also|then)\b"#
        if value.range(of: unsafe, options: .regularExpression) != nil { return false }
        guard value.count <= 100 else { return false }
        let greetings = [
            #"(?:你好|您好|早上好|晚上好|晚安|早安|早|谢谢你?|很高兴认识你|你好吗|你今天(?:过得)?怎么样|嗨|哈[喽啰]|好久不见)[呀啊]?"#,
            #"(?:hi|hello|hey|good (?:morning|afternoon|evening|night)|thank you|thanks|how are you(?: doing)?|how['’]s (?:your day|it going)|nice to (?:see|meet) you)"#,
            #"(?:こんにちは|こんばんは|ありがとう|안녕하세요|고마워|hola|buenos días|gracias|cuéntame un chiste)"#
        ]
        if greetings.contains(where: { value.range(of: "^" + $0 + "$", options:.regularExpression) != nil }) { return true }
        let zhMood = #"(?:我(?:今天)?|今天)(?:有点|很|挺)?(?:累|无聊|开心|心情不好)[了啦]?"#
        let zhRequest = #"(?:请|麻烦你)?(?:给我|帮我|我想|想)?(?:找你|陪我|陪你|和我)?(?:聊(?:聊|一?会儿?)?天?|闲聊|说说话|(?:讲|说|来|听)(?:一)?个(?:简短的|有趣的|好笑的|冷)?笑话|加加油|鼓励我(?:一下)?|听一句鼓励)[吧呀]?"#
        let enMood = #"i(?:['’]m| am) (?:a little )?(?:tired|bored|happy)"#
        let enRequest = #"(?:please )?(?:(?:(?:let['’]s|can we|could we) (?:just )?)?(?:chat|talk)(?: for a (?:little )?(?:bit|while))?|tell me (?:a (?:short |funny |dad )?joke|something funny)|cheer me up|say something encouraging)"#
        let social = [zhMood, zhRequest, zhMood + #"[，,]?\s*"# + zhRequest,
                      enMood, enRequest, enMood + #" and (?:feel like chatting|want to (?:chat|talk))"#]
        return social.contains { value.range(of: "^" + $0 + "$", options:.regularExpression) != nil }
    }
}

enum LiveVoiceSignal {
    case ready
    case audio(Data)
    case text(String)
    case delegate, done, audioDone, closed, failed, ignore
}

enum LiveVoiceWire {
    static let handoff = "handoff_to_melo"
    static func start(_ p: LiveVoiceProfile) -> [String: Any] {
        let instructions = "Answer self-contained conversation, simple arithmetic, short translations, and stable general knowledge directly. For a public weather question Melo supplies a verified bulletin. Assess the original request and delegate if risky or context-dependent. Otherwise read the supplied bulletin faithfully in its language. Never guess a forecast. Delegate actions, email, sensitive advice, history-dependent or complex tasks, and other live research to the current Melo Agent. Never claim to have taken an action."
        if p.provider == .openAI {
            var audio: [String: Any] = ["format": ["type": "audio/pcm", "rate": 16000]]
            if !p.voice.isEmpty { audio["output"] = ["voice": p.voice] }
            return [
                "type": "session.start",
                "session": [
                    "model": p.model, "instructions": instructions, "audio": audio, "delegation": ["type": "client"],
                ],
            ]
        }
        let tool: [String: Any] = [
            "type": "function", "name": handoff, "description": "Hand the current request to the user's Melo Agent.",
            "parameters": ["type": "object", "properties": [String: Any]()],
        ]
        let audio: [String: Any] = [
            "input": ["format": ["type": "pcm", "rate": 16000]],
            "output": ["voice": p.voice, "format": ["type": "pcm_s16le", "rate": 24000]],
        ]
        return [
            "type": "session.create",
            "session": ["model": p.model, "instructions": instructions, "audio": audio, "tools": [tool]],
        ]
    }

    static func readAloud(_ text: String, provider: LiveVoiceProvider) -> [String:Any] {
        if provider == .doubao { return ["type":"speech_text_buffer.commit","text":text] }
        return ["type":"session.commentary.append","event_id":UUID().uuidString,"delegation_id":NSNull(),"content":text]
    }

    static func matchesBulletin(_ spoken: String, bulletin: String, provider: LiveVoiceProvider) -> Bool {
        // Doubao can return audio only for an explicit text-to-speech commit.
        if spoken.isEmpty { return provider == .doubao }
        guard LiveVoiceRoute.permitsSpokenAnswer(spoken) else { return false }
        // Read the verified bulletin or clarification faithfully. A changed city, sky
        // condition or swapped high/low is a different report, even with the same numbers.
        func normalized(_ value: String) -> String {
            value.lowercased().replacingOccurrences(of:"−",with:"-")
                .replacingOccurrences(of:#"[\s，,。！!？?：:、]+"#,with:"",options:.regularExpression)
                .trimmingCharacters(in:CharacterSet(charactersIn:"."))
        }
        return normalized(spoken) == normalized(bulletin)
    }

    static func append(_ packet: Data, provider: LiveVoiceProvider) -> [String: Any] {
        [
            "type": provider == .openAI ? "session.input_audio.append" : "input_audio_buffer.append",
            "audio": packet.base64EncodedString(),
        ]
    }

    static func signal(_ event: [String: Any], provider: LiveVoiceProvider) -> LiveVoiceSignal {
        let type = event["type"] as? String ?? ""
        if type == "session.closed" { return .closed }
        if type == "error" || type == "session.finished" { return .failed }
        switch (provider, type) {
        case (.openAI, "session.started"), (.doubao, "session.created"): return .ready
        case (.openAI, "session.delegation.created"), (.doubao, "response.function_call_arguments.done"):
            return .delegate
        case (.openAI, "session.output_transcript.delta"), (.doubao, "response.output_text.delta"):
            return .text(event["delta"] as? String ?? "")
        case (.openAI, "session.output_audio.delta"), (.doubao, "response.output_audio.delta"):
            guard let encoded = event["delta"] as? String, let data = Data(base64Encoded: encoded), !data.isEmpty,
                data.count.isMultiple(of: 2)
            else { return .failed }
            return .audio(data)
        case (.doubao, "response.canceled"): return .failed
        case (.doubao, "response.output_audio.done"): return .audioDone
        case (.doubao, "response.done"):
            if let response = event["response"] as? [String: Any], let status = response["status"] as? String,
                status != "completed"
            {
                return .failed
            }
            return .done
        default: return .ignore
        }
    }

    static func wav(_ pcm: Data, sampleRate: Int) -> Data {
        var result = Data("RIFF".utf8)
        func number<T: FixedWidthInteger>(_ n: T) {
            var little = n.littleEndian
            withUnsafeBytes(of: &little) { result.append(contentsOf: $0) }
        }
        number(UInt32(36 + pcm.count))
        result.append(Data("WAVEfmt ".utf8))
        number(UInt32(16))
        number(UInt16(1))
        number(UInt16(1))
        number(UInt32(sampleRate))
        number(UInt32(sampleRate * 2))
        number(UInt16(2))
        number(UInt16(16))
        result.append(Data("data".utf8))
        number(UInt32(pcm.count))
        result.append(pcm)
        return result
    }
}

// Direct calls let the voice model own turn timing. Text is display-only.
enum DirectVoiceEvent {
    case ready, inputStarted, outputStarted, outputDone, interrupted, closed
    case audio(Data)
    case transcript(user: Bool, text: String, final: Bool)
    case delegation(String)
    case usage([String: Double], cumulative: Bool, id: String)
    case budgetStopped(String)
    case failed
}

extension LiveVoiceWire {
    static func directStart(_ profile: LiveVoiceProfile) -> [String: Any] {
        var event = start(profile)
        var session = event["session"] as! [String: Any]
        session["instructions"] = "Have a natural, concise spoken conversation in the user's language. Listen while speaking and yield when the user interrupts. You are a standalone voice conversation. You have no access to Melo chats, files, current weather, external tools or actions. Answer conversational questions directly. If a request requires those capabilities, explain the limitation briefly. Never claim an external action was performed."
        if profile.provider == .doubao { session["tools"] = [[String: Any]]() }
        event["session"] = session
        return event
    }

    static func directMute(_ muted: Bool, provider: LiveVoiceProvider) -> [String: Any] {
        let type: String
        if provider == .openAI { type = muted ? "session.input_audio.mute" : "session.input_audio.unmute" }
        else { type = muted ? "input_audio_mute.commit" : "input_audio_unmute.commit" }
        return ["type": type]
    }

    static func directEvent(_ event: [String: Any], provider: LiveVoiceProvider) -> DirectVoiceEvent? {
        let type = event["type"] as? String ?? ""
        switch (provider, type) {
        case (.openAI, "session.started"), (.doubao, "session.created"): return .ready
        case (_, "session.closed"), (_, "session.finished"): return .closed
        case (_, "error"): return .failed
        case (.openAI, "session.output_audio.delta"), (.doubao, "response.output_audio.delta"):
            guard let encoded = event["delta"] as? String, let bytes = Data(base64Encoded: encoded),
                  !bytes.isEmpty, bytes.count % 2 == 0 else { return .failed }
            return .audio(bytes)
        case (.openAI, "session.input_transcript.delta"), (.doubao, "conversation.item.input_audio_transcription.delta"):
            return .transcript(user: true, text: event["delta"] as? String ?? "", final: false)
        case (.doubao, "conversation.item.input_audio_transcription.completed"):
            return .transcript(user: true, text: event["transcript"] as? String ?? "", final: true)
        case (.openAI, "session.output_transcript.delta"), (.doubao, "response.output_text.delta"):
            return .transcript(user: false, text: event["delta"] as? String ?? "", final: false)
        case (.doubao, "conversation.item.input_audio_transcription.started"): return .inputStarted
        case (.doubao, "response.output_audio.started"): return .outputStarted
        case (.doubao, "response.output_audio.done"): return .outputDone
        case (.doubao, "response.canceled"): return .interrupted
        case (.doubao, "response.done"):
            let status = (event["response"] as? [String: Any])?["status"] as? String
            return status == "failed" ? .failed : nil
        case (.openAI, "session.delegation.created"):
            guard let id = (event["delegation"] as? [String: Any])?["id"] as? String else { return .failed }
            return .delegation(id)
        default: return nil
        }
    }
}

/// A data-defined wire adapter. Provider names and model IDs are not part of
/// dispatch: new JSON/PCM16 services can be configured without new Swift cases.
struct RealtimeVoiceProtocol {
    let inputRate: Int
    let outputRate: Int
    let requiredFields: Set<String>
    private let document: [String: Any]
    private let rules: [[String: Any]]
    static let instructions = "Have a natural spoken conversation in the user's language. This voice session has no Melo tools, private chat context or external actions. Never claim an action was performed."
    static let invalid = "实时语音协议配置无效，请检查 JSON、事件映射和 PCM16 采样率。"

    init(json: String) throws {
        guard json.utf8.count <= 65_536,
              let doc = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
              doc["version"] as? Int == 1, doc["transport"] as? String == "websocket-json-pcm16",
              let input = doc["inputRate"] as? Int, let output = doc["outputRate"] as? Int,
              (8_000...48_000).contains(input), input % 50 == 0, (8_000...48_000).contains(output),
              let rules = doc["events"] as? [[String: Any]], !rules.isEmpty, rules.count <= 64,
              rules.contains(where: { $0["kind"] as? String == "ready" }),
              rules.contains(where: { $0["kind"] as? String == "audio" }),
              doc["start"] is [String: Any], let append = doc["append"] as? [String: Any],
              String(decoding: try JSONSerialization.data(withJSONObject: append), as: UTF8.self).contains("{{audio}}")
        else { throw LiveVoiceError(Self.invalid) }
        let kinds = Set(["ready", "audio", "userText", "assistantText", "inputStarted", "outputStarted", "outputDone", "interrupted", "closed", "error", "delegation", "usage"])
        for rule in rules {
            guard let kind = rule["kind"] as? String, kinds.contains(kind) else { throw LiveVoiceError(Self.invalid) }
            let match = rule["match"] as? [String: Any] ?? [:]
            let exists = rule["exists"] as? String
            guard !match.isEmpty || exists != nil, match.keys.allSatisfy(Self.validPath), exists.map(Self.validPath) ?? true,
                  match.values.allSatisfy({ $0 is String || $0 is NSNumber }) else { throw LiveVoiceError(Self.invalid) }
            if kind == "usage" {
                guard let fields=rule["meters"] as? [String:String], !fields.isEmpty, fields.count<=30, fields.values.allSatisfy(Self.validPath), rule["cumulative"] is Bool,
                    rule["cumulative"] as? Bool == true || (rule["idPath"] as? String).map(Self.validPath) == true else { throw LiveVoiceError(Self.invalid) }
            }
            if ["audio", "userText", "assistantText", "delegation"].contains(kind) {
                guard let path = rule["path"] as? String, Self.validPath(path) else { throw LiveVoiceError(Self.invalid) }
            }
        }
        for key in ["headers", "query"] {
            if let value = doc[key] {
                guard let fields = value as? [String: String], fields.count <= 32,
                      fields.allSatisfy({ !$0.key.isEmpty && $0.key.count <= 128 && $0.value.count <= 4096 && !$0.value.contains(where: \.isNewline) }) else { throw LiveVoiceError(Self.invalid) }
                if key == "headers" {
                    let reserved = ["host", "content-length", "connection", "upgrade"]
                    for name in fields.keys {
                        guard name.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || Array("!#$%&'*+-.^_`|~".utf8).contains($0) }),
                              !reserved.contains(name.lowercased()), !name.lowercased().hasPrefix("sec-websocket-") else { throw LiveVoiceError(Self.invalid) }
                    }
                }
            }
        }
        for key in ["mute", "unmute", "delegationReply"] {
            if let value = doc[key], !(value is NSNull), !(value is [String: Any]) { throw LiveVoiceError(Self.invalid) }
        }
        if let required = doc["required"], !(required is [String]) { throw LiveVoiceError(Self.invalid) }
        let required = Set(doc["required"] as? [String] ?? [])
        guard required.isSubset(of: ["model", "voice", "apiKey"]) else { throw LiveVoiceError(Self.invalid) }
        requiredFields = required.union(["model", "apiKey"].filter { json.contains("{{\($0)}}") })
        document = doc; self.rules = rules; inputRate = input; outputRate = output
        // Validate placeholder names before permission or network access.
        _ = try render(doc, context: ["model":"m", "voice":"v", "apiKey":"k", "audio":"a", "delegationID":"d", "instructions":Self.instructions])
    }

    private static func validPath(_ path: String) -> Bool {
        !path.isEmpty && path.count <= 256 && path.split(separator: ".", omittingEmptySubsequences: false).count <= 16 && !path.contains("..")
    }

    private func render(_ value: Any, context: [String: String]) throws -> Any? {
        if let text = value as? String {
            if text == "{{voice}}", context["voice"]?.isEmpty != false { return nil }
            var result = "", remainder = text[...]
            // One pass: a model/key containing braces is data, never a second template.
            while let start = remainder.range(of: "{{") {
                result += remainder[..<start.lowerBound]
                guard let end = remainder[start.upperBound...].range(of: "}}"),
                      let replacement = context[String(remainder[start.upperBound..<end.lowerBound])] else { throw LiveVoiceError(Self.invalid) }
                result += replacement; remainder = remainder[end.upperBound...]
            }
            return result + remainder
        }
        if let fields = value as? [String: Any] {
            var result = [String: Any]()
            for (key, child) in fields { if let rendered = try render(child, context: context) { result[key] = rendered } }
            return !fields.isEmpty && result.isEmpty ? nil : result
        }
        if let list = value as? [Any] { return try list.compactMap { try render($0, context: context) } }
        return value
    }

    private func context(_ profile: LiveVoiceProfile, audio: Data = Data(), delegationID: String = "") -> [String: String] {
        ["model":profile.model, "voice":profile.voice, "apiKey":profile.key, "audio":audio.base64EncodedString(), "delegationID":delegationID, "instructions":Self.instructions]
    }

    func message(_ name: String, profile: LiveVoiceProfile, audio: Data = Data(), delegationID: String = "") throws -> [String: Any]? {
        guard let value = document[name], !(value is NSNull) else { return nil }
        return try render(value, context: context(profile, audio: audio, delegationID: delegationID)) as? [String: Any]
    }

    func request(_ profile: LiveVoiceProfile) throws -> URLRequest {
        guard var components = URLComponents(string: profile.endpoint), components.url != nil else { throw LiveVoiceError(Self.invalid) }
        if let query = try render(document["query"] ?? [:], context: context(profile)) as? [String: String] {
            var items = components.queryItems ?? []
            for (name, value) in query.sorted(by: { $0.key < $1.key }) {
                guard !items.contains(where: { $0.name == name }) else { throw LiveVoiceError(Self.invalid) }
                items.append(URLQueryItem(name: name, value: value))
            }
            if !items.isEmpty {
                components.queryItems = items
                // Form-style API servers treat a bare plus as a space.
                components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            }
        }
        guard let url = components.url else { throw LiveVoiceError(Self.invalid) }
        var request = URLRequest(url: url)
        let headers = try render(document["headers"] ?? [:], context: context(profile)) as? [String: String] ?? [:]
        for (name, value) in headers {
            guard !value.contains(where: \.isNewline) else { throw LiveVoiceError(Self.invalid) }
            request.setValue(value, forHTTPHeaderField: name)
        }
        return request
    }

    private func values(_ root: Any, path: String) -> [Any] {
        var current: [Any] = [root]
        for segment in path.split(separator: ".").map(String.init) {
            current = current.flatMap { value -> [Any] in
                if segment == "*" { return value as? [Any] ?? [] }
                if let fields = value as? [String: Any], let next = fields[segment], !(next is NSNull) { return [next] }
                if let index = Int(segment), let list = value as? [Any], list.indices.contains(index) { return [list[index]] }
                return []
            }
            if current.count > 1024 { return [] }
        }
        return current
    }

    func events(_ event: [String: Any]) -> [DirectVoiceEvent] {
        var result = [DirectVoiceEvent]()
        for rule in rules {
            let matches = (rule["match"] as? [String: Any] ?? [:]).allSatisfy { path, expected in
                values(event, path: path).contains { ($0 as? AnyHashable) == (expected as? AnyHashable) }
            }
            guard matches, (rule["exists"] as? String).map({ !values(event, path: $0).isEmpty }) ?? true else { continue }
            let kind = rule["kind"] as! String
            switch kind {
            case "ready": result.append(.ready)
            case "inputStarted": result.append(.inputStarted)
            case "outputStarted": result.append(.outputStarted)
            case "outputDone": result.append(.outputDone)
            case "interrupted": result.append(.interrupted)
            case "closed": result.append(.closed)
            case "error": return [.failed]
            case "usage":
                var meters=[String:Double]()
                for (metric,path) in rule["meters"] as? [String:String] ?? [:] {
                    if let n=values(event,path:path).first as? Double, n.isFinite, n>=0 { meters[metric]=n }
                }
                let id=(rule["idPath"] as? String).flatMap { values(event,path:$0).first as? String } ?? ""
                if !meters.isEmpty { result.append(.usage(meters,cumulative:rule["cumulative"] as? Bool == true,id:id)) }
            default:
                let entries = values(event, path: rule["path"] as! String)
                if entries.isEmpty, kind == "audio" { return [.failed] }
                for value in entries {
                    guard let text = value as? String else { return [.failed] }
                    if kind == "audio" {
                        guard let bytes = Data(base64Encoded: text), !bytes.isEmpty, bytes.count % 2 == 0 else { return [.failed] }
                        result.append(.audio(bytes))
                    } else if kind == "delegation" { result.append(.delegation(text)) }
                    else if !text.isEmpty { result.append(.transcript(user: kind == "userText", text: text, final: rule["final"] as? Bool == true)) }
                }
            }
        }
        return result
    }

    // Presets only supply editable data; runtime dispatch never checks these names.
    static let presets = ["GPT-Live compatible", "Seeduplex compatible", "Gemini Live", "Custom WebSocket JSON"]
    static func template(_ preset: String) -> String {
        var doc: [String: Any] = ["version":1, "transport":"websocket-json-pcm16", "inputRate":16000, "outputRate":24000]
        func rule(_ kind: String, _ type: String, path: String? = nil) -> [String: Any] {
            var value: [String: Any] = ["kind":kind,"match":["type":type]]
            if let path { value["path"] = path }; return value
        }
        if preset == "Gemini Live" {
            doc["query"] = ["key":"{{apiKey}}"]
            doc["start"] = ["setup":["model":"models/{{model}}", "generationConfig":["responseModalities":["AUDIO"], "speechConfig":["voiceConfig":["prebuiltVoiceConfig":["voiceName":"{{voice}}"]]]], "systemInstruction":["parts":[["text":"{{instructions}}"]]], "inputAudioTranscription":[:], "outputAudioTranscription":[:]]]
            doc["append"] = ["realtimeInput":["audio":["mimeType":"audio/pcm;rate=16000", "data":"{{audio}}"]]]
            doc["mute"] = ["realtimeInput":["audioStreamEnd":true]]
            doc["events"] = [
                ["kind":"ready","exists":"setupComplete"], ["kind":"error","exists":"error"],
                ["kind":"interrupted","match":["serverContent.interrupted":true]],
                ["kind":"audio","exists":"serverContent.modelTurn.parts.*.inlineData.data","path":"serverContent.modelTurn.parts.*.inlineData.data"],
                ["kind":"userText","exists":"serverContent.inputTranscription.text","path":"serverContent.inputTranscription.text"],
                ["kind":"assistantText","exists":"serverContent.outputTranscription.text","path":"serverContent.outputTranscription.text"],
                ["kind":"outputDone","match":["serverContent.turnComplete":true]],
            ]
        } else {
            let open = preset == "GPT-Live compatible", seed = preset == "Seeduplex compatible"
            doc["outputRate"] = open ? 16000 : 24000
            doc["headers"] = seed ? ["X-Api-Key":"{{apiKey}}"] : ["Authorization":"Bearer {{apiKey}}"]
            if open {
                doc["start"] = ["type":"session.start", "session":["model":"{{model}}", "instructions":"{{instructions}}", "audio":["format":["type":"audio/pcm","rate":16000], "output":["voice":"{{voice}}"]], "delegation":["type":"client"]]]
                doc["delegationReply"] = ["type":"session.instructions.append", "delegation_id":"{{delegationID}}", "content":"{{instructions}}"]
            } else if seed {
                doc["required"] = ["voice"]
                doc["start"] = ["type":"session.create", "session":["model":"{{model}}", "instructions":"{{instructions}}", "audio":["input":["format":["type":"pcm","rate":16000]], "output":["voice":"{{voice}}", "format":["type":"pcm_s16le","rate":24000]]], "tools":[]]]
            } else {
                doc["start"] = ["type":"session.start", "model":"{{model}}", "instructions":"{{instructions}}"]
            }
            doc["append"] = ["type":open ? "session.input_audio.append" : seed ? "input_audio_buffer.append" : "audio.append", "audio":"{{audio}}"]
            doc["mute"] = ["type":open ? "session.input_audio.mute" : seed ? "input_audio_mute.commit" : "audio.mute"]
            doc["unmute"] = ["type":open ? "session.input_audio.unmute" : seed ? "input_audio_unmute.commit" : "audio.unmute"]
            var events = [rule("ready",open ? "session.started" : seed ? "session.created" : "ready"), rule("error","error"), rule("closed","session.closed"), rule("closed","session.finished"),
                          rule("audio",open ? "session.output_audio.delta" : seed ? "response.output_audio.delta" : "audio.delta",path:"delta"),
                          rule("userText",open ? "session.input_transcript.delta" : seed ? "conversation.item.input_audio_transcription.delta" : "input.text",path:"delta"),
                          rule("assistantText",open ? "session.output_transcript.delta" : seed ? "response.output_text.delta" : "output.text",path:"delta")]
            if open { events.append(rule("delegation","session.delegation.created",path:"delegation.id")) }
            if seed {
                var final = rule("userText","conversation.item.input_audio_transcription.completed",path:"transcript"); final["final"] = true
                events += [final,rule("inputStarted","conversation.item.input_audio_transcription.started"),rule("outputStarted","response.output_audio.started"),rule("outputDone","response.output_audio.done"),rule("interrupted","response.canceled"),["kind":"error","match":["type":"response.done","response.status":"failed"]]]
            }
            doc["events"] = events
        }
        return String(decoding: try! JSONSerialization.data(withJSONObject: doc, options:[.prettyPrinted,.sortedKeys]),as:UTF8.self)
    }
}
