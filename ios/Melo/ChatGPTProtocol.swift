import Foundation
import Security

// Public-client ChatGPT plan authorization. Credentials never enter chat/sync payloads.
enum ChatGPTProtocol {
    static let issuer = "https://auth.openai.com"
    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    static func decode64(_ text: String) throws -> Data {
        let padded = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + String(repeating: "=", count: (4 - text.count % 4) % 4)
        guard let value = Data(base64Encoded: padded) else { throw MeloError.message("授权数据格式无效，请重新登录。") }
        return value
    }
    static func random() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw MeloError.message("无法生成安全登录请求。") }
        return base64URL(Data(bytes))
    }
    static func form(_ values: [String: String]) -> Data {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return Data(values.sorted { $0.key < $1.key }.map { "\($0.key.addingPercentEncoding(withAllowedCharacters: allowed)!)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed)!)" }.joined(separator: "&").utf8)
    }
    static func callback(_ url: URL, redirect: URL, state: String, clientID: String?) throws -> (code: String, clientID: String) {
        guard url.scheme == redirect.scheme, url.host == redirect.host, url.port == redirect.port, url.path == redirect.path, url.fragment == nil,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { throw MeloError.message("登录返回地址不匹配。") }
        var query: [String: String] = [:]
        for item in items {
            guard query[item.name] == nil, let value = item.value else { throw MeloError.message("登录返回参数无效。") }
            query[item.name] = value
        }
        guard query["state"] == state else { throw MeloError.message("登录校验失败，请重新登录。") }
        if query["error"] != nil { throw MeloError.message("授权未完成。请在官方页面允许 Melo 使用你的 ChatGPT 计划。") }
        guard let code = query["code"], !code.isEmpty, let issued = query["client_id"] ?? clientID, !issued.isEmpty, issued != "dynamic_agent_client",
              clientID == nil || issued == clientID else { throw MeloError.message("登录注册未完成，请重试。") }
        return (code, issued)
    }
    static func validateIDToken(_ token: String, jwks: Data, clientID: String, nonce: String?, now: Date = Date()) throws -> (subject: String, email: String) {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3,
              let header = try JSONSerialization.jsonObject(with: decode64(parts[0])) as? [String: Any], header["alg"] as? String == "RS256", let kid = header["kid"] as? String,
              let keySet = try JSONSerialization.jsonObject(with: jwks) as? [String: Any], let keys = keySet["keys"] as? [[String: Any]],
              let key = keys.first(where: { $0["kid"] as? String == kid && $0["kty"] as? String == "RSA" && ($0["alg"] as? String ?? "RS256") == "RS256" }),
              let n = key["n"] as? String, let e = key["e"] as? String else { throw MeloError.message("无法验证官方登录签名。") }
        func der(_ tag: UInt8, _ body: Data) -> Data {
            var length = body.count
            var encoded = [UInt8]()
            repeat { encoded.insert(UInt8(length & 255), at: 0); length >>= 8 } while length > 0
            let prefix: [UInt8] = body.count < 128 ? [UInt8(body.count)] : [0x80 | UInt8(encoded.count)] + encoded
            return Data([tag] + prefix) + body
        }
        func integer(_ value: Data) -> Data { der(2, (value.first ?? 0) >= 128 ? Data([0]) + value : value) }
        let keyData = try der(0x30, integer(decode64(n)) + integer(decode64(e)))
        let attributes: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPublic]
        guard let publicKey = SecKeyCreateWithData(keyData as CFData, attributes as CFDictionary, nil),
              SecKeyVerifySignature(publicKey, .rsaSignatureMessagePKCS1v15SHA256, Data("\(parts[0]).\(parts[1])".utf8) as CFData, try decode64(parts[2]) as CFData, nil),
              let claims = try JSONSerialization.jsonObject(with: decode64(parts[1])) as? [String: Any] else { throw MeloError.message("登录签名验证失败。") }
        let audiences = (claims["aud"] as? [String]) ?? (claims["aud"] as? String).map { [$0] } ?? []
        guard claims["iss"] as? String == issuer, audiences.contains(clientID),
              audiences.count == 1 || claims["azp"] as? String == clientID,
              let expiry = claims["exp"] as? Double, expiry > now.timeIntervalSince1970 - 30,
              (claims["nbf"] as? Double ?? 0) <= now.timeIntervalSince1970 + 30,
              nonce == nil || claims["nonce"] as? String == nonce,
              let subject = claims["sub"] as? String, !subject.isEmpty else { throw MeloError.message("登录身份或有效期校验失败，请重新登录。") }
        return (subject, claims["email"] as? String ?? "ChatGPT 账号")
    }
}

