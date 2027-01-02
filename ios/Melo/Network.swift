import Foundation

final class NoRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
enum Network {
    struct ExtensionUnavailable: Error {}
    /// A context-length rejection; the loop condenses older tool outputs and retries once.
    static func contextLimitError(_ data: Data) -> RequestTooLarge? {
        guard data.count <= 16_384, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let error = json["error"] as? [String: Any] else { return nil }
        let code = (error["code"] as? String ?? "").lowercased()
        let message = (error["message"] as? String ?? "").lowercased()
        guard ["context_length_exceeded", "max_tokens_exceeded", "prompt_too_long"].contains(code) || ["maximum context length", "context window", "prompt is too long", "input is too long"].contains(where: { message.contains($0) }) else { return nil }
        return RequestTooLarge(message: "对话或引用资料超出此模型的上下文上限。请减少资料、缩短本次输入，或新建对话；原记录已保留。")
    }
    // Keep diagnostic codes, not the provider's arbitrary message or echoed request data.
    /// The codes a service names in an error answer, for the retry rule only (shared/agent/modelRetry.js).
    static func errorCodes(_ object: [String: Any]?) -> [String] {
        let inner = (object?["response"] as? [String: Any])?["error"] as? [String: Any]
        let error = object?["error"] as? [String: Any] ?? inner ?? object
        return ["code", "type"].compactMap { error?[$0] as? String }
    }
    static func serviceFailure(_ http: HTTPURLResponse, data: Data, message: String) -> ModelServiceFailure {
        ModelServiceFailure(message: message, status: http.statusCode, codes: errorCodes((try? JSONSerialization.jsonObject(with: data)) as? [String: Any]),
                            retryAfterMs: http.value(forHTTPHeaderField: "Retry-After").flatMap(Double.init).map { $0 * 1000 })
    }
    static func rejectionDetail(_ data: Data) -> String {
        guard data.count <= 16_384, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = object["error"] as? [String: Any] else { return "" }
        let fields = ["code", "param"].compactMap { field -> String? in
            guard let value = error[field] as? String, value.count <= 100,
                  value.range(of: #"^[A-Za-z][A-Za-z0-9_.\[\]-]*$"#, options: .regularExpression) != nil,
                  !value.hasPrefix("sk-"), !value.hasPrefix("eyJ") else { return nil }
            return "\(field)=\(value)"
        }
        return fields.isEmpty ? "" : "（" + fields.joined(separator: "，") + "）"
    }
    static let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)
    static func endpoint(_ value: String) throws -> URL {
        guard let url = URL(string: value.trimmingCharacters(in: .whitespacesAndNewlines)), url.scheme == "https", url.host != nil, url.user == nil, url.password == nil, url.fragment == nil else { throw MeloError.message("请输入完整的 HTTPS 服务地址。") }
        return url
    }
    static func syncExtension(_ endpoint: String, name: String) throws -> URL {
        let base = try self.endpoint(endpoint)
        let suffix = base.lastPathComponent == "mobile-sync" ? name + "-sync" : name
        return base.deletingLastPathComponent().appendingPathComponent(suffix)
    }
    static func post(_ url: URL, token: String, body: Data, session: URLSession = Network.session, headers: [String: String] = [:], maxBytes: Int = 8 * 1024 * 1024, timeout: TimeInterval = 120, optionalExtension: Bool = false, usageModel: String? = nil) async throws -> Data {
        let parsed = LoopTrace.current == nil ? nil : (try? JSONSerialization.jsonObject(with:body)) as? [String: Any]
        if let parsed, parsed["model"] != nil {
            return try await LoopTrace.model(purpose:"provider",input:parsed,snapshot:{ (try? JSONSerialization.jsonObject(with:$0)) ?? ["unparsed":true] }) {
                await LoopTrace.providerPayload(parsed)
                return try await postWithTrace(url,token:token,body:body,session:session,headers:headers,maxBytes:maxBytes,timeout:timeout,optionalExtension:optionalExtension,usageModel:usageModel)
            }
        }
        return try await postWithTrace(url,token:token,body:body,session:session,headers:headers,maxBytes:maxBytes,timeout:timeout,optionalExtension:optionalExtension,usageModel:usageModel)
    }
    private static func postWithTrace(_ url: URL, token: String, body: Data, session: URLSession, headers: [String: String], maxBytes: Int, timeout: TimeInterval, optionalExtension: Bool, usageModel: String?) async throws -> Data {
        if usageModel != nil { try await PhoneExecutionScope.dispatch.authorize(["image_generation"]) }
        let usageReservation = try usageModel.map { try NativeUsageBudget.begin(endpoint:url.absoluteString,key:token,model:$0,reserve:["images":1]) } ?? NativeUsageBudget.beginRequest(url, token:token, body:body)
        var usageFinished = false
        defer { if !usageFinished { try? usageReservation?.settle(status: Task.isCancelled ? "cancelled" : "failed") } }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if headers["x-api-key"] == nil { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        request.httpBody = body
        if usageModel != nil {
            // Reserving the budget and encoding the request can take time.
            // Check the live plan again before crossing the billing boundary.
            try await PhoneExecutionScope.dispatch.authorize(["image_generation"])
            PictureDispatch.current?.sending()
        }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw MeloError.message("服务未返回有效响应。") }
        if usageModel != nil { PictureDispatch.current?.received(status: http.statusCode) }
        if LoopTrace.current?.model == true { LoopTrace.emit("model.provider.receipt",["httpStatus":http.statusCode],payload:(try? JSONSerialization.jsonObject(with:data))) }
        try validateResponse(http, data: data, optionalExtension: optionalExtension)
        guard data.count <= maxBytes else { throw MeloError.message("响应超过当前版本的容量限制。") }
        let imageCount = usageModel == nil ? nil : ((try? JSONSerialization.jsonObject(with:data)) as? [String:Any])?["data"] as? [[String:Any]]
        try usageReservation?.settle(data, quantities:imageCount.map { ["images":Double($0.count)] } ?? [:]); usageFinished = true
        return data
    }
    /// What an HTTP status means for a request, with the server's own explanation where it gave one.
    static func validateResponse(_ http: HTTPURLResponse, data: Data, optionalExtension: Bool = false) throws {
        if optionalExtension && http.statusCode == 404 { throw ExtensionUnavailable() }
        guard (200..<300).contains(http.statusCode) else {
            if [400, 413, 422].contains(http.statusCode), let contextError = contextLimitError(data) { throw contextError }
            switch http.statusCode {
            case 400, 422: throw MeloError.message("服务拒绝了本次请求（\(http.statusCode)）\(rejectionDetail(data))，请检查所选模型、工具或输入内容；原记录已保留。")
            case 413: throw RequestTooLarge(message: "资料超过服务容量限制（413），原记录已保留。请先导出备份，再减少同步资料或本次输入。")
            case 401, 403: throw MeloError.message("服务拒绝了登录凭证，请检查设置中的密钥。")
            case 409: throw MeloError.message("同步内容发生冲突，原有记录已保留。")
            case 429: throw serviceFailure(http, data: data, message: "请求过于频繁或额度不足，请稍后重试。")
            default: throw serviceFailure(http, data: data, message: "服务暂时不可用（\(http.statusCode)），记录已保存在手机。")
            }
        }
    }

