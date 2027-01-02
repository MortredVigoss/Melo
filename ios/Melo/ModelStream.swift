import Foundation

/// Tells the reply's background allowance that data has arrived from the model
/// (ReplyBackgroundLifetime.advance). Set for the whole reply, so the requests of its
/// members and checks count too.
enum ReplyActivity {
    @TaskLocal static var received: (@MainActor @Sendable () -> Void)?
}
/// Passes received events on, at most one a second. Only the arrival of an event calls it:
/// a request that receives nothing reports nothing.
struct ReceivedEvents {
    static let interval: TimeInterval = 1
    private var reported = -TimeInterval.infinity
    mutating func arrived(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) async {
        guard let report = ReplyActivity.received, now - reported >= Self.interval else { return }
        reported = now
        await report()
    }
}

/// Reads the event stream of one API-key model request (Chat Completions or
/// Anthropic Messages) and puts it together again as the JSON the same request
/// returns without streaming, so everything after the request is one code path.
/// The text so far is available while the stream runs; tool arguments are not
/// shown and nothing is executed before the stream has ended properly.
///
/// The rules for an OpenAI-compatible stream are the desktop's
/// (`readChatCompletionsSseResponse` in src/providers/streams.js): a stream is
/// complete at `[DONE]` or once a finish reason has arrived, a tool call
/// requires a matching finish reason. Fragments may repeat an identity, never
/// change it. Anthropic blocks must close before `message_stop`, as on the
/// desktop (src/providers/anthropic.js).
struct ModelStreamDecoder {
    static let maxToolArgumentCharacters = 256 * 1024
    let anthropic: Bool
    /// The reply text received so far.
    private(set) var text = ""
    /// A tool call has started: the text is then not an answer and is not shown as a draft.
    private(set) var hasTools = false
    /// Counts the events read, so a caller can tell when there is something new.
    private(set) var revision = 0
    private(set) var closed = false
    private var line = Data()
    private var eventLines = [String]()
    private var bytes = 0
    private var receipt = [String: Any]()
    private var calls = [Int: [String: Any]]()
    private var blocks = [Int: [String: Any]]()
    private var sealedBlocks = Set<Int>()
    private var partialInput = [Int: String]()
    private(set) var reportedAppearance: ReasoningAppearance?
    private var reasoning = ""
    private var finishReason: String?
    private var usage = [String: Any]()

    init(anthropic: Bool) {
        self.anthropic = anthropic
    }

    private static let invalid = MeloError.message("模型响应格式无效，未保存为完整回答。")
    private static let interrupted = MeloError.message("模型流中断，未保存为完整回答。")
    private static let oversized = MeloError.message("响应超过当前版本的容量限制。")

    mutating func accept(_ byte: UInt8, maxBytes: Int = 8 * 1024 * 1024) throws {
        bytes += 1
        guard bytes <= maxBytes else { throw Self.oversized }
        guard byte == 10 else { line.append(byte); return }
        // A line is decoded whole, so a character split across network chunks is never cut.
        guard let decoded = String(data: line, encoding: .utf8) else { throw Self.invalid }
        line.removeAll(keepingCapacity: true)
        let value = decoded.hasSuffix("\r") ? String(decoded.dropLast()) : decoded
        if value.isEmpty { try dispatch() }
        else if value.hasPrefix("data:") { eventLines.append(String(value.dropFirst(5)).trimmingCharacters(in: .whitespaces)) }
        // `event:` lines and `:` comments (keep-alives) carry nothing the reply needs.
    }

