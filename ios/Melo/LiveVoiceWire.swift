import Foundation
import NaturalLanguage

enum LiveVoiceRoute {
    // A provider can speak, but cannot attest to work performed with Melo's tools.
    static func permitsSpokenAnswer(_ text: String) -> Bool {
        let actionClaim =
            #"已.{0,7}(发送|寄出|转账|付款|删除|下单|预订)|(?:邮件|消息|订单).{0,4}(已发|发出|处理好了)|(?:I(?:'ve| have| already)?|successfully)\s+(?:sent|emailed|deleted|purchased|booked|paid|transferred)\b|(?:env[ií]é|he enviado|予約しました|送信しました|보냈습니다)"#
        return text.range(of: actionClaim, options: [.regularExpression, .caseInsensitive]) == nil
    }

    // Only self-contained social turns can be delivered without the Agent. Anchoring the
    // entire utterance prevents a greeting prefix or a short confirmation hiding an action.
    static func permitsDirect(_ text: String) -> Bool {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters)).lowercased()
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
    case delegate, done, closed, failed, ignore
}

enum LiveVoiceWire {
    static let handoff = "handoff_to_melo"
    static func start(_ p: LiveVoiceProfile) -> [String: Any] {
        let instructions =
            "Reply briefly in the speaker’s language, in one complete sentence. Delegate requests requiring an action, private information, current facts, tools, or complex reasoning to the Melo Agent. Never claim to have taken an action."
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