    /// One model request that asks for a streamed reply, so its text can be shown while it is written
    /// (from codex/reply-latency-20261109). A server that answers with plain JSON is read as before.
    /// The stream is put together again as the JSON of a non-streamed reply (ModelStreamDecoder), so
    /// the caller handles both the same way. `onText` receives the text so far, at most ten times a
    /// second, and an empty string once a tool call starts. Never retried: a second request could be
    /// charged twice.
    static func streamPost(_ url: URL, token: String, body: Data, toolNames: [String], anthropic: Bool, session: URLSession = Network.session, headers: [String: String] = [:], timeout: TimeInterval = 120,
                           onAppearance: (@MainActor (ReasoningAppearance) -> Void)? = nil, onText: (@MainActor (String) -> Void)? = nil) async throws -> (data: Data, firstEventMs: Double?, firstTextMs: Double?) {
        let parsed = LoopTrace.current == nil ? nil : (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        if let parsed, parsed["model"] != nil {
            return try await LoopTrace.model(purpose: "provider", input: parsed, snapshot: { (try? JSONSerialization.jsonObject(with: $0.data)) ?? ["unparsed": true] }) {
                await LoopTrace.providerPayload(parsed)
                return try await streamWithTrace(url, token: token, body: body, toolNames: toolNames, anthropic: anthropic, session: session, headers: headers, timeout: timeout, onAppearance: onAppearance, onText: onText)
            }
        }
        return try await streamWithTrace(url, token: token, body: body, toolNames: toolNames, anthropic: anthropic, session: session, headers: headers, timeout: timeout, onAppearance: onAppearance, onText: onText)
    }
    private static func streamWithTrace(_ url: URL, token: String, body: Data, toolNames: [String], anthropic: Bool, session: URLSession, headers: [String: String], timeout: TimeInterval,
                                        onAppearance: (@MainActor (ReasoningAppearance) -> Void)?, onText: (@MainActor (String) -> Void)?) async throws -> (data: Data, firstEventMs: Double?, firstTextMs: Double?) {
        try await PhoneExecutionScope.dispatch.authorize(toolNames)
        let usageReservation = try NativeUsageBudget.beginRequest(url, token:token, body:body)
        var usageFinished = false
        defer { if !usageFinished { try? usageReservation?.settle(status: Task.isCancelled ? "cancelled" : "failed") } }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream, application/json", forHTTPHeaderField: "Accept")
        if headers["x-api-key"] == nil { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        request.httpBody = body
        let started = ProcessInfo.processInfo.systemUptime
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw MeloError.message("服务未返回有效响应。") }
        let succeeded = (200..<300).contains(http.statusCode)
        let streaming = succeeded && (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased().contains("text/event-stream")
        var data = Data(), decoder = ModelStreamDecoder(anthropic: anthropic)
        var firstEvent: Double?, firstText: Double?, lastSent = -1.0, lastText = "", revision = 0, received = ReceivedEvents()
        for try await byte in bytes {
            try Task.checkCancellation()
            guard streaming else {
                data.append(byte)
                // An error page is read only as far as its explanation can reach.
                guard data.count <= (succeeded ? 8 * 1024 * 1024 : 16_384) else {
                    if succeeded { throw MeloError.message("响应超过当前版本的容量限制。") }
                    break
                }
                continue
            }
            let priorAppearance = decoder.reportedAppearance
            try decoder.accept(byte)
            // The decoder closes only on the provider's terminal event. A
            // choice finish reason can still be followed by a usage record.
            if decoder.closed {
                bytes.task.cancel()
                break
            }
            if let tier = decoder.reportedAppearance, tier != priorAppearance { await onAppearance?(tier) }
            guard revision != decoder.revision else { continue }
            revision = decoder.revision
            await received.arrived()
            let elapsed = (ProcessInfo.processInfo.systemUptime - started) * 1000
            if firstEvent == nil { firstEvent = elapsed; LoopTrace.received(text: false) }
            if firstText == nil && !decoder.text.isEmpty { firstText = elapsed; LoopTrace.received(text: true) }
            let visible = decoder.hasTools ? "" : decoder.text
            if visible != lastText && (lastSent < 0 || elapsed - lastSent >= 100 || decoder.hasTools) {
                lastText = visible; lastSent = elapsed
                await onText?(visible)
            }
        }
        try Task.checkCancellation()
        if !streaming, LoopTrace.current?.model == true { LoopTrace.emit("model.provider.receipt", ["httpStatus": http.statusCode], payload: (try? JSONSerialization.jsonObject(with: data))) }
        try validateResponse(http, data: data)
        guard streaming else { try usageReservation?.settle(data); usageFinished = true; return (data, nil, nil) }
        data = try decoder.finish()
        try usageReservation?.settle(data); usageFinished = true
        let visible = decoder.hasTools ? "" : decoder.text
        if visible != lastText { await onText?(visible) }
        if LoopTrace.current?.model == true { LoopTrace.emit("model.provider.receipt", ["httpStatus": http.statusCode, "streamed": true], payload: (try? JSONSerialization.jsonObject(with: data))) }
        return (data, firstEvent, firstText)
    }
    /// System line for API connections. Without tools it is byte-identical to
    /// the historical text; with tools it names them instead of denying them
    /// (the tool instructions end with the shared envelope note).
    static func systemLine(toolInstructions: String?) -> String {
        guard let toolInstructions else { return "你运行在 Melo 中，使用用户选择的Agent身份与回复要求。你当前在 iPhone 上，可以分析用户提供的图片与文字；不能声称已经操作电脑、读取未提供的文件或执行工具。\n" }
        return "你运行在 Melo 中，使用用户选择的Agent身份与回复要求。你当前在 iPhone 上，可以分析用户提供的图片与文字，并可以调用下面提供的手机工具；除这些工具外不能声称已经操作电脑、读取未提供的文件或执行其他工具。\n" + toolInstructions + "\n"
    }
    /// Provider-reported input tokens of one response (chat-completions or Anthropic, cache reads included).
    static func usageNumber(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, number.doubleValue.isFinite, number.doubleValue >= 0 else { return nil }
        return Int(min(1_000_000_000, number.doubleValue))
    }
    static func usageInputTokens(_ receipt: [String: Any]?) -> Int? {
        guard let usage = receipt?["usage"] as? [String: Any] else { return nil }
        if let input = usageNumber(usage["input_tokens"]) {
            return input + (usageNumber(usage["cache_read_input_tokens"]) ?? 0) + (usageNumber(usage["cache_creation_input_tokens"]) ?? 0)
        }
        return usageNumber(usage["prompt_tokens"])
    }

    /// A Chat Completions assistant message whose tool calls all carry an id. Some OpenAI-compatible
    /// servers send `tool_calls` without one. Such a call used to be dropped by `chatToolCalls`, and the
    /// reply then ended as "模型未完成回复（tool_calls）" (2026-11-10). A missing id becomes `call_<n>`,
    /// counted across the rounds of the reply as on the desktop (functionCalling.js `synthesizeId`), so
    /// it is unique within the reply. The returned message is also the one the next request echoes, so
    /// every result pairs with its call. `used` holds every id of the reply so far, given or made here.
    static func identifiedToolCalls(_ message: [String: Any], used: inout Set<String>) -> [String: Any] {
        guard var calls = message["tool_calls"] as? [[String: Any]], !calls.isEmpty else { return message }
        func given(_ call: [String: Any]) -> String? {
            guard let id = call["id"] as? String, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return id
        }
        for call in calls { if let id = given(call) { used.insert(id) } }
        for index in calls.indices where given(calls[index]) == nil {
            if let id = calls[index]["id"], !(id is String || id is NSNull) { continue }
            var n = used.count + 1
            while used.contains("call_\(n)") { n += 1 }
            calls[index]["id"] = "call_\(n)"; used.insert("call_\(n)")
        }
        var identified = message; identified["tool_calls"] = calls
        return identified
    }
    static func checkProviderError(_ value: [String:Any]) throws {
        if ["error","incomplete_details"].contains(where:{ key in
            guard let issue = value[key] else { return false }
            return !(issue is NSNull)
        }) {
            throw MeloError.message("模型报告了错误，未采用该批结果。")
        }
    }

    // Validate the unmodified Chat Completions envelope on both transports.
    // Only an open event may report progress. Projection down to name and
    // arguments discards the provider's failure markers irreversibly.
    private static func checkChatRecord(_ value: [String:Any], progress: Bool = false) throws {
        try checkProviderError(value)
        guard let status = value["status"] else { return }
        guard let state = status as? String,
              state == "completed" || (progress && (state == "in_progress" || state == "queued")) else {
            throw MeloError.message("模型报告了错误，未采用该批结果。")
        }
    }

    private static func chatFragments(_ message: [String:Any], progress: Bool = false) throws -> [[String:Any]] {
        try checkChatRecord(message, progress:progress)
        let raw = message["tool_calls"]
        guard let calls = (raw is NSNull ? [] : raw ?? []) as? [[String:Any]] else {
            throw MeloError.message("模型工具参数不完整，未执行。")
        }
        for call in calls {
            try checkChatRecord(call, progress:progress)
            if let raw = call["function"] {
                guard let function = raw as? [String:Any] else { throw MeloError.message("模型工具参数不完整，未执行。") }
                try checkChatRecord(function, progress:progress)
            }
        }
        return calls
    }

    static func chatChoices(_ receipt: [String:Any], openStream: Bool = false) throws -> [[String:Any]] {
        guard let choices = (receipt["choices"] ?? []) as? [[String:Any]] else {
            throw MeloError.message("模型工具参数不完整，未执行。")
        }
        let progress = openStream && choices.allSatisfy { ($0["finish_reason"] as? String ?? "").isEmpty }
        try checkChatRecord(receipt, progress:progress)
        for choice in choices {
            try checkChatRecord(choice, progress:progress)
            for field in ["message","delta"] {
                guard let raw = choice[field], !(raw is NSNull) else { continue }
                guard let message = raw as? [String:Any] else { throw MeloError.message("模型工具参数不完整，未执行。") }
                _ = try chatFragments(message, progress:progress && field == "delta")
            }
        }
        return choices
    }

    static func checkAnthropicRecord(_ value:[String:Any], stream:Bool = false) throws {
        let records = [value] + ["message","content_block","delta"].compactMap { value[$0] as? [String:Any] }
        let closing = ["message_stop","content_block_stop"].contains(value["type"] as? String ?? "") ||
            records.contains { ($0["stop_reason"] as? String)?.isEmpty == false }
        let open = stream && !closing
        for record in records {
            try checkAnthropicPart(record,open:open)
            if let reason=record["stop_reason"] as? String, !reason.isEmpty,
               !["tool_use","end_turn","stop_sequence"].contains(reason) {
                if reason == "max_tokens" { throw MeloError.message("模型的回复达到了输出长度上限（max_tokens），未保存为完整回答。") }
                throw MeloError.message("模型未完成回复（\(String(reason.prefix(60)))），未执行。")
            }
            if let blocks=record["content"] as? [[String:Any]] {
                for block in blocks { try checkAnthropicPart(block,open:open) }
            }
        }
    }

    private static func checkAnthropicPart(_ record:[String:Any],open:Bool) throws {
        try checkChatRecord(record,progress:open)
        guard record["type"] as? String != "error",
              record["is_error"] == nil || record["is_error"] as? Bool == false else {
            throw MeloError.message("模型报告了错误，未采用该批结果。")
        }
    }

    static func validateToolInput(id: String, name: String, raw: Any?) throws {
        guard !JSText.trim(id).isEmpty, !JSText.trim(name).isEmpty,
              let text = raw as? String, text.utf16.count <= ModelStreamDecoder.maxToolArgumentCharacters,
              JSText.trim(text).isEmpty || (try? JSONSerialization.jsonObject(with:Data(text.utf8))) is [String:Any]
        else { throw MeloError.message("模型工具参数不完整，未执行。") }
    }
    // One throwing projection for Chat JSON and assembled SSE. Validate
    // before publishing a single call, never silently drop a malformed item.
    static func chatToolCalls(_ message: [String:Any], reason: String? = "tool_calls") throws -> [ResponsesFunctionCall] {
        let invalid = MeloError.message("模型工具内容和结束原因不符，未执行。")
        let raw = message["tool_calls"]
        if raw != nil && !(raw is NSNull) && !(raw is [[String:Any]]) { throw invalid }
        let calls = raw as? [[String:Any]] ?? []
        guard (reason == "tool_calls") == !calls.isEmpty else { throw invalid }
        var seen = Set<String>()
        return try calls.map { call in
            guard let id = call["id"] as? String, seen.insert(id).inserted,
                  call["error"] == nil || call["error"] is NSNull,
                  call["type"] == nil || call["type"] as? String == "function",
                  let fn = call["function"] as? [String:Any], let name = fn["name"] as? String else { throw invalid }
            guard let arguments = fn["arguments"] as? String else { throw invalid }
            try validateToolInput(id:id, name:name, raw:arguments)
            return ResponsesFunctionCall(callID:id, name:name, arguments:arguments)
        }
    }
    /// SSE and JSON both reach this boundary. Admit the whole turn or none
    /// of it. No default arguments or partial extraction from invalid blocks.
    static func anthropicToolCalls(_ content: [[String: Any]], stopReason: String?) throws -> [ResponsesFunctionCall] {
        let blocks = content.filter { $0["type"] as? String == "tool_use" }
        guard ["tool_use", "end_turn", "stop_sequence"].contains(stopReason ?? ""),
              (stopReason == "tool_use") == !blocks.isEmpty else {
            if stopReason == "max_tokens" { throw MeloError.message("模型的回复达到了输出长度上限（max_tokens），未保存为完整回答。") }
            throw MeloError.message("模型未完成回复（\(String((stopReason ?? "unknown").prefix(60)))），工具内容和结束原因不符，未执行。")
        }
        var ids = Set<String>()
        return try blocks.map { block in
            try checkAnthropicPart(block,open:false)
            guard let id = block["id"] as? String, !JSText.trim(id).isEmpty, ids.insert(id).inserted,
                  block["error"] == nil || block["error"] is NSNull,
                  let name = block["name"] as? String, !JSText.trim(name).isEmpty,
                  let input = block["input"] as? [String:Any] else {
                throw MeloError.message("模型工具参数不完整，未执行。")
            }
            let arguments = String(decoding:try JSONSerialization.data(withJSONObject:input),as:UTF8.self)
            guard arguments.utf16.count <= ModelStreamDecoder.maxToolArgumentCharacters else { throw MeloError.message("模型工具参数过长。") }
            return ResponsesFunctionCall(callID:id, name:name, arguments:arguments)
        }
    }
    /// The assistant message echoed back in a Chat Completions tool round:
    /// only `role`, `content` (string or null), `tool_calls` and, when the
    /// provider sent one, `reasoning_content` (DeepSeek-style). Extra fields
    /// such as `refusal: null`, `annotations`, `audio` or `function_call`
    /// make some providers reject the follow-up request.
    static func echoedAssistant(_ message: [String: Any]) -> [String: Any] {
        var row: [String: Any] = ["role": "assistant", "content": (message["content"] as? String).map { $0 as Any } ?? NSNull()]
        if let calls = message["tool_calls"] as? [[String: Any]], !calls.isEmpty { row["tool_calls"] = calls }
        if let reasoning = message["reasoning_content"] as? String, !reasoning.isEmpty { row["reasoning_content"] = reasoning }
        return row
    }
    /// Screenshot JPEGs of one round that fit the per-request byte budget
    /// (oldest dropped first); the dropped ones keep their caption text only.
    static func budgetedImages(_ results: [(callID: String, result: PhoneToolResult)]) -> [(url: String, jpeg: Data?)] {
        let images = results.compactMap { item in item.result.imageJPEG.map { (url: item.result.imageURL, jpeg: $0) } }
        let kept = WebPageText.keptImages(sizes: images.map(\.jpeg.count))
        return images.enumerated().map { ($0.element.url, kept[$0.offset] ? $0.element.jpeg : nil) }
    }
    /// Messages appended after a Chat Completions tool round: the assistant
    /// message (whitelisted), one tool message per call, then screenshots as a user message.
    static func chatToolRound(assistant: [String: Any], results: [(callID: String, result: PhoneToolResult)]) -> [[String: Any]] {
        var rows: [[String: Any]] = [echoedAssistant(assistant)]
        rows += results.map { ["role": "tool", "tool_call_id": $0.callID, "content": $0.result.output] as [String: Any] }
        rows += budgetedImages(results).map { image in
            image.jpeg.map { WebPageText.chatImageMessage(url: image.url, dataURL: WebPageText.dataURL(jpeg: $0)) } ?? ["role": "user", "content": WebPageText.caption(url: image.url)]
        }
        return rows
    }
    /// Messages appended after an Anthropic tool round: the assistant content
    /// verbatim and one user message of tool_result blocks (+ screenshot blocks).
    static func anthropicToolRound(assistant: [[String: Any]], results: [(callID: String, result: PhoneToolResult)]) -> [[String: Any]] {
        var blocks: [[String: Any]] = results.map { ["type": "tool_result", "tool_use_id": $0.callID, "content": $0.result.output] as [String: Any] }
        for image in budgetedImages(results) {
            if let jpeg = image.jpeg { blocks += WebPageText.anthropicImageBlocks(url: image.url, jpeg: jpeg) }
            else { blocks.append(["type": "text", "text": WebPageText.caption(url: image.url)]) }
        }
        return [["role": "assistant", "content": assistant], ["role": "user", "content": blocks]]
    }

    /// One reply on an API-key connection (chat-completions or Anthropic). The
    /// request body without tools is unchanged; with phone tools the turn runs
    /// through AgentLoop (same limits, budget, envelopes and finalize as the desktop).
    static func reply(messages: [ChatMessage], requestHistory: [ChatMessage]? = nil, endpoint: String, model: String, token: String, instructions: String = "", apiProtocol: String = "chat-completions", imageInputs: [ImageInput] = [], modelCapabilities: [String: Bool] = [:], tools: PhoneToolSet? = nil, session: URLSession = Network.session, budget: PhoneRunBudget? = nil, hooks: AgentLoopHooks = AgentLoopHooks(), onObservation: (@MainActor (ExecutionObservation) -> Void)? = nil, onStatus: (@MainActor (String) -> Void)? = nil) async throws -> ModelReply {
        if !imageInputs.isEmpty, modelCapabilities["vision"] == false { throw MeloError.message("此模型已设为不支持图片输入，请选择视觉模型或修改能力设置。") }
        try ConversationHistory.validateCurrentInput(messages.last(where: { $0.role == "user" })?.content ?? "", instructions: instructions)
        guard !token.isEmpty, !model.trimmingCharacters(in: .whitespaces).isEmpty else { throw MeloError.message("先在设置中填写模型服务和 API 密钥。") }
        let loopTools = (tools?.definitions.isEmpty ?? true) ? nil : tools?.loopTools
        let anthropic = apiProtocol == "anthropic"
        var body: [String: Any] = ["model": model, "stream": false, "messages": [["role": "system", "content": systemLine(toolInstructions: loopTools?.instructionsWithContract) + instructions]] + ImageRequestBody.chat(messages: messages, inputs: imageInputs, anthropic: anthropic, instructions: instructions)]
        var headers: [String: String] = [:]
        if anthropic {
            let original = body["messages"] as! [[String: Any]]
            body = ["model": model, "stream": false, "max_tokens": 8192, "system": original[0]["content"] ?? "", "messages": Array(original.dropFirst())]
            headers = ["x-api-key": token, "anthropic-version": "2023-06-01"]
        }
        if let loopTools {
            if anthropic { body["tools"] = loopTools.definitions.map(\.anthropicDefinition) }
            else { body["tools"] = loopTools.definitions.map(\.chatCompletionsDefinition); body["tool_choice"] = "auto" }
        }
        let url = try self.endpoint(endpoint)
        let transport = APIChatTransport(url: url, token: token, headers: headers, session: session, anthropic: anthropic, apiProtocol: apiProtocol, model: model, base: body, offersTools: loopTools != nil, onObservation: onObservation)
        // A continued reply starts with the request of the pass it was paused in; its stage is opened by that request.
        if hooks.resumeCursor == nil {
            transport.observation.stage(transport.observation.modelStageID, name: "模型请求", status: "running", output: "等待服务返回", model: model)
            await onObservation?(transport.observation)
        }
        var loopHooks = hooks
        if loopHooks.onStatus == nil { loopHooks.onStatus = onStatus }
        let runBudget = budget ?? PhoneRunBudget()
        let loop = AgentLoop(transport: transport, tools: loopTools, budget: runBudget, latestUserMessage: (requestHistory ?? messages).last(where: { $0.role == "user" })?.content ?? "", hooks: loopHooks)
        loop.goalHistory = requestHistory ?? messages
        do {
            let outcome = try await NativeUsageBudget.$taskID.withValue(NativeUsageBudget.taskID ?? runBudget.usageTaskID) { try await loop.run() }
            if outcome.stop != .answered {
                // Only a request that was still open is closed here. "Tool limit" used to be written for every
                // stop that was not the budget, a run of failed tools included, and "budget used up" for a
                // delivered write-up.
                transport.observation.stage(transport.observation.modelStageID, name: "模型请求", status: "completed", output: outcome.stop == .deliveredLimit ? "已到本轮上限，现有结果已整理成回答" : outcome.stop == .toolLimit ? "执行已停止，未继续请求模型" : "运行预算已用完，本轮停止")
                await onObservation?(transport.observation)
            }
            return ModelReply(text: outcome.text, sources: outcome.sources, searched: outcome.searched, completion: outcome.completion, choices: outcome.choices, work: outcome.work)
        } catch {
            let cancelled = error is CancellationError || (error as? URLError)?.code == .cancelled
            transport.observation.stage(transport.observation.modelStageID, name: "模型请求", status: cancelled ? "cancelled" : "failed", output: cancelled ? "请求已取消" : "未取得完整响应")
            await onObservation?(transport.observation)
            throw error
        }
    }
}

/// Chat-completions and Anthropic as single-round AgentLoop transports. Each
/// round re-renders the turn: the base body, then every tool round (assistant
/// echo, tool results first, this round's screenshots; earlier screenshots
/// reduced to their caption), then supplements as user text.
final class APIChatTransport: AgentModelTransport, @unchecked Sendable {
    let url: URL, token: String, headers: [String: String], session: URLSession
    let anthropic: Bool, apiProtocol: String, model: String
    let base: [String: Any]
    let metersBudget = true
    let offersTools: Bool
    let timeoutCap: TimeInterval = 120
    var observation = ExecutionObservation()
    let onObservation: (@MainActor (ExecutionObservation) -> Void)?

    init(url: URL, token: String, headers: [String: String], session: URLSession, anthropic: Bool, apiProtocol: String, model: String, base: [String: Any], offersTools: Bool, onObservation: (@MainActor (ExecutionObservation) -> Void)?) {
        self.url = url; self.token = token; self.headers = headers; self.session = session
        self.anthropic = anthropic; self.apiProtocol = apiProtocol; self.model = model
        self.base = base; self.offersTools = offersTools; self.onObservation = onObservation
    }

    /// Messages for one request: the base rows plus the rendered transcript.
    static func rendered(_ rows: [[String: Any]], transcript: [AgentTranscriptItem], anthropic: Bool) -> [[String: Any]] {
        var rows = rows
        for item in transcript {
            switch item {
            case .toolRound(let round, let results):
                let pairs = results.map { (callID: $0.call.callID, result: $0.phoneResult) }
                if anthropic {
                    let content: [[String: Any]]
                    if case .anthropic(let original) = round.echo { content = original }
                    else { content = (round.text.isEmpty ? [] : [["type": "text", "text": round.text]]) + round.calls.map { ["type": "tool_use", "id": $0.callID, "name": $0.name, "input": (try? JSONSerialization.jsonObject(with: Data($0.arguments.utf8))) ?? [:]] } }
                    rows = WebPageText.demotedAnthropicMessages(rows) + Network.anthropicToolRound(assistant: content, results: pairs)
                } else {
                    let message: [String: Any]
                    if case .chat(let original) = round.echo { message = original }
                    else { message = ["role": "assistant", "content": round.text, "tool_calls": round.calls.map { ["id": $0.callID, "type": "function", "function": ["name": $0.name, "arguments": $0.arguments]] }] }
                    rows = WebPageText.demotedChatMessages(rows) + Network.chatToolRound(assistant: message, results: pairs)
                }
            case .userText(let text):
                // Anthropic keeps strict turn order: the supplement joins the tool_result message, after its blocks.
                if anthropic, var last = rows.last, last["role"] as? String == "user", var blocks = last["content"] as? [[String: Any]] {
                    blocks.append(["type": "text", "text": text]); last["content"] = blocks; rows[rows.count - 1] = last
                } else { rows.append(["role": "user", "content": text]) }
            }
        }
        return rows
    }

    /// The loop pass of the last observed request and how many requests that pass has made.
    private var observedPass = -1, observedAttempt = 0
    /// Every tool call id of this reply so far (Network.identifiedToolCalls).
    private var toolCallIDs = Set<String>()
    func round(_ input: AgentLoopRequest) async throws -> AgentRound {
        guard input.goalReview == nil else { return try await exchange(input) }
        // Every model request of the reply has its own stage (ExecutionObservation.requestKey). They
        // used to share one, which stayed "running" through the tool rounds and closed for good with
        // the first answer.
        if input.iteration == observedPass { observedAttempt += 1 } else { observedPass = input.iteration; observedAttempt = 1 }
        let key = ExecutionObservation.requestKey(iteration: input.iteration, attempt: observedAttempt, continuation: input.continuation)
        if key != observation.requestKey { observation.beginRequest(key) }
        observation.stage(observation.modelStageID, name: "模型请求", status: "running", output: input.iteration > 0 ? "工具结果已返回，等待模型继续" : "等待服务返回", model: model)
        await onObservation?(observation)
        do { return try await exchange(input) }
        catch {
            // A request that ended in an error must not leave its stage "running": the loop may go on.
            // A cancelled request and one the budget refused are closed by the way the run itself ends.
            let cancelled = error is CancellationError || (error as? URLError)?.code == .cancelled || Task.isCancelled
            if !cancelled && !(error is PhoneBudgetReached) && !(error is PhoneDeadline.Reached) {
                observation.stage(observation.modelStageID, name: "模型请求", status: "failed", output: "未取得完整响应")
                await onObservation?(observation)
            }
            throw error
        }
    }
    private func exchange(_ input: AgentLoopRequest) async throws -> AgentRound {
        var body = input.scopedBody(base, responses: false, anthropic: anthropic)
        if let review = input.goalReview {
            let messages = review["messages"] as? [[String: Any]] ?? []
            let system = review["systemPrompt"] as? String ?? ""
            body = anthropic ? ["model": model, "stream": false, "max_tokens": input.outputLimit ?? 2048, "system": system, "messages": messages] : ["model": model, "stream": false, "messages": [["role": "system", "content": system]] + messages]
        } else if !input.transcript.isEmpty { body["messages"] = Self.rendered(body["messages"] as? [[String: Any]] ?? [], transcript: input.transcript, anthropic: anthropic) }
        if let allowance = try PhoneMemberLimits.outputAllowance(body: body, remaining: input.remainingTokens) {
            body["max_tokens"] = min(allowance, (body["max_tokens"] as? Int) ?? allowance)
        }
        if let limit = input.outputLimit { body["max_tokens"] = min(limit, (body["max_tokens"] as? Int) ?? limit) }
        // Every request asks for a stream: the answer's text is shown as a draft while it is written
        // (`input.onDraft`, set by the loop for the lead's own requests only), and each request records
        // when its first text arrived. A server that does not stream answers with JSON as before.
        body["stream"] = true
        let estimated = RequestSizeEstimate.tokens(try JSONSerialization.data(withJSONObject: body))
        let allowance = PhoneExecutionScope.budget?.outputLimit(inputTokens: estimated + 32, cap: body["max_tokens"] as? Int, phase: PhoneExecutionScope.phase)
        if let allowance { guard allowance > 0 else { throw PhoneBudgetReached() }; body["max_tokens"] = allowance }
        let payload = try JSONSerialization.data(withJSONObject: body)
        let meter = try PhoneModelMeter(estimate: RequestSizeEstimate.tokens(payload), outputLimit: allowance); defer { meter.finish() }
        // A check has no stage of its own (see `round`): it neither moves a stage nor shows a draft.
        let observed = input.goalReview == nil
        if observed, let tier = ReasoningAppearance.reported(body) {
            observation.reasoningAppearance = tier
            await onObservation?(observation)
        }
        let streamed = try await meter.sending { try await Network.streamPost(url, token: token, body: payload, toolNames: AgentLoopRequest.toolNames(body), anthropic: anthropic, session: session, headers: headers, timeout: max(1, min(timeoutCap, input.timeout)), onAppearance: { [self] tier in
            if observed { observation.reasoningAppearance = tier; onObservation?(observation) }
        }, onText: { [self] text in
            meter.arrived(text)
            if observed, !text.isEmpty {
                // `stage` changes nothing when the stage already says so: this publishes once per request.
                let before = observation.revision
                observation.stage(observation.modelStageID, name: "模型请求", status: "running", output: "正在接收模型输出", model: model)
                if observation.revision != before { onObservation?(observation) }
            }
            input.onDraft?(text)
        }) }
        let data = streamed.data
        if observed { observation.firstResponse(eventMs: streamed.firstEventMs, textMs: streamed.firstTextMs) }
        try Task.checkCancellation()
        let receipt = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        if observed, let receipt, let tier = ReasoningAppearance.reported(receipt), tier != observation.reasoningAppearance {
            observation.reasoningAppearance = tier
            await onObservation?(observation)
        }
        var finishReason: String?
        if let receipt, input.goalReview == nil {
            let choices = receipt["choices"] as? [[String: Any]]
            finishReason = anthropic ? receipt["stop_reason"] as? String : choices?.first?["finish_reason"] as? String
            observation.apiReceipt(receipt, transport: apiProtocol, finishReason: finishReason)
            await onObservation?(observation)
        }
        let usage = Network.usageInputTokens(receipt), estimate = RequestSizeEstimate.tokens(payload)
        meter.inputTokens = usage ?? estimate
        let usageObject = receipt?["usage"] as? [String: Any]
        let outputTokens = Network.usageNumber(usageObject?["output_tokens"]) ?? Network.usageNumber(usageObject?["completion_tokens"])
        meter.outputTokens = outputTokens ?? RequestSizeEstimate.tokens(data)
        if let error = receipt?["error"], !(error is NSNull) {
            // This complete JSON envelope contradicts itself. A transport retry
            // must not turn its rejected batch into a fresh model request.
            throw MeloError.message("模型返回的错误与结束状态冲突，未执行。")
        }
        if let receipt {
            if anthropic { try Network.checkAnthropicRecord(receipt) }
            else { _ = try Network.chatChoices(receipt) }
            let mayCall = input.goalReview == nil && (offersTools || input.internalDefinition != nil || input.internalJob != nil)
            let choice = (receipt["choices"] as? [[String: Any]])?.first
            var assistantMessage = choice?["message"] as? [String: Any] ?? [:]
            let assistantContent = receipt["content"] as? [[String: Any]] ?? []
            var calls = [ResponsesFunctionCall]()
            if anthropic {
                calls = try Network.anthropicToolCalls(assistantContent, stopReason: receipt["stop_reason"] as? String)
            } else if ["tool_calls", "stop", ""].contains(choice?["finish_reason"] as? String ?? "") {
                // Compatible Chat JSON servers may omit the reason or return stop.
                // The SSE decoder already required tool_calls before releasing any call.
                if let reason = choice?["finish_reason"], !(reason is String || reason is NSNull) {
                    throw MeloError.message("模型回复的结束原因无效，未执行。")
                }
                var ids = toolCallIDs
                assistantMessage = Network.identifiedToolCalls(assistantMessage, used: &ids)
                let hasCalls = (assistantMessage["tool_calls"] as? [[String: Any]])?.isEmpty == false
                calls = try Network.chatToolCalls(assistantMessage, reason: hasCalls ? "tool_calls" : choice?["finish_reason"] as? String)
                toolCallIDs = ids
            }
            if !calls.isEmpty {
                guard mayCall else { throw MeloError.message("模型未完成回复（\(anthropic ? "tool_use" : "tool_calls")），返回了未请求的工具调用。") }
                let text = anthropic ? assistantContent.filter { $0["type"] as? String == "text" }.compactMap { $0["text"] as? String }.joined() : assistantMessage["content"] as? String ?? ""
                observation.stage(observation.modelStageID, name: "模型请求", status: "completed", output: "模型返回完成 · 请求调用 \(calls.count) 个工具")
                await onObservation?(observation)
                return AgentRound(text: text, calls: calls, echo: anthropic ? .anthropic(assistantContent) : .chat(assistantMessage), inputTokens: usage, estimatedInputTokens: estimate, outputTokens: outputTokens, budgetAccounted: meter.accounted)
            }
        }
        struct Response: Decodable {
            struct Choice: Decodable {
                struct Message: Decodable { var content: String? }
                var message: Message
                var finish_reason: String?
            }
            var model: String?
            var choices: [Choice]
        }
        let response: Response
        do {
            if anthropic {
                struct Native: Decodable {
                    struct Block: Decodable { var type: String; var text: String? }
                    var content: [Block]; var model: String?; var stop_reason: String?
                }
                let native = try JSONDecoder().decode(Native.self, from: data)
                // The stop reason is judged below, with the chat-completions one. Thrown from inside this `do`,
                // its error was caught just below and reported as an invalid response format (2026-11-10).
                response = Response(model: native.model, choices: [.init(message: .init(content: native.content.filter { $0.type == "text" }.compactMap(\.text).joined()), finish_reason: ["end_turn", "stop_sequence"].contains(native.stop_reason ?? "") ? "stop" : native.stop_reason ?? "unknown")])
            } else { response = try JSONDecoder().decode(Response.self, from: data) }
        }
        catch { throw MeloError.message("模型响应格式无效，未保存为完整回答。") }
        let returned = response.model?.trimmingCharacters(in: .whitespacesAndNewlines)
        observation.returnedModel = returned?.isEmpty == false ? returned : nil
        guard let choice = response.choices.first else { throw MeloError.message("模型没有返回文字内容。") }
        if let reason = choice.finish_reason, !reason.isEmpty, reason != "stop" {
            // A reply cut at the output limit stays a failed request, as on the desktop: half an answer is
            // never saved as the answer. The failure now says what happened.
            if ["length", "max_tokens"].contains(reason) { throw MeloError.message("模型的回复达到了输出长度上限（\(reason)），未保存为完整回答。") }
            throw MeloError.message("模型未完成回复（\(String(reason.prefix(60)))），未保存为完整回答。")
        }
        guard let text = choice.message.content, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw MeloError.message("模型没有返回文字内容。") }
        if input.goalReview != nil { return AgentRound(text: text, inputTokens: usage, estimatedInputTokens: estimate, outputTokens: outputTokens, budgetAccounted: meter.accounted) }
        observation.stage(observation.modelStageID, name: "模型请求", status: "completed", output: "模型文字返回完成" + (observation.returnedModel.map { " · 服务返回模型：\($0)" } ?? " · 服务未报告模型标识"))
        observation.stage(observation.formatStageID, name: "整理回答与引用", status: "running", output: "处理服务返回的文字与引用标记")
        await onObservation?(observation)
        let sources = WebReplyFormatter.references(in: text)
        for source in sources { observation.source(url: source.url, title: source.title, cited: true, provider: "API 回复") }
        observation.stage(observation.formatStageID, name: "整理回答与引用", status: "completed", output: "文字与 \(sources.count) 条引用已整理；无搜索调用记录")
        await onObservation?(observation)
        return AgentRound(text: text, sources: sources, inputTokens: usage, estimatedInputTokens: estimate, outputTokens: outputTokens, budgetAccounted: meter.accounted)
    }
}