    private mutating func dispatch(atEOF: Bool = false) throws {
        guard !eventLines.isEmpty else { return }
        let data = eventLines.joined(separator: "\n"); eventLines.removeAll(keepingCapacity: true)
        guard !closed else { throw Self.invalid }
        if data == "[DONE]" {
            guard !anthropic else { throw Self.invalid }
            closed = true; return
        }
        guard let value = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any] else {
            if atEOF { throw URLError(.networkConnectionLost) }
            throw Self.invalid
        }
        let metadata = anthropic ? value["message"] as? [String: Any] ?? value : value
        for envelope in [value, metadata] where envelope["error"] != nil && !(envelope["error"] is NSNull) {
            throw ModelServiceFailure(message: Self.interrupted.localizedDescription, codes: Network.errorCodes(envelope))
        }
        if anthropic { try Network.checkAnthropicRecord(value,stream:true) }
        else { _ = try Network.chatChoices(value,openStream:true) }
        if let tier = ReasoningAppearance.reported(metadata) { reportedAppearance = tier }
        revision += 1
        if anthropic { try anthropicEvent(value) } else { try chatEvent(value) }
    }

    private mutating func chatEvent(_ value: [String: Any]) throws {
        for key in ["id", "model"] { if let v = value[key] as? String, !v.isEmpty { receipt[key] = v } }
        if let u = value["usage"] as? [String: Any] { usage = u }
        guard value["choices"] == nil || value["choices"] is [[String: Any]] else { throw Self.invalid }
        for choice in value["choices"] as? [[String: Any]] ?? [] where (choice["index"] as? Int ?? 0) == 0 {
            guard choice["delta"] == nil || choice["delta"] is NSNull || choice["delta"] is [String: Any],
                  choice["finish_reason"] == nil || choice["finish_reason"] is NSNull || choice["finish_reason"] is String else { throw Self.invalid }
            let reason = choice["finish_reason"] as? String ?? ""
            let delta = choice["delta"] as? [String: Any] ?? [:]
            guard finishReason == nil || (delta.isEmpty && reason.isEmpty) else { throw Self.invalid }
            try appendChoice(delta)
            if !reason.isEmpty { finishReason = reason }
        }
    }

    private mutating func appendChoice(_ delta: [String: Any]) throws {
        let part = delta["content"] as? String ?? ""
        text += part
        reasoning += delta["reasoning_content"] as? String ?? ""
        guard delta["tool_calls"] == nil || delta["tool_calls"] is NSNull || delta["tool_calls"] is [[String: Any]] else { throw Self.invalid }
        for fragment in delta["tool_calls"] as? [[String: Any]] ?? [] {
            guard fragment["index"] == nil || fragment["index"] is Int,
                  fragment["id"] == nil || fragment["id"] is NSNull || fragment["id"] is String,
                  fragment["type"] == nil || fragment["type"] as? String == "function",
                  fragment["function"] == nil || fragment["function"] is [String: Any] else { throw Self.invalid }
            let index = fragment["index"] as? Int ?? calls.count
            guard index >= 0, index < 1024 else { throw Self.invalid }
            hasTools = true
            var row = calls[index] ?? ["type": "function"]
            if let id = fragment["id"] as? String, !id.isEmpty {
                if let prior = row["id"] as? String, prior != id { throw Self.invalid }
                row["id"] = id
            }
            var function = row["function"] as? [String: Any] ?? ["name": "", "arguments": ""]
            let part = fragment["function"] as? [String: Any] ?? [:]
            guard part["name"] == nil || part["name"] is NSNull || part["name"] is String,
                  part["arguments"] == nil || part["arguments"] is String else { throw Self.invalid }
            if let name = part["name"] as? String, !name.isEmpty {
                if let prior = function["name"] as? String, !prior.isEmpty, prior != name { throw Self.invalid }
                function["name"] = name
            }
            if let arguments = part["arguments"] as? String {
                let joined = (function["arguments"] as? String ?? "") + arguments
                guard joined.utf16.count <= Self.maxToolArgumentCharacters else { throw Self.oversized }
                function["arguments"] = joined
            }
            row["function"] = function; calls[index] = row
        }
    }

    private mutating func anthropicEvent(_ value: [String: Any]) throws {
        switch value["type"] as? String {
        case "message_start":
            guard finishReason == nil else { throw Self.invalid }
            receipt = value["message"] as? [String: Any] ?? [:]
            usage = receipt["usage"] as? [String: Any] ?? [:]
        case "content_block_start":
            guard finishReason == nil, let index = value["index"] as? Int, index >= 0, index < 1024, let block = value["content_block"] as? [String: Any], blocks[index] == nil else { throw Self.invalid }
            blocks[index] = block
            if block["type"] as? String == "tool_use" { hasTools = true }
            if block["type"] as? String == "text" {
                let part = block["text"] as? String ?? ""
                text += part
            }
        case "content_block_delta":
            guard finishReason == nil, let index = value["index"] as? Int, !sealedBlocks.contains(index), var block = blocks[index], let delta = value["delta"] as? [String: Any] else { throw Self.invalid }
            switch delta["type"] as? String {
            case "text_delta":
                guard block["type"] as? String == "text" else { throw Self.invalid }
                let part = delta["text"] as? String ?? ""; text += part; block["text"] = (block["text"] as? String ?? "") + part
            case "input_json_delta":
                guard block["type"] as? String == "tool_use", (block["input"] as? [String:Any])?.isEmpty == true,
                      let part = delta["partial_json"] as? String else { throw Self.invalid }
                let joined = partialInput[index, default: ""] + part
                guard joined.utf16.count <= Self.maxToolArgumentCharacters else { throw Self.oversized }
                partialInput[index] = joined
            case "thinking_delta": block["thinking"] = (block["thinking"] as? String ?? "") + (delta["thinking"] as? String ?? "")
            case "signature_delta": block["signature"] = (block["signature"] as? String ?? "") + (delta["signature"] as? String ?? "")
            default: break
            }
            blocks[index] = block
        case "content_block_stop":
            guard finishReason == nil, let index = value["index"] as? Int, blocks[index] != nil,
                  sealedBlocks.insert(index).inserted else { throw Self.invalid }
        case "message_delta":
            if let reason = (value["delta"] as? [String: Any])?["stop_reason"] as? String, !reason.isEmpty {
                // A syntactically valid prefix is not a complete argument
                // stream. Every tool and companion block must be sealed.
                guard finishReason == nil, sealedBlocks.count == blocks.count else { throw Self.invalid }
                finishReason = reason
            }
            usage.merge(value["usage"] as? [String: Any] ?? [:]) { _, new in new }
        case "message_stop":
            guard finishReason != nil else { throw MeloError.message("模型未完成回复。") }
            closed = true
        case "error": throw Self.interrupted
        default: break
        }
    }

    /// The whole reply as non-streamed JSON. Throws when the stream stopped before its end:
    /// a reply that was cut is never handed on as an answer, and its tool calls are not run.
    mutating func finish() throws -> Data {
        if !line.isEmpty {
            guard String(data: line, encoding: .utf8) != nil else { throw URLError(.networkConnectionLost) }
            try accept(10)
        }
        try dispatch(atEOF: true)
        guard closed || (!anthropic && finishReason != nil) else { throw URLError(.networkConnectionLost) }
        let toolReason = anthropic ? "tool_use" : "tool_calls"
        if (finishReason == toolReason) != hasTools {
            if let reason = finishReason, ["length", "max_tokens"].contains(reason) {
                throw MeloError.message("模型的回复达到了输出长度上限（\(reason)），未保存为完整回答。")
            }
            throw Self.invalid
        }
        if anthropic {
            for (index, raw) in partialInput where !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                // A tool that takes no arguments streams none: its block keeps the `input` it started with.
                guard let object = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] else { throw MeloError.message("模型工具参数不完整，未执行。") }
                blocks[index]?["input"] = object
            }
            receipt["content"] = blocks.keys.sorted().compactMap { blocks[$0] }
            receipt["stop_reason"] = finishReason
        } else {
            var message: [String: Any] = ["role": "assistant", "content": text]
            if hasTools {
                message["tool_calls"] = calls.keys.sorted().compactMap { calls[$0] }.map { call -> [String: Any] in
                    var call = call
                    var function = call["function"] as? [String: Any] ?? [:]
                    if (function["arguments"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { function["arguments"] = "{}" }
                    call["function"] = function
                    return call
                }
            }
            if !reasoning.isEmpty { message["reasoning_content"] = reasoning }
            receipt["choices"] = [["index": 0, "message": message, "finish_reason": finishReason ?? ""] as [String: Any]]
        }
        if !usage.isEmpty { receipt["usage"] = usage }
        return try JSONSerialization.data(withJSONObject: receipt)
    }
}