struct ChatGPTStream {
    private let acceptImageCompletion: Bool
    private var reportedImageModel = ""
    init(acceptImageCompletion: Bool = false, requestStarted: TimeInterval = ProcessInfo.processInfo.systemUptime, requestKey: String = "") { self.acceptImageCompletion = acceptImageCompletion; observation = ExecutionObservation(requestStarted: requestStarted); observation.requestKey = requestKey }
    private(set) var observation = ExecutionObservation()
    private(set) var completed = false
    private(set) var text = ""
    private(set) var sources: [WebSource] = []
    private(set) var searched = false
    private(set) var searching = false
    private(set) var images: [ImagePayload] = []
    private(set) var generatingImage = false
    // Function calls are executed only after the response completes; the
    // canonical output (or finished streamed items) is replayed next round.
    private(set) var outputItems: [[String: Any]] = []
    private var unsealed = Set<Int>()
    private var provisionalImages: [(index: Int?, item: [String: Any])] = []
    private var streamedItems: [Int: [String: Any]] = [:]
    var functionCalls: [ResponsesFunctionCall] {
        outputItems.compactMap { item in
            guard item["type"] as? String == "function_call", let name = item["name"] as? String, let callID = item["call_id"] as? String else { return nil }
            return ResponsesFunctionCall(callID: callID, name: name, arguments: item["arguments"] as? String ?? "{}")
        }
    }
    // The provider can retract previously finished items. Only absence
    // permits the compatibility fallback. Null and other invalid values are
    // neither an empty collection nor evidence that an earlier call is valid.
    private func completedOutput(_ response: [String: Any]) throws -> [[String: Any]] {
        let output: [[String: Any]]
        if let value = response["output"] {
            guard let supplied = value as? [[String: Any]] else { throw MeloError.message("模型响应格式无效。") }
            // Hosted search sometimes returns [] after sending the answer and citations.
            // Recover only those display items, never reintroduce a withdrawn tool call.
            output = supplied.isEmpty ? streamedItems.keys.sorted().compactMap { streamedItems[$0] }.filter {
                ["message", "web_search_call"].contains($0["type"] as? String ?? "")
            } : supplied
        } else {
            guard unsealed.isEmpty else { throw MeloError.message("工具调用尚未完成。") }
            output = streamedItems.keys.sorted().compactMap { streamedItems[$0] }
        }
        var seen = Set<String>()
        for item in output where item["type"] as? String == "function_call" {
            guard let id = item["call_id"] as? String, seen.insert(id).inserted,
                  let name = item["name"] as? String else { throw MeloError.message("模型工具身份无效。") }
            try Network.validateToolInput(id:id, name:name, raw:item["arguments"])
            if (item["status"] != nil && item["status"] as? String != "completed") ||
                (item["error"] != nil && !(item["error"] is NSNull)) {
                throw MeloError.message("模型返回了未完成的工具调用，未执行任何操作。")
            }
        }
        return output
    }
    mutating func accept(_ json: String) throws {
        if json == "[DONE]" { return }
        guard let data = json.data(using: .utf8), let event = try JSONSerialization.jsonObject(with: data) as? [String: Any], let type = event["type"] as? String else { throw MeloError.message("模型响应格式无效。") }
        if completed {
            // Delayed progress cannot reopen the call. A second terminal
            // receipt is contradictory, so never hand off its tools.
            if ["response.completed","response.failed","response.incomplete","error"].contains(type) {
                throw MeloError.message("模型返回了重复的结束状态。")
            }
            return
        }
        if type == "response.completed" {
            // A success label cannot override a wire error. Null is the
            // ordinary absence marker on compatible Responses endpoints.
            let response = event["response"] as? [String:Any]
            for error in [event["error"],response?["error"]] where error != nil && !(error is NSNull) {
                throw MeloError.message("模型返回的错误与结束状态冲突，未执行。")
            }
        }
        observation.accept(event)
        if let response = event["response"] as? [String:Any], let tools = response["tools"] as? [[String:Any]],
           let model = tools.first(where: { $0["type"] as? String == "image_generation" })?["model"] as? String {
            reportedImageModel = model
        }
        if acceptImageCompletion && (type.hasPrefix("response.image_generation_call.") || (event["item"] as? [String: Any])?["type"] as? String == "image_generation_call") {
            if ["response.image_generation_call.failed","response.image_generation_call.cancelled","response.image_generation_call.incomplete"].contains(type) {
                throw MeloError.message("图片未获服务确认，请先核对生成记录。")
            }
            generatingImage = true
            observation.stage("image:generate", name: "处理图片", status: "running", output: "图片服务正在生成结果")
        }
        if type == "response.failed" || type == "response.incomplete" || type == "error" {
            let details = (event["response"] as? [String: Any]) ?? (type == "error" && event["error"] == nil ? ["error": event] : event)
            let detailData = (try? JSONSerialization.data(withJSONObject: details)) ?? Data()
            let message = "模型未完成回复\(Network.rejectionDetail(detailData))，请检查所选模型、工具支持和计划额度；本次要求已保留。"
            // A picture may have been made, and paid for, before the stream broke: that request is not sent again.
            if type == "response.incomplete" || acceptImageCompletion { throw MeloError.message(message) }
            throw ModelServiceFailure(message: message, codes: Network.errorCodes(details))
        }
        if type.hasPrefix("response.web_search_call.") { searching = !type.hasSuffix("completed"); if type.hasSuffix("completed") { searched = true } }
        if type == "response.output_text.delta", let delta = event["delta"] as? String { text += delta }
        // What the model said on the way, before it searched, makes room for its answer.
        if type == "response.output_item.added", let item = event["item"] as? [String: Any], item["type"] as? String == "message", item["phase"] as? String == "final_answer" { text = "" }
        if let index = event["output_index"] as? Int {
            if type == "response.output_item.added" {
                guard index >= 0, streamedItems[index] == nil, unsealed.insert(index).inserted else {
                    throw MeloError.message("模型返回了重复的输出项。")
                }
            }
            if type == "response.output_item.done", let item = event["item"] as? [String: Any] {
                guard index >= 0, streamedItems[index] == nil else { throw MeloError.message("模型返回了重复的输出项。") }
                streamedItems[index] = item; unsealed.remove(index)
            }
        }
        if acceptImageCompletion, type == "response.output_item.done", let item = event["item"] as? [String:Any],
           item["type"] as? String == "image_generation_call" {
            guard provisionalImages.count < 4, item["status"] as? String == "completed",
                  item["error"] == nil || item["error"] is NSNull,
                  event["error"] == nil || event["error"] is NSNull,
                  item["id"] == nil || item["id"] is String,
                  event["output_index"] == nil || event["output_index"] is Int,
                  let result = item["result"] as? String, !result.isEmpty else {
                throw MeloError.message("图片项目未完成，请先核对生成记录。")
            }
            provisionalImages.append((event["output_index"] as? Int, item))
        }
        if type == "response.completed" {
            guard let response = event["response"] as? [String: Any], response["status"] as? String == "completed" else { throw MeloError.message("模型未完成回复。") }
            // "整理回答与引用" belongs to a response that carries an answer. A response that only asks for
            // tools has nothing to format; it used to show this step as done after the first tool round.
            try Network.checkProviderError(event)
            try Network.checkProviderError(response)
            let output = try completedOutput(response)
            for item in output where ["function_call","image_generation_call"].contains(item["type"] as? String ?? "") {
                try Network.checkProviderError(item)
            }
            let asksForTools = output.contains { $0["type"] as? String == "function_call" }
            if !asksForTools { observation.stage(observation.formatStageID, name: "整理回答与引用", status: "running", output: "处理服务返回的文字与引用标记") }
            // Completed output is authoritative; never save an interrupted partial answer.
            do {
                searched = searched || output.contains { $0["type"] as? String == "web_search_call" && $0["status"] as? String == "completed" }
                searching = false
                try confirmImages(in: output, listed: response["output"] != nil)
                var pieces: [String] = []
                // The service labels what was said on the way `commentary`. It is no part of the answer (hostedSearch.js answerMessages).
                let answered = output.contains { $0["type"] as? String == "message" && $0["phase"] as? String == "final_answer" }
                for item in output where item["type"] as? String == "message" && !(answered && item["phase"] as? String == "commentary") {
                    for part in item["content"] as? [[String: Any]] ?? [] {
                        if part["type"] as? String == "output_text", let value = part["text"] as? String {
                            let (formatted, references) = WebReplyFormatter.format(value, annotations: part["annotations"] as? [[String: Any]] ?? [])
                            pieces.append(formatted)
                            sources = WebReplyFormatter.references(in: "", annotations: sources + references)
                            for source in references {
                                observation.source(url: source.url, title: source.title, cited: true)
                            }
                        } else if part["type"] as? String == "refusal", let refusal = part["refusal"] as? String { pieces.append(refusal) }
                    }
                }
                let final = pieces.joined(separator: "\n")
                if !final.isEmpty { text = final }
                outputItems = output
            }
            if !asksForTools { observation.stage(observation.formatStageID, name: "整理回答与引用", status: "completed", output: "回答格式与引用整理完成") }
            completed = true
        }
    }
    private mutating func confirmImages(in output: [[String: Any]], listed: Bool) throws {
        let imageItems = output.filter { $0["type"] as? String == "image_generation_call" }
        guard imageItems.count <= 4 else { throw MeloError.message("单次图片返回超过四张，未写入对话。") }
        if !imageItems.isEmpty || !provisionalImages.isEmpty {
            guard acceptImageCompletion, listed else {
                throw MeloError.message("未收到本次授权的图片结果，请先核对生成记录。")
            }
            var ids = Set<String>()
            for item in imageItems {
                if let id = item["id"] {
                    guard let key = id as? String, !key.isEmpty, ids.insert(key).inserted else { throw MeloError.message("图片回执身份不一致。") }
                }
            }
            var confirmed = Set<Int>()
            for prior in provisionalImages {
                guard let i = output.indices.first(where: { i in
                    let item = output[i]
                    return !confirmed.contains(i) && (prior.index == nil || prior.index == i) &&
                        item["type"] as? String == "image_generation_call" &&
                        (prior.item["id"] == nil || item["id"] as? String == prior.item["id"] as? String) && item["result"] as? String == prior.item["result"] as? String
                }) else { throw MeloError.message("服务已撤回或更改图片结果，请先核对生成记录。") }
                confirmed.insert(i)
            }
        }
        try publishImages(imageItems)
    }

