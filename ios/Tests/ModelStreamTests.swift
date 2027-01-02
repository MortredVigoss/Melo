import Foundation

// From codex/reply-latency-20261109 (merged 2026-11-14): the stream of an API-key model request is read
// while it arrives and handed on as the JSON of a non-streamed reply. The decoder follows the desktop's
// readers (src/providers/streams.js, anthropic.js); the cases below marked "desktop rule" pin that.

func frame(_ object: [String: Any]) -> String {
    "data: " + String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8)! + "\r\n\r\n"
}
func decode(_ input: String, anthropic: Bool = false) throws -> [String: Any] {
    var decoder = ModelStreamDecoder(anthropic: anthropic)
    for byte in input.utf8 { try decoder.accept(byte) }
    return try JSONSerialization.jsonObject(with: decoder.finish()) as! [String: Any]
}
func message(_ receipt: [String: Any]) -> [String: Any] { (receipt["choices"] as! [[String: Any]])[0]["message"] as! [String: Any] }
func rejected(_ input: String, anthropic: Bool = false) -> Bool { (try? decode(input, anthropic: anthropic)) == nil }

@MainActor final class ReceivedCounter { var count = 0 }

/// Sends the first text, then holds the rest of the response until the test says it has seen that text
/// as a draft. The order "draft first, end of response after" is then a fact, not a timing.
final class HeldModelProtocol: URLProtocol, @unchecked Sendable {
    static var gate = DispatchSemaphore(value: 0)
    static var releasedByDraft = false
    private let lock = NSLock()
    private var stopped = false
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/event-stream"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(frame(["model":"fixture", "choices":[["index":0,"delta":["content":"你好 🌌"],"finish_reason":NSNull()]]]).utf8))
        let gate = Self.gate
        DispatchQueue.global().async { [self] in
            Self.releasedByDraft = gate.wait(timeout: .now() + 10) == .success
            lock.lock(); defer { lock.unlock() }
            guard !stopped else { return }
            client?.urlProtocol(self, didLoad: Data((frame(["choices":[["index":0,"delta":[:],"finish_reason":"stop"]],"usage":["prompt_tokens":12,"completion_tokens":4]]) + "data: [DONE]\n\n").utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
    override func stopLoading() { lock.withLock { stopped = true } }
}
/// A server that ignores `stream: true` and answers with plain JSON.
final class PlainModelProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"model":"plain","choices":[{"finish_reason":"stop","message":{"content":"整段返回"}}],"usage":{"prompt_tokens":3}}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

final class FinalFrameProtocol: URLProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request:URLRequest)->URLRequest { request }
    override func stopLoading() { lock.lock(); stopped = true; lock.unlock() }
    override func startLoading(){
        let url = request.url!
        let text = "答复"
        let frames: [[String:Any]]
        let anth = url.lastPathComponent == "messages"
        if anth {
            frames = [
                ["type":"message_start","message":["role":"assistant","usage":["input_tokens":4]] as [String:Any]],
                ["type":"content_block_start","index":0,"content_block":["type":"text","text":""]],
                ["type":"content_block_delta","index":0,"delta":["type":"text_delta","text":text]],
                ["type":"content_block_stop","index":0],
                ["type":"message_delta","delta":["stop_reason":"end_turn"],"usage":["output_tokens":11]],
                ["type":"message_stop"]
            ]
        } else {
            frames = [
                ["choices":[["index":0,"delta":["content":text],"finish_reason":NSNull()] as [String:Any]]],
                ["choices":[["index":0,"delta":[String:String](),"finish_reason":"stop"] as [String:Any]]],
                ["choices":[],"usage":["prompt_tokens":4,"completion_tokens":11]]
            ]
        }
        let payload=frames.map { "data: " + String(decoding:try! JSONSerialization.data(withJSONObject:$0),as:UTF8.self) + "\n\n" }.joined() + (anth ? "" : "data: [DONE]\n\n")
        client?.urlProtocol(self,didReceive:HTTPURLResponse(url:url,statusCode:200,httpVersion:"HTTP/1.1",headerFields:["Content-Type":"text/event-stream"])!,cacheStoragePolicy:.notAllowed)
        client?.urlProtocol(self,didLoad:Data(payload.utf8))
        if url.path.contains("/normal/") {
            client?.urlProtocolDidFinishLoading(self)
        } else {
            DispatchQueue.global().asyncAfter(deadline:.now()+1.5) { [self] in
                lock.lock()
                let active = !stopped
                lock.unlock()
                if active { client?.urlProtocol(self,didFailWithError:URLError(.timedOut)) }
            }
        }
    }
}

