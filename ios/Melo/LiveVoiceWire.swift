import Foundation
import NaturalLanguage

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
        let fact = #"^(?:(?:什么是|为什么|解释一下|简单解释|介绍一下)"# + term + "|" + term + #"(?:是什么|是什么意思|的首都是哪里|为什么是蓝色的)|(?:what (?:is|are)|who was|what does|why (?:is|are|do|does)|how (?:does|do)|explain|define) (?:the capital of )?"# + term + ")$"
        // Leave dated facts or an additional instruction to the normal research route.
        let contextual = #"今天|明天|实时|现在|价格|行情|第[一二三四五六七八九0-9]+个|我的|他的|她的|这个|那个|上次|再来|几度|下雨|天气|谁是现任|\b(?:my|your last|his|her|this|that|current\w*|today|tomorrow|now|live|weather|temperature|forecast|and|or|should i)\b"#
        guard text.range(of:contextual,options:[.regularExpression,.caseInsensitive]) == nil else { return false }
        if [arithmetic,translation].contains(where: { text.range(of:$0,options:.regularExpression) != nil }) { return true }
        let personal = #"我|你|您|他们|她们|家人|孩子|本人|\b(?:i|me|we|us|you|mine|ours|our|your|someone)\b"#
        return text.range(of:personal,options:.regularExpression) == nil && text.range(of:fact,options:.regularExpression) != nil
    }
    private static func permitsConversation(_ text: String) -> Bool {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters)).lowercased()
        if ordinaryQuestion(value) { return true }
        let patterns = [
            #"^(你好呀?|您好|早上好|晚上好|晚安|早安|谢谢你?|很高兴认识你|你好吗|你今天(过得)?怎么样|聊聊天[吧呀]?|陪我聊(聊|天)[吧呀]?|(?:给我)?(?:讲|说|来)(?:一)?个(?:简短的|有趣的|冷)?笑话[吧呀]?|给我加加油|鼓励我一下)$"#,
            #"^(hi|hello|hey|good (morning|afternoon|evening|night)|thank you|thanks|how are you( doing)?|let.s chat|tell me a (short |funny |dad )?joke|cheer me up|say something encouraging)$"#,
            #"^(こんにちは|こんばんは|ありがとう|안녕하세요|고마워|hola|buenos días|gracias|cuéntame un chiste)$"#,
        ]
        let conversation =
            #"^(?:早啊|嗨|哈[喽啰]|好久不见|今天有点累|我有点无聊|我有点累[了啦]?|陪我说说话|我今天(?:很)?开心|和我聊(?:聊|会儿)(?:天)?[吧呀]?|我今天有点累[，,]?陪我聊(?:聊|会儿)(?:天)?[吧呀]?|how.s (?:your day|it going)|nice to (?:see|meet) you|i(?:.m| am) (?:a little )?(?:tired|bored|happy)|can we (?:just )?(?:chat|talk)(?: for a (?:bit|while))?)$"#
        if value.range(of: conversation, options: .regularExpression) != nil { return true }
        if patterns.contains(where: { value.range(of: $0, options: .regularExpression) != nil }) { return true }
        // Wording can vary. Only expand a known social topic, never a generic imperative.
        // Mixed, referential, time-sensitive and sensitive tasks take the ordinary Agent path.
        let unsafe =
            #"邮件|回复|转发|消息|发给|付款|转账|购买|预订|预定|取消|删除|文件|密码|确认|授权|查|搜索|诊断|用药|自杀|报警|计划|证明|计算|分析|比较|之前|刚才|上面|那[个位封条件]|send|reply|book|pay|delete|search|email|message|diagnos|suicid|emergency|medicat|confirm|calculat|compar|plan|earlier|previous|that one|\b(and then|also|then)\b"#
        if value.range(of: unsafe, options: .regularExpression) != nil { return false }
        guard !value.contains(where: { ",，;；。!?！？\n".contains($0) }) else { return false }
        let topic = #"聊天|开心|笑话|早上好|晚安|无聊|鼓励|心情|闲聊|\b(chat|joke|bored|greeting|cheer|small talk)\b"#
        guard value.range(of: topic, options: .regularExpression) != nil else { return false }
        let language: NLLanguage =
            value.range(of: #"[\p{Han}]"#, options: .regularExpression) == nil ? .english : .simplifiedChinese
        let examples =
            language == .english
            ? [
                "I am bored and feel like chatting", "tell me something funny", "can we chat for a little while",
                "please cheer me up",
            ] : ["想陪你聊会儿天", "我无聊想找你聊聊天", "我想听一个好笑的笑话", "我心情不好想听一句鼓励"]
        guard let embedding = NLEmbedding.sentenceEmbedding(for: language) else { return false }
        return examples.contains { embedding.distance(between: value, and: $0) < 0.28 }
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