    private mutating func publishImages(_ imageItems: [[String: Any]]) throws {
        images = try imageItems.map { item in
            guard item["status"] as? String == "completed", item["error"] == nil || item["error"] is NSNull else { throw MeloError.message("图片尚未生成完成。") }
            return try ImagePayload.decode(base64: item["result"] as? String, model: item["model"] as? String ?? reportedImageModel, prompt: item["revised_prompt"] as? String ?? "")
        }
        if !images.isEmpty {
            observation.stage("image:generate", name: "处理图片", status: "completed", output: "已收到 \(images.count) 张完整图片")
            if let index = observation.pipeline.firstIndex(where: { $0.id == "image:generate" }) { observation.pipeline[index].returnedModel = images.first?.reportedModel.isEmpty == false ? images.first?.reportedModel : nil }
        }
        generatingImage = false
        provisionalImages.removeAll()
    }

    /// The legacy image-only transport sends one complete, unindexed, anonymous item.
    /// Only its clean EOF can stand in for response.completed. An indexed item needs
    /// a real response, and no progress, error or second item can enter this path.
    fileprivate mutating func finishSingleImage() throws {
        guard acceptImageCompletion, !completed, provisionalImages.count == 1,
              let image = provisionalImages.first, image.index == nil, image.item["id"] == nil else { return }
        try publishImages([image.item])
        completed = true
    }

