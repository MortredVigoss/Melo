import Foundation

// Offline checks for phone data tools: policy, Responses parsing, follow-up
// input, and the guarantee that nothing touches device data unless enabled,
// valid and (for writes) approved. Counters prove the source was not called.
final class FakeSource: DeviceDataSource {
    var reads = 0, writes = 0
    var prompt: (@MainActor () -> Void)?
    var stored = [DeviceReminder(id: "r1", title: "交房租", due: nil, completed: false, list: "提醒", notes: "")]
    func events(from start: Date, to end: Date) async throws -> [DeviceEvent] {
        reads += 1
        return [DeviceEvent(id: "e1", title: "牙医", start: start, end: start.addingTimeInterval(3600), allDay: false, location: "诊所", calendar: "家庭", notes: ""),
                DeviceEvent(id: "e2", title: "周会", start: start, end: start.addingTimeInterval(1800), allDay: false, location: "", calendar: "工作", notes: "")]
    }
    func createEvent(title: String, start: Date, end: Date, location: String, notes: String) async throws -> DeviceEvent {
        if let prompt {
            await prompt()
            try await DeviceToolRunner.checkAccess()
        }
        writes += 1
        return DeviceEvent(id: "new", title: title, start: start, end: end, allDay: false, location: location, calendar: "家庭", notes: notes)
    }
    func reminders(includeCompleted: Bool) async throws -> [DeviceReminder] { reads += 1; return stored }
    func createReminder(title: String, due: Date?, notes: String) async throws -> DeviceReminder {
        writes += 1; return DeviceReminder(id: "r2", title: title, due: due, completed: false, list: "提醒", notes: notes)
    }
    func completeReminder(id: String) async throws -> DeviceReminder {
        writes += 1; var item = stored[0]; item.completed = true; return item
    }
    func contacts(matching query: String) async throws -> [DeviceContact] { reads += 1; return [DeviceContact(name: "张三", organization: "Melo", phones: ["123"], emails: [])] }
    func currentPlace() async throws -> DevicePlace { reads += 1; return DevicePlace(latitude: -33.86, longitude: 151.2, accuracy: 50, name: "Sydney") }
}

func json(_ text: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
}
/// The tool's own JSON inside the shared envelope (`output`).
func payload(_ text: String) -> [String: Any] { PhoneToolEnvelope.payload(text) }
func call(_ name: String, _ args: String, id: String = "c1") -> ResponsesFunctionCall { ResponsesFunctionCall(callID: id, name: name, arguments: args) }