@main struct ModelStreamTests {
    static func portableReceiptMatrix() throws {
        let file = URL(fileURLWithPath:#filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("shared/protocol/tool-receipt-cases.json")
        let fixtures = try JSONSerialization.jsonObject(with:Data(contentsOf:file)) as! [[String:Any]]
        precondition(fixtures.count == 28)
        var failures = [String]()
        for row in fixtures {
            let expected = row["expected"] as! [String]
            let frames = row["frames"] as? [Any]
            let body = row["body"] as? [String:Any]
            let kind = row["protocol"] as! String
            let id = row["id"] as! String
            var refused = false
            var received = [String]()
            do {
                let calls: [ResponsesFunctionCall]
                if kind == "responses" {
                    var stream = ChatGPTStream()
                    for value in frames ?? [["type":"response.completed","response":body!]] {
                        try stream.accept(String(decoding:try JSONSerialization.data(withJSONObject:value),as:UTF8.self))
                    }
                    calls = stream.functionCalls
                } else {
                    let raw = frames?.map { x in (x as? String).map { "data: " + $0 + "\n\n" } ?? frame(x as! [String:Any]) }.joined()
                    let receipt = try body ?? decode(raw!,anthropic:kind == "anthropic")
                    if kind == "anthropic" {
                        calls = try Network.anthropicToolCalls(receipt["content"] as! [[String:Any]],stopReason:receipt["stop_reason"] as? String)
                    } else {
                        calls = try Network.chatToolCalls(message(receipt),reason:(receipt["choices"] as? [[String:Any]])?.first?["finish_reason"] as? String)
                    }
                }
                received = calls.map { call in
                    let args = try? JSONSerialization.jsonObject(with:Data(call.arguments.utf8)) as? [String:Any]
                    return args?["action"] as? String ?? "empty"
                }
            } catch is MeloError { refused = true }
            let shouldRefuse = expected.isEmpty && !["chat.ordinary", "responses.withdrawn"].contains(id)
            if received != expected || refused != shouldRefuse { failures.append(id) }
        }
        print("Tool protocol fixtures",fixtures.count,"failures",failures)
        precondition(failures.isEmpty, failures.joined(separator:","))
    }

    @MainActor static func main() async throws {
        let options=URLSessionConfiguration.ephemeral
        options.protocolClasses=[FinalFrameProtocol.self]
        let replaySession=URLSession(configuration:options)
        defer {replaySession.invalidateAndCancel()}
        for proto in ["chat","messages"] {
            for mode in ["normal","persistent"] {
                do {
                    let result=try await Network.streamPost(URL(string:"https://example.invalid/\(mode)/\(proto)")!,
                        token:"fixture",body:Data("{}".utf8),toolNames:[],anthropic:proto=="messages",session:replaySession,timeout:8)
                    let obj=try JSONSerialization.jsonObject(with:result.data) as? [String:Any]
                    let usage=obj?["usage"] as? [String:Any]
                    let n=usage?[proto=="messages" ? "output_tokens":"completion_tokens"] as? Int
                    let ok=String(decoding:result.data,as:UTF8.self).contains("答复") && n==11
                    assert(ok, "missing text or usage for \(proto) \(mode)")
                } catch { fatalError("a complete result cannot wait for HTTP EOF: \(proto) \(mode) \(error)") }
            }
        }
        for (key,value) in [("is_error",true as Any),("error","failed" as Any),("status","failed" as Any),("incomplete_details",["reason":"limit"] as Any)] {
            let block:[String:Any] = ["type":"tool_use","id":"first","name":"fixture","input":[String:Any](),key:value]
            assert((try? Network.anthropicToolCalls([block],stopReason:"tool_use")) == nil)
            let parts:[[String:Any]] = [
                ["type":"message_start","message":["role":"assistant"]],
                ["type":"content_block_start","index":0,"content_block":["type":"tool_use","id":"first","name":"fixture","input":[String:Any]()]],
                ["type":"content_block_delta","index":0,"delta":["type":"input_json_delta","partial_json":"{}"]],
                ["type":"content_block_stop","index":0],
                ["type":"message_delta","delta":["stop_reason":"tool_use"]],
                ["type":"message_stop"]]
            let wire=parts.map(frame).joined()
            assert(!rejected(wire,anthropic:true))
            for (i,field) in [(0,"message"),(1,"content_block"),(2,"delta"),(4,"delta"),(5,"")] {
                var changed=parts
                if field.isEmpty { changed[i][key]=value }
                else { var obj=changed[i][field] as! [String:Any];obj[key]=value;changed[i][field]=obj }
                assert(rejected(changed.map(frame).joined(),anthropic:true))
            }
        }
        for field in ["error","status","incomplete_details"] {
            let invalid: Any = field == "status" ? "failed" as Any : ["code":"invalid"] as Any
            let tool: [String:Any] = ["id":"invalid","type":"function","index":0,
                "function":["name":"check","arguments":"{}",field:invalid] as [String:Any]]
            let choice: [String:Any] = ["finish_reason":"tool_calls","delta":["tool_calls":[tool]]]
            assert(rejected(frame(["choices":[choice]])))
            let message = ["tool_calls":[tool]]
            let json: [String:Any] = ["choices":[["message":message,"finish_reason":"tool_calls"] as [String:Any]]]
            assert((try? Network.chatChoices(json)) == nil)
        }
        try portableReceiptMatrix()
        for outer in [false,true] {
            let item = ["type":"function_call","call_id":"x","name":"lookup","arguments":"{}"]
            for invalid in [false,true] {
                let fault: Any = invalid ? ["code":"failure"] as Any : NSNull()
                var response:[String:Any] = ["status":"completed","output":[item]]
                var event:[String:Any] = ["type":"response.completed"]
                if outer { event["error"] = fault } else { response["error"] = fault }
                event["response"] = response
                let json = String(decoding:try JSONSerialization.data(withJSONObject:event),as:UTF8.self)
                var stream = ChatGPTStream()
                if invalid {
                    do { try stream.accept(json); fatalError("An error released a confirmed tool") }
                    catch { assert(stream.functionCalls.isEmpty) }
                } else {
                    try stream.accept(json)
                    assert(stream.functionCalls.map(\.callID) == ["x"])
                }
            }
        }
        // A character split across network chunks, usage, and the same JSON as a non-streamed reply.
        let chat = frame(["id":"r1", "model":"opaque", "choices":[["index":0,"delta":["content":"你好 🌌"],"finish_reason":NSNull()]]]) + frame(["choices":[["index":0,"delta":[:],"finish_reason":"stop"]],"usage":["prompt_tokens":15,"completion_tokens":8]]) + "data: [DONE]\n\n"
        for anthropic in [true, false] {
            for tail in ["data: {", "data: {\n", ": keepalive\n\n"] {
                do { _ = try decode(tail, anthropic: anthropic); assertionFailure("Cut transport accepted") }
                catch let error as URLError { assert(error.code == .networkConnectionLost) }
            }
            do { _ = try decode("data: {broken}\n\n", anthropic: anthropic); assertionFailure("Invalid frame accepted") }
            catch { assert(!(error is URLError)) }
        }
        let object = try decode(chat)
        assert(Network.usageInputTokens(object) == 15 && object["model"] as? String == "opaque")
        assert(message(object)["content"] as! String == "你好 🌌")
        assert((object["choices"] as! [[String: Any]])[0]["finish_reason"] as? String == "stop")

        // Tool arguments arrive in pieces and are joined; nothing is lost when a later piece repeats the
        // name or carries a null one (identical names are allowed, arguments are appended).
        let tools = frame(["choices":[["index":0,"delta":["tool_calls":[["index":0,"id":"c1","type":"function","function":["name":"open_url","arguments":"{\"url\":"]]]]]]])
            + frame(["choices":[["index":0,"delta":["tool_calls":[["index":0,"function":["name":NSNull(),"arguments":"\"https://exa"]]]]]]])
            + frame(["choices":[["index":0,"delta":["tool_calls":[["index":0,"function":["name":"open_url","arguments":"mple.com\"}"]]]],"finish_reason":"tool_calls"]]]) + "data: [DONE]\n\n"
        let toolReceipt = try decode(tools)
        let call = try Network.chatToolCalls(message(toolReceipt)).first
        assert(call?.callID == "c1" && call?.name == "open_url" && call?.arguments == "{\"url\":\"https://example.com\"}")
        assert((toolReceipt["choices"] as! [[String: Any]])[0]["finish_reason"] as? String == "tool_calls")

        // A server that sends no call id (master 2026-11-10: such a call used to be dropped) streams none
        // either: the call is kept and gets its id where the non-streamed reply gets it.
        let unnamed = frame(["choices":[["index":0,"delta":["tool_calls":[["function":["name":"open_url","arguments":"{\"url\":\"https://a.example\"}"]]]]]]])
            + frame(["choices":[["index":0,"delta":["tool_calls":[["function":["name":"open_url","arguments":"{\"url\":\"https://b.example\"}"]]]],"finish_reason":"tool_calls"]]]) + "data: [DONE]\n\n"
        var used = Set<String>()
        let identified = Network.identifiedToolCalls(message(try decode(unnamed)), used: &used)
        let unnamedCalls = try Network.chatToolCalls(identified)
        assert(unnamedCalls.map(\.callID) == ["call_1", "call_2"], "a fragment without an index starts a new call (desktop rule)")
        assert(unnamedCalls.map(\.arguments) == ["{\"url\":\"https://a.example\"}", "{\"url\":\"https://b.example\"}"])

        // A tool that takes no arguments streams none: it runs with an empty object, on both protocols.
        let bare = frame(["choices":[["index":0,"delta":["tool_calls":[["index":0,"id":"c2","function":["name":"device_location","arguments":""]]]],"finish_reason":"tool_calls"]]]) + "data: [DONE]\n\n"
        let bareCalls = try Network.chatToolCalls(message(try decode(bare)))
        assert(bareCalls.first?.arguments == "{}")
        let native = frame(["type":"message_start","message":["id":"a","model":"opaque","usage":["input_tokens":10,"cache_read_input_tokens":20]]])
          + frame(["type":"content_block_start","index":0,"content_block":["type":"text","text":""]])
          + frame(["type":"content_block_delta","index":0,"delta":["type":"text_delta","text":"原生 🌌"]])
          + frame(["type":"content_block_stop","index":0])
          + frame(["type":"content_block_start","index":1,"content_block":["type":"tool_use","id":"a1","name":"open_url","input":[:]]])
          + frame(["type":"content_block_delta","index":1,"delta":["type":"input_json_delta","partial_json":"{\"url\":\"https://exam"]])
          + frame(["type":"content_block_delta","index":1,"delta":["type":"input_json_delta","partial_json":"ple.com\"}"]])
          + frame(["type":"content_block_stop","index":1])
          + frame(["type":"content_block_start","index":2,"content_block":["type":"tool_use","id":"a2","name":"device_location","input":[:]]])
          + frame(["type":"content_block_delta","index":2,"delta":["type":"input_json_delta","partial_json":""]])
          + frame(["type":"content_block_stop","index":2])
          + frame(["type":"message_delta","delta":["stop_reason":"tool_use"],"usage":["output_tokens":7]])
          + frame(["type":"message_stop"])
        let a = try decode(native, anthropic: true)
        assert(Network.usageInputTokens(a) == 30 && a["stop_reason"] as? String == "tool_use")
        let nativeCalls = try Network.anthropicToolCalls(a["content"] as! [[String:Any]], stopReason: a["stop_reason"] as? String)
        let nativeArguments = (try JSONSerialization.jsonObject(with: Data(nativeCalls[0].arguments.utf8))) as? [String: String]
        assert(nativeCalls.map(\.callID) == ["a1", "a2"] && nativeArguments == ["url": "https://example.com"] && nativeCalls[1].arguments == "{}")
        assert(((a["content"] as! [[String: Any]])[0]["text"] as? String) == "原生 🌌")

        // The end of a stream (desktop rule). Chat Completions: `[DONE]`, or a finish reason when the
        // server closes without one; what follows the finish reason (usage) is still read. Anthropic:
        // `message_stop`.
        let noDone = String(chat.dropLast("data: [DONE]\n\n".count))
        let closedWithoutDone = try decode(noDone)
        assert(message(closedWithoutDone)["content"] as? String == "你好 🌌", "a finish reason ends the reply when the server sends no [DONE]")
        let lateUsage = frame(["choices":[["index":0,"delta":["content":"好"],"finish_reason":NSNull()]]]) + frame(["choices":[["index":0,"delta":[:],"finish_reason":"stop"]]]) + frame(["choices":[],"usage":["prompt_tokens":9]]) + "data: [DONE]\n\n"
        let withLateUsage = try decode(lateUsage)
        assert(Network.usageInputTokens(withLateUsage) == 9)
        let cut = frame(["model":"opaque", "choices":[["index":0,"delta":["content":"你好"],"finish_reason":NSNull()]]])
        assert(rejected(cut), "a stream that stops without a finish reason is a cut reply")
        assert(rejected(String(cut.dropLast(8))), "and so is one cut inside an event")
        assert(rejected(String(native.prefix(native.count - frame(["type":"message_stop"]).count)), anthropic: true))
        assert(rejected("data: {invalid}\n\n"))
        assert(rejected(frame(["error":["message":"overloaded"]])))
        assert(rejected(frame(["type":"error","error":["message":"private secret"]]), anthropic: true))
        // Arguments cut off in the middle are never run (Anthropic sends them as text to be parsed).
        let halfInput = frame(["type":"message_start","message":["id":"a"]]) + frame(["type":"content_block_start","index":0,"content_block":["type":"tool_use","id":"a1","name":"open_url","input":[:]]])
            + frame(["type":"content_block_delta","index":0,"delta":["type":"input_json_delta","partial_json":"{\"url\":\"https://exam"]]) + frame(["type":"message_delta","delta":["stop_reason":"tool_use"]]) + frame(["type":"message_stop"])
        assert(rejected(halfInput, anthropic: true))
        assert(rejected(chat + cut) && rejected(native + frame(["type":"message_stop"]), anthropic: true))
        let malformed = #"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"lookup","arguments":{}}}]},"finish_reason":"tool_calls"}]}"#
        assert(rejected(malformed + "\n\ndata: [DONE]\n\n"))
        for key in ["name", "id"] {
            let first = frame(["choices":[["delta":["tool_calls":[["index":0, "id":"a", "function":["name":"lookup", "arguments":"{}"]]]]]]])
            let changed: [String:Any] = key == "name" ? ["index":0, "function":["name":"write"]] : ["index":0, "id":"b"]
            let last = frame(["choices":[["delta":["tool_calls":[changed]],"finish_reason":"tool_calls"]]])
            assert(rejected(first + last))
        }
        // Keep-alive comments and `event:` lines carry nothing and break nothing.
        let withComments = try decode(": keep-alive\n\nevent: message\n" + chat)
        assert(message(withComments)["content"] as? String == "你好 🌌")
        var limited = ModelStreamDecoder(anthropic: false)
        do { for byte in chat.utf8 { try limited.accept(byte, maxBytes: 20) }; fatalError("Size limit not enforced") } catch {}
        var argumentLimit = ModelStreamDecoder(anthropic: false)
        let hugeArguments = frame(["choices":[["index":0,"delta":["tool_calls":[["index":0,"id":"c","function":["name":"t","arguments":String(repeating:"x", count: ModelStreamDecoder.maxToolArgumentCharacters + 1)]]]]]]])
        do { for byte in hugeArguments.utf8 { try argumentLimit.accept(byte) }; fatalError("Tool argument limit not enforced") } catch {}

        // The draft is hidden once a tool call starts: text before a tool call is not an answer.
        var preamble = ModelStreamDecoder(anthropic: false)
        for byte in frame(["choices":[["index":0,"delta":["content":"让我查一下"]]]]).utf8 { try preamble.accept(byte) }
        assert(preamble.text == "让我查一下" && !preamble.hasTools)
        for byte in frame(["choices":[["index":0,"delta":["tool_calls":[["index":0,"id":"c","function":["name":"open_url","arguments":"{}"]]]]]]]).utf8 { try preamble.accept(byte) }
        assert(preamble.hasTools)

        // Through the transport: the first text is shown while the response is still open, each request
        // keeps its own stage with the time of its first text, and a check neither shows a draft nor
        // touches a stage.
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [HeldModelProtocol.self]
        let session = URLSession(configuration: config); defer { session.invalidateAndCancel() }
        var rows = [ExecutionStage](), drafts = [String](), published = 0
        var receivingBeforeFinished = false
        let transport = APIChatTransport(url: URL(string:"https://example.invalid/chat")!, token:"fixture", headers:[:], session:session, anthropic:false, apiProtocol:"chat-completions", model:"fixture", base:["model":"fixture","messages":[]], offersTools:false, onObservation:{ published += 1; rows += $0.pipeline; if $0.pipeline.contains(where:{ $0.status == "running" && $0.output == "正在接收模型输出" }) { receivingBeforeFinished = true } })
        var request=AgentLoopRequest(iteration:0, transcript:[], timeout:15)
        request.onDraft = { value in drafts.append(value); if !value.isEmpty { HeldModelProtocol.gate.signal() } }
        HeldModelProtocol.gate = DispatchSemaphore(value: 0); HeldModelProtocol.releasedByDraft = false
        let firstRound=try await transport.round(request)
        assert(HeldModelProtocol.releasedByDraft, "the first text must be shown before the response has ended")
        assert(firstRound.text == "你好 🌌" && drafts.last == firstRound.text && receivingBeforeFinished)
        HeldModelProtocol.gate = DispatchSemaphore(value: 0)
        // Arriving events, and nothing else, tell the background allowance that the reply moves.
        let arrivals = ReceivedCounter()
        await ReplyActivity.$received.withValue({ arrivals.count += 1 }) {
            var events = ReceivedEvents()
            await events.arrived(at: 10); await events.arrived(at: 10.5); await events.arrived(at: 11)
        }
        let spaced = arrivals.count
        assert(spaced == 2, "events are reported at most once a second")
        _ = try await ReplyActivity.$received.withValue({ arrivals.count += 1 }) { try await transport.round(request) }
        let reported = arrivals.count
        assert(reported > spaced, "a streamed request reports the data it receives")
        let modelRows=rows.filter { $0.id.hasPrefix("model:") }
        assert(Set(modelRows.map(\.id)).count == 2, "Each request must retain its own timing")
        let completed=modelRows.filter { $0.status == "completed" }
        assert(Set(completed.map(\.id)).count == 2 && completed.allSatisfy { $0.api?["firstTextMs"] != nil && $0.api?["firstEventMs"] != nil && $0.api?["durationMs"] != nil })
        var record=ExecutionRecord(chatId:"fixture",query:"hello",requestedModel:"fixture")
        for id in Set(completed.map(\.id)) { var observation=ExecutionObservation(); observation.pipeline = rows.filter { $0.id == id }; for stage in observation.pipeline { var single=ExecutionObservation();single.pipeline=[stage];record.observe(single) } }
        assert(record.pipeline?.filter { $0.id.hasPrefix("model:") }.count == 2)
        let publishedBeforeCheck = published, draftsBeforeCheck = drafts.count
        var check = AgentLoopRequest(iteration: 1, transcript: [], timeout: 15, goalReview: ["systemPrompt": "check", "messages": [["role": "user", "content": "{}"]]])
        check.onDraft = nil
        HeldModelProtocol.gate = DispatchSemaphore(value: 1)
        _ = try await transport.round(check)
        assert(published == publishedBeforeCheck && drafts.count == draftsBeforeCheck, "a check has no stage and no draft")

        // A server that does not stream is read as before.
        let plainConfig = URLSessionConfiguration.ephemeral; plainConfig.protocolClasses = [PlainModelProtocol.self]
        let plainSession = URLSession(configuration: plainConfig); defer { plainSession.invalidateAndCancel() }
        var plainStages = [ExecutionStage]()
        let plain = APIChatTransport(url: URL(string:"https://example.invalid/chat")!, token:"fixture", headers:[:], session:plainSession, anthropic:false, apiProtocol:"chat-completions", model:"fixture", base:["model":"fixture","messages":[]], offersTools:false, onObservation:{ plainStages = $0.pipeline })
        let plainRound = try await plain.round(AgentLoopRequest(iteration: 0, transcript: [], timeout: 15))
        assert(plainRound.text == "整段返回" && plainRound.inputTokens == 3)
        assert(plainStages.first(where: { $0.id.hasPrefix("model:") })?.api?["firstTextMs"] == nil, "no first-text time is made up for a reply that was not streamed")
        print("Model streaming: split characters, joined tool arguments, calls without ids, tools without arguments, end-of-stream rules, limits, early draft, per-request stages and the non-streaming fallback passed")
    }
}