    func result() throws -> String {
        guard completed else { throw URLError(.networkConnectionLost) }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty else { throw MeloError.message("连接中断或模型未返回完整文字，消息已保留，可以重试。") }
        return text.isEmpty ? "图片已生成。" : text
    }
}

// AsyncBytes.lines drops blank lines. SSE must preserve them to delimit events.
struct ChatGPTSSE {
    private var line = Data()
    private var eventLines: [String] = []
    private var previousCR = false
    private var byteCount = 0
    private let maxBytes: Int
    init(maxBytes: Int = 8 * 1024 * 1024, acceptImageCompletion: Bool = false, requestStarted: TimeInterval = ProcessInfo.processInfo.systemUptime, requestKey: String = "") { self.maxBytes = maxBytes; self.stream = ChatGPTStream(acceptImageCompletion: acceptImageCompletion, requestStarted: requestStarted, requestKey: requestKey) }
    private(set) var stream: ChatGPTStream
    /// Whole events read so far.
    private(set) var events = 0
    mutating func accept(_ byte: UInt8) throws {
        byteCount += 1
        guard byteCount <= maxBytes else { throw MeloError.message("模型响应超过容量限制。") }
        if byte == 10 && previousCR { previousCR = false; return }
        previousCR = byte == 13
        if byte == 10 || byte == 13 { try finishLine() } else { line.append(byte) }
    }
    private mutating func finishLine() throws {
        guard let text = String(data: line, encoding: .utf8) else { throw MeloError.message("模型回复包含无效的文本编码。") }
        line.removeAll(keepingCapacity: true)
        if text.isEmpty {
            if !eventLines.isEmpty {
                events += 1
                do { try stream.accept(eventLines.joined(separator: "\n")) }
                catch let error as NSError where error.domain == NSCocoaErrorDomain { throw MeloError.message("模型事件解析失败，请重试。") }
                eventLines.removeAll(keepingCapacity: true)
            }
        } else if text.hasPrefix("data:") {
            var value = String(text.dropFirst(5)); if value.first == " " { value.removeFirst() }
            eventLines.append(value)
        }
    }
    mutating func finish() throws -> String {
        // A missing delimiter is a truncated event, not a successful answer.
        guard line.isEmpty, eventLines.isEmpty else { throw URLError(.networkConnectionLost) }
        if events == 1 { try stream.finishSingleImage() }
        return try stream.result()
    }
}