@main struct DeviceToolsTests {
    static func main() async {
        let all = DeviceToolPolicy(enabled: Set(DeviceDataKind.allCases))
        let none = DeviceToolPolicy()

        // Exposure: disabled kinds are never offered to the model.
        assert(none.tools.isEmpty)
        assert(DeviceToolPolicy(enabled: [.contacts]).tools.map(\.name) == ["contacts_search"])
        assert(all.tools.count == DeviceToolSpec.all.count)
        assert(all.tools.allSatisfy { $0.responsesDefinition["type"] as? String == "function" })
        assert(DeviceToolLoop.instructions(none).isEmpty)
        assert(DeviceToolLoop.instructions(DeviceToolPolicy(enabled: [.calendar])).contains("日历"))
        // Availability of a private executor is independent of the public
        // evidence decision. A missing grant must not force a web lookup.
        let privateRequest = [ChatMessage(role: "user", content: "查一下我明天的日程")]
        let mixedRequest = [ChatMessage(role: "user", content: "查一下我明天的日程和悉尼天气")]
        assert(!ChatGPTRequest.requiresSearch(privateRequest))
        assert(!ChatGPTRequest.requiresSearch([ChatMessage(role: "user", content: "search my contacts for Sam")]))
        assert(ChatGPTRequest.requiresSearch(mixedRequest))
        assert(ChatGPTRequest.requiresSearch([ChatMessage(role: "user", content: "查一下附近餐厅")]))
        for devicePolicy in [all, none] {
            assert(devicePolicy.tools.contains { $0.name == "calendar_list_events" } == devicePolicy.enabled.contains(.calendar))
            let body = ChatGPTRequest.body(messages: privateRequest, model: "test", instructions: DeviceToolLoop.instructions(devicePolicy), webSearch: true)
            assert(body["tool_choice"] as? String == "auto")
            assert(!ChatGPTRequest.requiresSearch(privateRequest[0].content))
            assert(ChatGPTRequest.requiresSearch(mixedRequest[0].content))
        }
        assert(!ChatGPTRequest.requiresSearch("不要联网，查一下我明天的日程和悉尼天气"))
        assert(ChatGPTRequest.requiresSearch([mixedRequest[0], ChatMessage(role: "assistant", content: "还需要限定哪个区域？"), ChatMessage(role: "user", content: "海岸北区")]))
        assert(!ChatGPTRequest.requiresSearch([mixedRequest[0], ChatMessage(role: "assistant", content: "还需要限定哪个区域？"), ChatMessage(role: "user", content: "不是")]))

        // Policy persists only device-local kinds and ignores unknown values.
        let defaults = UserDefaults(suiteName: "melo.device-tools.test.\(UUID().uuidString)")!
        DeviceToolPolicy(enabled: [.reminders, .location]).save(defaults)
        assert(DeviceToolPolicy.load(defaults).enabled == [.reminders, .location])
        defaults.set(["calendar", "bogus"], forKey: DeviceToolPolicy.defaultsKey)
        assert(DeviceToolPolicy.load(defaults).enabled == [.calendar])

        // Disabled kind: rejected before the source or an approval prompt.
        var source = FakeSource(); var prompts = 0
        let approveYes: (DeviceActionRequest) async -> Bool = { _ in prompts += 1; return true }
        let approveNo: (DeviceActionRequest) async -> Bool = { _ in prompts += 1; return false }
        var out = await DeviceToolRunner.run(call("calendar_list_events", #"{"start":"2026-10-16T00:00:00+11:00","end":"2026-10-17T00:00:00+11:00"}"#), policy: none, source: source, approve: approveYes)
        // Results are the shared envelope (2026-10-19): canonical codes from the contract, a hint the model can act on.
        assert(json(out)["code"] as? String == "CAPABILITY_DENIED" && json(out)["status"] as? String == "error" && (json(out)["hint"] as? String)?.isEmpty == false && source.reads == 0 && prompts == 0)

        // Unknown tool and malformed arguments never reach the source.
        out = await DeviceToolRunner.run(call("shell_exec", "{}"), policy: all, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "UNKNOWN_TOOL")
        out = await DeviceToolRunner.run(call("calendar_list_events", "not json"), policy: all, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "INVALID_ARGS")
        out = await DeviceToolRunner.run(call("calendar_list_events", #"{"start":"tomorrow","end":"2026-10-17T00:00:00Z"}"#), policy: all, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "INVALID_ARGS")
        out = await DeviceToolRunner.run(call("calendar_list_events", #"{"start":"2026-01-01T00:00:00Z","end":"2026-12-31T00:00:00Z"}"#), policy: all, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "INVALID_ARGS", "ranges over 92 days are refused")
        assert(source.reads == 0 && source.writes == 0 && prompts == 0)

        // Reads run without an approval prompt and honour the query filter.
        out = await DeviceToolRunner.run(call("calendar_list_events", #"{"start":"2026-10-16T00:00:00+11:00","end":"2026-10-17T00:00:00+11:00","query":"牙"}"#), policy: all, source: source, approve: approveYes)
        let listed = payload(out)
        assert(json(out)["ok"] as? Bool == true && json(out)["status"] as? String == "ok" && listed["count"] as? Int == 1 && source.reads == 1 && prompts == 0)
        assert(((listed["events"] as? [[String: Any]])?.first?["title"] as? String) == "牙医")

        // Writes: declined → zero side effects; approved → exactly one.
        source = FakeSource(); prompts = 0
        let create = call("calendar_create_event", #"{"title":"看牙","start":"2026-10-20T09:00:00+11:00","end":"2026-10-20T10:00:00+11:00","location":"诊所"}"#)
        out = await DeviceToolRunner.run(create, policy: all, source: source, approve: approveNo)
        assert(json(out)["code"] as? String == "PERMISSION_DENIED" && source.writes == 0 && prompts == 1)
        out = await DeviceToolRunner.run(create, policy: all, source: source, approve: approveYes)
        assert(json(out)["ok"] as? Bool == true && source.writes == 1 && prompts == 2)
        // Invalid write arguments are refused before asking the user.
        out = await DeviceToolRunner.run(call("calendar_create_event", #"{"title":"x","start":"2026-10-20T10:00:00Z","end":"2026-10-20T09:00:00Z"}"#), policy: all, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "INVALID_ARGS" && source.writes == 1 && prompts == 2)
        out = await DeviceToolRunner.run(call("reminders_create", #"{"title":"买牛奶","due":"someday"}"#), policy: all, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "INVALID_ARGS" && source.writes == 1 && prompts == 2)

        // Completing an unknown reminder never prompts or writes.
        out = await DeviceToolRunner.run(call("reminders_complete", #"{"id":"missing"}"#), policy: all, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "INVALID_ARGS" && source.writes == 1 && prompts == 2)
        out = await DeviceToolRunner.run(call("reminders_complete", #"{"id":"r1"}"#), policy: all, source: source, approve: approveYes)
        assert(json(out)["ok"] as? Bool == true && source.writes == 2 && prompts == 3)

        // Kind isolation: enabling contacts does not allow reminders writes.
        source = FakeSource(); prompts = 0
        out = await DeviceToolRunner.run(call("reminders_create", #"{"title":"x"}"#), policy: DeviceToolPolicy(enabled: [.contacts]), source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "CAPABILITY_DENIED" && source.writes == 0 && prompts == 0)
        out = await DeviceToolRunner.run(call("contacts_search", #"{"query":"张"}"#), policy: DeviceToolPolicy(enabled: [.contacts]), source: source, approve: approveYes)
        assert(payload(out)["count"] as? Int == 1 && source.reads == 1)
        out = await DeviceToolRunner.run(call("location_current", "{}"), policy: all, source: source, approve: approveYes)
        assert(DeviceToolSummary.of(out) == (true, "已完成"), "Do not persist location names in execution records")
        assert(DeviceToolSummary.of(#"{"ok":false,"error":"USER_DECLINED"}"#).text == "用户已拒绝")

        // Large reads stay valid JSON, report truncation and retain complete rows.
        source = FakeSource()
        source.stored = (0..<100).map { DeviceReminder(id: "r\($0)", title: String(repeating: "较长标题", count: 25), due: nil, completed: false, list: "测试", notes: String(repeating: "长备注", count: 200)) }
        out = await DeviceToolRunner.run(call("reminders_list", "{}"), policy: all, source: source, approve: approveYes)
        let bounded = payload(out), rows = bounded["reminders"] as? [[String: Any]] ?? []
        assert(json(out)["ok"] as? Bool == true && bounded["truncated"] as? Bool == true)
        assert(bounded["count"] as? Int == 100 && !rows.isEmpty && rows.count < 100)
        assert(bounded["returnedCount"] as? Int == rows.count && PhoneToolEnvelope.parse(out).output.count <= DeviceToolRunner.maxOutputCharacters)
        assert(DeviceToolSummary.of(out).text == "已读取 \(rows.count) 条")
        // A read that found nothing is `empty` (NO_RESULTS), not a failure.
        let emptySource = FakeSource(); emptySource.stored = []
        let nothing = await DeviceToolRunner.run(call("reminders_list", "{}"), policy: all, source: emptySource, approve: approveYes)
        assert(json(nothing)["ok"] as? Bool == true && json(nothing)["status"] as? String == "empty" && json(nothing)["code"] as? String == "NO_RESULTS" && payload(nothing)["count"] as? Int == 0)
        assert(DeviceToolSummary.of(#"{"ok":false,"message":"private address"}"#).text == "执行失败")

        // A switch revoked before execution or while approval is open stops all access.
        source = FakeSource(); prompts = 0
        out = await DeviceToolRunner.run(create, policy: all, source: source, approve: approveYes, isAllowed: { false })
        assert(json(out)["code"] as? String == "CAPABILITY_DENIED" && source.writes == 0 && prompts == 0)
        var enabled = true
        out = await DeviceToolRunner.run(create, policy: all, source: source, approve: { _ in enabled = false; return true }, isAllowed: { enabled })
        assert(json(out)["code"] as? String == "CAPABILITY_DENIED" && source.writes == 0)
        // An affirmative tap cannot override a turn restriction received during the prompt.
        let queue = PhoneSupplements()
        let liveGate = PhoneDispatchGate().narrowed { queue.allows($0) }
        let revokedAfterTap = await PhoneExecutionScope.$dispatch.withValue(liveGate) {
            await DeviceToolRunner.run(create, policy: all, source: source, approve: { _ in
                await MainActor.run { assert(queue.add("不要再使用任何工具")) }
                return true
            }, isAllowed: { true })
        }
        assert(json(revokedAfterTap)["code"] as? String == "CAPABILITY_DENIED" && source.writes == 0)
        let pendingPermission = FakeSource()
        var permission = true
        pendingPermission.prompt = { permission = false }
        let revokedByOS = await DeviceToolRunner.run(create, policy: all, source: pendingPermission, approve: approveYes, isAllowed: { permission })
        assert(json(revokedByOS)["code"] as? String == "CAPABILITY_DENIED" && pendingPermission.writes == 0)
        let cancelledSource = FakeSource()
        let cancelledOutput = await Task {
            await DeviceToolRunner.run(create, policy: all, source: cancelledSource, approve: { _ in
                withUnsafeCurrentTask { $0?.cancel() }; return true
            })
        }.value
        assert(json(cancelledOutput)["code"] as? String == "ABORTED" && cancelledSource.writes == 0)
        // Approval must show every user-visible field that will be written.
        let withNotes = call("reminders_create", #"{"title":"测试提醒","notes":"需确认的备注"}"#)
        out = await DeviceToolRunner.run(withNotes, policy: all, source: source, approve: { request in
            assert(request.detail.contains("需确认的备注")); return false
        })
        assert(json(out)["code"] as? String == "PERMISSION_DENIED")

        // Batch validation happens before any call executes (32 calls per response, shared contract; was 8).
        do { try DeviceToolLoop.validateBatch([call("a", "{}", id: "x"), call("b", "{}", id: "x")]); assert(false, "duplicate ids") } catch {}
        do { try DeviceToolLoop.validateBatch((0..<33).map { call("a", "{}", id: "id\($0)") }); assert(false, "too many calls") } catch {}
        do { try DeviceToolLoop.validateBatch((0..<32).map { call("a", "{}", id: "id\($0)") }) } catch { assert(false, "32 calls are allowed") }
        do { try DeviceToolLoop.validateBatch([call("a", "{}", id: "")]); assert(false, "empty id") } catch {}
        do { try DeviceToolLoop.validateBatch([call("a", "{}", id: "1"), call("b", "{}", id: "2")]) } catch { assert(false, "valid batch") }
        do { try DeviceToolLoop.validateBatch([call("b", "{}", id: "previous")], previousCallIDs: ["previous"]); assert(false, "reused ID across rounds") } catch {}
        do { try DeviceToolLoop.validateBatch([call("b", "{}", id: "next")], previousCallIDs: ["previous"]) } catch { assert(false, "fresh ID across rounds") }

        // Responses parsing: a completed response with a function call and no text.
        var stream = ChatGPTStream()
        let reasoning: [String: Any] = ["type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "opaque"]
        let fc: [String: Any] = ["type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "calendar_list_events", "arguments": #"{"start":"a","end":"b"}"#, "status": "completed"]
        func event(_ object: [String: Any]) -> String { String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8)! }
        try! stream.accept(event(["type": "response.completed", "response": ["status": "completed", "output": [reasoning, fc]]]))
        assert(stream.completed && stream.functionCalls == [ResponsesFunctionCall(callID: "call_1", name: "calendar_list_events", arguments: #"{"start":"a","end":"b"}"#)])
        assert(stream.outputItems.count == 2)

        // Canonical output missing: fall back to finished streamed items in order.
        var streamed = ChatGPTStream()
        try! streamed.accept(event(["type": "response.output_item.done", "output_index": 1, "item": fc]))
        try! streamed.accept(event(["type": "response.output_item.done", "output_index": 0, "item": reasoning]))
        try! streamed.accept(event(["type": "response.completed", "response": ["status": "completed", "output": []]]))
        assert(streamed.outputItems.first?["type"] as? String == "reasoning" && streamed.functionCalls.count == 1)

        // Unfinished function calls are refused rather than executed.
        var unfinished = ChatGPTStream()
        var pending = fc; pending["status"] = "in_progress"
        do { try unfinished.accept(event(["type": "response.completed", "response": ["status": "completed", "output": [pending]]])); assert(false, "must refuse") } catch {}
        assert(unfinished.functionCalls.isEmpty || !unfinished.completed)

        // Plain text replies expose no calls.
        var text = ChatGPTStream()
        try! text.accept(event(["type": "response.completed", "response": ["status": "completed", "output": [["type": "message", "content": [["type": "output_text", "text": "你好", "annotations": []]]]]]]))
        assert(text.functionCalls.isEmpty && (try? text.result()) == "你好")

        // Follow-up input replays output items verbatim, then one output per call.
        let previous: [Any] = [["role": "user", "content": "我明天有什么安排"]]
        let next = DeviceToolLoop.followUpInput(previous: previous, output: stream.outputItems, results: [(callID: "call_1", output: #"{"ok":true}"#)])
        assert(next.count == 4)
        assert((next[1] as? [String: Any])?["encrypted_content"] as? String == "opaque")
        assert((next[2] as? [String: Any])?["call_id"] as? String == "call_1")
        let output = next[3] as? [String: Any]
        assert(output?["type"] as? String == "function_call_output" && output?["call_id"] as? String == "call_1" && output?["output"] as? String == #"{"ok":true}"#)

        // Results with a screenshot add one user image message after every function output.
        let jpeg = Data([0xFF, 0xD8, 0xFF])
        let mixed: [(callID: String, result: PhoneToolResult)] = [
            ("call_1", PhoneToolResult(output: #"{"ok":true,"screenshot":"attached"}"#, imageJPEG: jpeg, imageURL: "https://a.example")),
            ("call_2", PhoneToolResult(output: #"{"ok":true}"#))]
        let withImage = DeviceToolLoop.followUpInput(previous: previous, output: stream.outputItems, results: mixed)
        assert(withImage.count == 6)
        assert((withImage[3] as? [String: Any])?["type"] as? String == "function_call_output" && (withImage[4] as? [String: Any])?["call_id"] as? String == "call_2")
        let imageItem = withImage[5] as? [String: Any]
        assert(imageItem?["role"] as? String == "user")
        let imageParts = imageItem?["content"] as? [[String: Any]]
        assert(imageParts?[0]["text"] as? String == "[web_screenshot of https://a.example]")
        assert(imageParts?[1]["type"] as? String == "input_image" && imageParts?[1]["image_url"] as? String == "data:image/jpeg;base64," + jpeg.base64EncodedString())
        let textOnly = DeviceToolLoop.followUpInput(previous: previous, output: stream.outputItems, results: [("call_1", PhoneToolResult(output: #"{"ok":true}"#))])
        assert(textOnly.count == 4, "no image message without a screenshot")
        // Audit I21: a completed image_generation_call of the same turn is replayed without its base64 result.
        let imageCall: [String: Any] = ["type": "image_generation_call", "id": "ig_1", "status": "completed", "result": String(repeating: "A", count: 4000), "revised_prompt": "cat"]
        let replayed = DeviceToolLoop.followUpInput(previous: previous, output: [imageCall, fc], results: [(callID: "call_1", output: "{}")])
        let replayedImage = replayed[1] as? [String: Any]
        assert(replayedImage?["type"] as? String == "image_generation_call" && replayedImage?["id"] as? String == "ig_1" && replayedImage?["result"] == nil && replayedImage?["revised_prompt"] as? String == "cat")
        assert((replayed[2] as? [String: Any])?["call_id"] as? String == "call_1")
        // Audit I9: earlier rounds' screenshot items are reduced to their caption; this round's images are byte-budgeted.
        let secondRound = DeviceToolLoop.followUpInput(previous: withImage, output: [fc], results: [("call_1", PhoneToolResult(output: "{}", imageJPEG: Data(count: 7 * 1024 * 1024), imageURL: "https://big.example"))])
        assert(((secondRound[5] as? [String: Any])?["content"] as? [[String: Any]])?.count == 1, "old screenshot keeps only its caption")
        let oversize = secondRound.last as? [String: Any]
        let oversizeParts = oversize?["content"] as? [[String: Any]]
        assert(oversize?["role"] as? String == "user" && oversizeParts?.count == 1 && oversizeParts?[0]["text"] as? String == "[web_screenshot of https://big.example]", "an image over the byte budget is replaced by its caption")

        // Unified context: web tools follow the Agent's network grant, dispatch by name, device tools otherwise.
        var webCalls = 0, deviceCalls = 0
        let webContext = WebToolContext(execute: { call in webCalls += 1; return PhoneToolResult(output: #"{"ok":true,"url":"\#(call.name)"}"#) })
        let unified = DeviceToolContext(policy: DeviceToolPolicy(enabled: [.contacts]), execute: { _ in deviceCalls += 1; return #"{"ok":true}"# }, web: webContext)
        assert(unified.definitions.map(\.name) == ["contacts_search", "open_url", "web_screenshot"])
        // read_history joins only when the turn carries the desktop summary (ChatStore decides).
        var historyCalls = 0
        let withHistory = DeviceToolContext(policy: DeviceToolPolicy(), execute: { _ in "{}" }, history: HistoryToolContext(execute: { _ in historyCalls += 1; return PhoneToolEnvelope.success("ok") }))
        assert(withHistory.definitions.map(\.name) == ["read_history"] && withHistory.instructions.contains("read_history") && withHistory.statusText(for: call("read_history", "{}")) == "正在读取早期对话…")
        _ = await withHistory.perform(call("read_history", "{}"))
        assert(historyCalls == 1)
        assert(unified.definitions.allSatisfy { $0.responsesDefinition["type"] as? String == "function" && ($0.chatCompletionsDefinition["function"] as? [String: Any])?["name"] as? String == $0.name && $0.anthropicDefinition["input_schema"] != nil })
        assert(unified.instructions.contains("通讯录") && unified.instructions.contains("open_url"))
        assert(unified.statusText(for: call("web_screenshot", "{}")) == "正在截图网页…" && unified.statusText(for: call("open_url", "{}")) == "正在打开网页…" && unified.statusText(for: call("contacts_search", "{}")) == "正在读取手机数据…")
        _ = await unified.perform(call("open_url", #"{"url":"https://a.example"}"#))
        _ = await unified.perform(call("contacts_search", #"{"query":"a"}"#))
        assert(webCalls == 1 && deviceCalls == 1)
        let withoutWeb = DeviceToolContext(policy: DeviceToolPolicy(enabled: [.contacts]), execute: { _ in deviceCalls += 1; return #"{"ok":false,"error":"UNKNOWN_TOOL"}"# })
        assert(withoutWeb.definitions.map(\.name) == ["contacts_search"] && !withoutWeb.instructions.contains("open_url"))
        _ = await withoutWeb.perform(call("open_url", "{}"))
        assert(webCalls == 1 && deviceCalls == 2, "web calls fall through to the device runner when web tools are not offered")
        let webOnly = DeviceToolContext(policy: DeviceToolPolicy(), execute: { _ in "{}" }, web: webContext)
        assert(webOnly.definitions.map(\.name) == ["open_url", "web_screenshot"] && webOnly.toolSet.definitions.count == 2 && webOnly.toolSet.instructions == WebPageToolSpec.instructions)

        // Reading permissions must never infer a grant from a device switch.
        let freshReadName = "melo.phone-perms.read-only.\(UUID().uuidString)"
        let freshRead = UserDefaults(suiteName: freshReadName)!
        defer { freshRead.removePersistentDomain(forName: freshReadName) }
        DeviceToolPolicy(enabled: [.contacts]).save(freshRead)
        let readOnly = PhoneAgentPermissions.load(freshRead)
        assert(!readOnly.allows("melo", .contacts), "reading new device settings must not grant personal data to an Agent")
        assert(freshRead.object(forKey: PhoneAgentPermissions.migratedKey) == nil, "read must not mark a migration completed")

        // Per-Agent phone permissions: baseline keeps search/images, never data.
        let perms = UserDefaults(suiteName: "melo.phone-perms.test.\(UUID().uuidString)")!
        var phone = PhoneAgentPermissions.load(perms)
        assert(phone.allowed("writer") == [.network, .generateMedia, .location])
        let device = DeviceToolPolicy(enabled: [.calendar, .contacts])
        assert(phone.devicePolicy(for: "writer", device: device).enabled.isEmpty, "no Agent gets personal phone data by default")
        // Location is one switch for the app (2026-12-26): every Agent follows the device switch, no Agent has its own.
        assert(phone.devicePolicy(for: "writer", device: DeviceToolPolicy(enabled: [.calendar, .location])).enabled == [.location])
        assert(phone.devicePolicy(for: "writer", device: DeviceToolPolicy(enabled: [.calendar])).enabled.isEmpty, "off for the app is off for everyone")
        var refused = phone; refused.set("writer", .location, false)
        assert(refused.allows("writer", .location) && !PhoneCapability.perAgent.contains(.location) && PhoneCapability.perAgent.count == PhoneCapability.allCases.count - 1)
        let place = UserDefaults(suiteName: "melo.location-on.test.\(UUID().uuidString)")!
        DeviceToolPolicy(enabled: [.contacts]).save(place)
        DeviceToolPolicy.initializeAtLaunch(place)
        assert(DeviceToolPolicy.load(place).enabled == [.contacts, .location], "on once, beside what the user chose")
        DeviceToolPolicy(enabled: [.contacts]).save(place)
        DeviceToolPolicy.initializeAtLaunch(place)
        assert(DeviceToolPolicy.load(place).enabled == [.contacts], "a later off stays off")
        phone.set("writer", .calendar, true); phone.set("writer", .network, false); phone.save(perms)
        let reloaded = PhoneAgentPermissions.load(perms)
        assert(reloaded.allows("writer", .calendar) && !reloaded.allows("writer", .network) && reloaded.allows("writer", .generateMedia))
        // Device switch and Agent grant must both allow: reminders granted to the Agent but off on the device stays off.
        phone.set("writer", .reminders, true)
        assert(phone.devicePolicy(for: "writer", device: device).enabled == [.calendar])
        assert(phone.devicePolicy(for: "analyst", device: device).enabled.isEmpty, "grants never leak across Agents")

        // Migration: legacy device-wide kinds go to the default Agent only, once.
        let legacy = UserDefaults(suiteName: "melo.phone-perms.legacy.\(UUID().uuidString)")!
        DeviceToolPolicy(enabled: [.calendar, .location]).save(legacy)
        PhoneAgentPermissions.initializeAtLaunch(legacy)
        let migrated = PhoneAgentPermissions.load(legacy)
        assert(migrated.allowed("melo") == [.network, .generateMedia, .calendar, .location])
        assert(migrated.devicePolicy(for: "writer", device: DeviceToolPolicy(enabled: [.calendar, .location])).enabled == [.location])
        var revoked = migrated; revoked.set("melo", .calendar, false); revoked.save(legacy)
        assert(!PhoneAgentPermissions.load(legacy).allows("melo", .calendar), "migration never re-grants after the user revokes")

        // Both first-use orders after application launch must leave new data
        // access denied, including after relaunch and repeated policy reads.
        for readFirst in [false, true] {
            let name = "melo.phone-perms.startup.\(UUID().uuidString)"
            let defaults = UserDefaults(suiteName: name)!
            defer { defaults.removePersistentDomain(forName: name) }
            PhoneAgentPermissions.initializeAtLaunch(defaults)
            if readFirst { _ = PhoneAgentPermissions.load(defaults) }
            DeviceToolPolicy(enabled: [.contacts]).save(defaults)
            PhoneAgentPermissions.initializeAtLaunch(defaults)
            let effective = PhoneAgentPermissions.load(defaults).devicePolicy(for: "melo", device: DeviceToolPolicy.load(defaults))
            source = FakeSource(); prompts = 0
            out = await DeviceToolRunner.run(call("contacts_search", #"{"query":"fixture"}"#), policy: effective, source: source, approve: approveYes)
            assert(json(out)["code"] as? String == "CAPABILITY_DENIED" && source.reads == 0 && prompts == 0)
        }
        // Existing explicit revocations survive an unfinished migration and
        // subsequent launches; a device-level grant cannot overwrite them.
        let existingName = "melo.phone-perms.existing.\(UUID().uuidString)"
        let existing = UserDefaults(suiteName: existingName)!
        defer { existing.removePersistentDomain(forName: existingName) }
        DeviceToolPolicy(enabled: [.contacts]).save(existing)
        var explicit = PhoneAgentPermissions(); explicit.set("melo", .contacts, false); explicit.save(existing)
        PhoneAgentPermissions.initializeAtLaunch(existing)
        assert(!PhoneAgentPermissions.load(existing).allows("melo", .contacts))
        PhoneAgentPermissions.initializeAtLaunch(legacy)
        assert(!PhoneAgentPermissions.load(legacy).allows("melo", .calendar))

        // The actual UI gate must permit revocation while the device kind is
        // off. Persist it and re-enable the device: the source still cannot run.
        var removable = PhoneAgentPermissions(); removable.set("writer", .contacts, true)
        assert(removable.canEdit("writer", .contacts, device: DeviceToolPolicy()))
        assert(!removable.canEdit("analyst", .contacts, device: DeviceToolPolicy()))
        removable.set("writer", .contacts, false); removable.save(existing)
        let afterRevoke = PhoneAgentPermissions.load(existing)
        let reenabled = afterRevoke.devicePolicy(for: "writer", device: DeviceToolPolicy(enabled: [.contacts]))
        source = FakeSource(); prompts = 0
        out = await DeviceToolRunner.run(call("contacts_search", #"{"query":"fixture"}"#), policy: reenabled, source: source, approve: approveYes)
        assert(json(out)["code"] as? String == "CAPABILITY_DENIED" && source.reads == 0 && prompts == 0)
        assert(afterRevoke.canEdit("writer", .contacts, device: DeviceToolPolicy(enabled: [.contacts])))
        assert(afterRevoke.canEdit("writer", .network, device: DeviceToolPolicy()))

        // A grant revoked mid-reply stops the next call before the data source.
        source = FakeSource(); prompts = 0
        var grant = true
        out = await DeviceToolRunner.run(call("contacts_search", #"{"query":"张"}"#), policy: all, source: source, approve: approveYes, isAllowed: { grant })
        assert(json(out)["ok"] as? Bool == true && source.reads == 1)
        grant = false
        out = await DeviceToolRunner.run(call("contacts_search", #"{"query":"张"}"#), policy: all, source: source, approve: approveYes, isAllowed: { grant })
        assert(json(out)["ok"] as? Bool != true && source.reads == 1)

        print("DeviceToolsTests passed")
    }
}
