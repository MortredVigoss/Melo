import Foundation
import CryptoKit

struct ExecutionImageProgress: Codable, Equatable {
    var requested = 1
    var saved = 0
    var startedAt = timestamp()
    var finishedAt: String?
    var percent: Int { min(100, max(0, saved) * 100 / max(1, requested)) }
}

enum ExecutionClock {
    static func date(_ value: String?) -> Date? {
        guard let value else { return nil }
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = parser.date(from: value) { return date }
        parser.formatOptions = [.withInternetDateTime]
        return parser.date(from: value)
    }
    static func elapsed(_ start: String?, end: Date?) -> Double? {
        guard let start = date(start), let end, end >= start else { return nil }
        return end.timeIntervalSince(start) * 1000
    }
}

struct ExecutionStage: Codable, Equatable, Identifiable {
    var id: String
    var module = "create"
    var channel: String?
    var name: String
    var status: String
    var input = ""
    var output = ""
    var messageId: String?
    var messageParams: [String: SyncValue]?
    var outputMessageId: String?
    var outputMessageParams: [String: SyncValue]?
    var model: String?
    var returnedModel: String?
    var startedAt: String?
    var finishedAt: String?
    // Local API receipt; omitted from the frozen v1 sync projection.
    var api: [String: SyncValue]?
    // Task space (plan C): internal member role, its round limit and the bounded
    // evaluation snapshot. Local scene only; the frozen v1 sync projection omits them.
    var role: String?
    var limits: [String: Int]?
    var evaluation: SyncValue?
    // The delivery check's requirements and cited evidence (review 2026-11-07); local scene only.
    var goalReview: SyncValue?
}

struct ExecutionOperation: Codable, Equatable, Identifiable {
    var id: String
    var module = "search"
    var name = "native_web_search"
    var status = "queued"
    var provider = "ChatGPT"
    var input = ""
    var output = ""
    var query = ""
    var resultSummary = ""
    /// When the call started and ended (ISO 8601). Records from before
    /// 2026-11-07 have neither; the task space then shows no time for them.
    var startedAt: String? = nil
    var finishedAt: String? = nil
    static let terminalStatuses: Set<String> = ["completed", "failed", "cancelled", "interrupted"]
}
struct ExecutionSource: Codable, Equatable, Identifiable {
    var id: String
    var url: String
    var title: String
    var titleProvided = false
    var order: Int
    var rank: Int
    var reading = "unknown"
    var appeared = false
    var accessed = false
    var opened = false
    var cited = false
    var citationUrl: String?
    var citationLabel: String?
    var providers = ["ChatGPT"]
    var queries: [String] = []

    static func merge(_ incoming: ExecutionSource, into sources: inout [ExecutionSource]) {
        guard let identity = WebSource.identity(incoming.url) else { return }
        guard let index = sources.firstIndex(where: { WebSource.identity($0.url) == identity }) else {
            var source = incoming
            if sources.contains(where: { $0.id == source.id }) { source.id = "source-" + UUID().uuidString }
            sources.append(source); return
        }
        // Keep the first node ID and all recorded evidence across legacy duplicates.
        if incoming.titleProvided { sources[index].title = incoming.title; sources[index].titleProvided = true }
        sources[index].rank = min(sources[index].rank, incoming.rank)
        sources[index].appeared = sources[index].appeared || incoming.appeared
        sources[index].opened = sources[index].opened || incoming.opened
        sources[index].accessed = sources[index].accessed || incoming.accessed
        sources[index].cited = sources[index].cited || incoming.cited
        let weight = ["unknown": 0, "snippet": 1, "partial": 2, "range-unknown": 2, "extracted": 3]
        if weight[incoming.reading, default: -1] > weight[sources[index].reading, default: 0] { sources[index].reading = incoming.reading }
        if let url = incoming.citationUrl, WebSource.identity(url) == identity { sources[index].citationUrl = url }
        if let label = incoming.citationLabel { sources[index].citationLabel = label }
        for value in incoming.providers where !sources[index].providers.contains(value) { sources[index].providers.append(value) }
        for value in incoming.queries where !sources[index].queries.contains(value) { sources[index].queries.append(value) }
    }
}
enum ReasoningAppearance: String, Equatable {
    case low, medium, high, max

    static func level(_ value: Any?) -> Self? {
        switch (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "none", "minimal", "disabled", "low": return .low
        case "medium": return .medium
        case "high": return .high
        case "xhigh", "max", "ultra": return .max
        default: return nil
        }
    }

    static func reported(_ body: [String: Any]) -> Self? {
        if (body["thinking"] as? [String: Any])?["type"] as? String == "disabled" { return .low }
        let reasoning = body["reasoning"] as? [String: Any]
        let output = body["output_config"] as? [String: Any]
        let generation = body["generationConfig"] as? [String: Any]
        let thinking = generation?["thinkingConfig"] as? [String: Any]
        return level(reasoning?["effort"] ?? body["reasoning_effort"] ?? output?["effort"] ?? thinking?["thinkingLevel"])
    }
}

struct ExecutionObservation: Equatable {
    var reasoningAppearance: ReasoningAppearance?
    var revision = 0
    var operations: [ExecutionOperation] = []
    var sources: [ExecutionSource] = []
    var returnedModel: String?
    var pipeline: [ExecutionStage] = []
    private var summaryParts: [String: [Int: String]] = [:]
    private var summarySequences: [String: Int] = [:]
    private var requestStarted: TimeInterval
    init(requestStarted: TimeInterval = ProcessInfo.processInfo.systemUptime) { self.requestStarted = requestStarted }
    /// Which model request of the reply this observation reports: "" for the first, otherwise the
    /// suffix of its stage ids. Every request has its own "模型请求" stage, as on the desktop
    /// (`model:<n>`). With one shared id the stage closed after the first response: later requests
    /// were not shown, and model time and token totals counted that one request only (2026-11-10).
    var requestKey = ""
    var modelStageID: String { requestKey.isEmpty ? "model:response" : "model:response:" + requestKey }
    var formatStageID: String { requestKey.isEmpty ? "reply:format" : "reply:format:" + requestKey }
    /// The key of the request made in loop pass `iteration` (0-based). `attempt` counts the requests
    /// of that same pass (a retry after condensing, or at the service's default image size).
    /// `continuation` marks a reply that was continued after a pause: it repeats the pass it was paused
    /// in, and that request is a new one, shown next to the one that was cut off.
    static func requestKey(iteration: Int, attempt: Int = 1, continuation: String = "") -> String {
        if iteration <= 0 && attempt <= 1 && continuation.isEmpty { return "" }
        return String(max(0, iteration) + 1) + (continuation.isEmpty ? "" : "c" + continuation) + (attempt > 1 ? "r" + String(attempt) : "")
    }
    /// The API transports keep one observation for the whole reply: a new request starts its own stage.
    mutating func beginRequest(_ key: String) { requestKey = key; requestStarted = ProcessInfo.processInfo.systemUptime }
    /// When the first event and the first text of this request arrived, measured by the transport that
    /// streamed it. Not set for a request that was not streamed: its receipt then records the whole
    /// duration as the time to the first event, as before.
    mutating func firstResponse(eventMs: Double?, textMs: Double?) {
        guard let index = pipeline.firstIndex(where: { $0.id == modelStageID }) else { return }
        var api = pipeline[index].api ?? [:]
        if let eventMs, eventMs.isFinite, eventMs >= 0, api["firstEventMs"] == nil { api["firstEventMs"] = .number(eventMs.rounded()) }
        if let textMs, textMs.isFinite, textMs >= 0, api["firstTextMs"] == nil { api["firstTextMs"] = .number(textMs.rounded()) }
        if api != pipeline[index].api { pipeline[index].api = api; revision += 1 }
    }
    mutating func apiReceipt(_ response: [String: Any], transport: String, finishReason: String? = nil) {
        guard let index = pipeline.firstIndex(where: { $0.id == modelStageID }) else { return }
        var api = pipeline[index].api ?? [:]
        func identifier(_ value: Any?) -> SyncValue? {
            guard let value = value as? String, value.range(of: #"^[A-Za-z0-9._:/-]{1,200}$"#, options: .regularExpression) != nil else { return nil }
            return .string(value)
        }
        func count(_ value: Any?) -> Double? {
            guard let n = value as? NSNumber, String(cString: n.objCType) != "c" else { return nil }
            let value = n.doubleValue
            return value.isFinite && value >= 0 && value <= 9007199254740991 && value.rounded() == value ? value : nil
        }
        for (key, value) in [("responseId", response["id"]), ("reportedModel", response["model"]), ("responseStatus", response["status"]), ("transport", transport as Any?), ("finishReason", finishReason as Any?)] {
            if let value = identifier(value) { api[key] = value }
        }
        let elapsed = max(0, ((ProcessInfo.processInfo.systemUptime - requestStarted) * 1000).rounded())
        api["durationMs"] = .number(elapsed)
        if api["firstEventMs"] == nil { api["firstEventMs"] = .number(elapsed) }
        if let raw = response["usage"] as? [String: Any] {
            let inputDetails = (raw["input_tokens_details"] ?? raw["prompt_tokens_details"]) as? [String: Any] ?? [:]
            let outputDetails = (raw["output_tokens_details"] ?? raw["completion_tokens_details"]) as? [String: Any] ?? [:]
            var values: [String: Any?] = ["input":raw["input_tokens"] ?? raw["prompt_tokens"], "output":raw["output_tokens"] ?? raw["completion_tokens"], "total":raw["total_tokens"], "cached":inputDetails["cached_tokens"] ?? raw["cache_read_input_tokens"], "cacheWrite":inputDetails["cache_write_tokens"] ?? raw["cache_creation_input_tokens"], "reasoning":outputDetails["reasoning_tokens"]]
            if transport == "anthropic", raw["cache_read_input_tokens"] != nil || raw["cache_creation_input_tokens"] != nil {
                if let input = count(raw["input_tokens"]), let read = count(raw["cache_read_input_tokens"] ?? 0), let write = count(raw["cache_creation_input_tokens"] ?? 0) { values["input"] = input + read + write }
                else { values.removeValue(forKey: "input") }
            }
            let usage = values.compactMapValues { count($0).map(SyncValue.number) }
            if !usage.isEmpty { api["usage"] = .object(usage) }
        }
        if api != pipeline[index].api { pipeline[index].api = api; revision += 1 }
    }
    mutating func stage(_ id: String, name: String, status: String, output: String = "", model: String? = nil) {
        if let index = pipeline.firstIndex(where: { $0.id == id }) {
            guard !["completed", "failed", "cancelled", "interrupted"].contains(pipeline[index].status) else { return }
            guard pipeline[index].status != status || pipeline[index].output != output else { return }
            pipeline[index].status = status; pipeline[index].output = output
            if let model { pipeline[index].model = model }
            if status != "running" { pipeline[index].finishedAt = timestamp() }
            pipeline[index].returnedModel = returnedModel
        } else {
            pipeline.append(ExecutionStage(id: id, name: name, status: status, output: output, model: model, returnedModel: returnedModel,
                startedAt: status == "running" ? timestamp() : nil, finishedAt: status == "running" ? nil : timestamp()))
        }
        revision += 1
    }
    mutating func source(url: String, title: String = "", appeared: Bool = false, opened: Bool = false, cited: Bool = false, provider: String? = "ChatGPT") {
        guard let safe = WebSource.validated(title: title, url: url) else { return }
        var next = sources.count
        while sources.contains(where: { $0.id == "source-\(next)" }) { next += 1 }
        let existing = sources.first { WebSource.identity($0.url) == WebSource.identity(safe.url) }
        var incoming = ExecutionSource(id: "source-\(next)", url: safe.url, title: safe.title, order: sources.count, rank: existing?.rank ?? sources.count)
        incoming.titleProvided = !title.isEmpty
        incoming.providers = provider.map { [$0] } ?? []
        incoming.appeared = appeared; incoming.opened = opened; incoming.cited = cited
        if cited { incoming.citationUrl = safe.url; incoming.citationLabel = safe.title }
        ExecutionSource.merge(incoming, into: &sources)
        revision += 1
    }
    mutating func tool(_ item: [String: Any], fallbackID: String = "search") {
        guard item["type"] as? String == "web_search_call" else { return }
        let id = item["id"] as? String ?? fallbackID
        let index = operation(id)
        let status = item["status"] as? String ?? "in_progress"
        setStatus(status == "in_progress" || status == "searching" ? "running" : status, at: index)
        let action = item["action"] as? [String: Any] ?? [:]
        let queries = action["queries"] as? [String] ?? (action["query"] as? String).map { [$0] } ?? []
        if !queries.isEmpty {
            operations[index].query = queries.joined(separator: " · ")
            operations[index].input = String(queries.joined(separator: "\n").prefix(1000))
        }
        // Some completion summaries omit action; keep the earlier tool evidence.
        guard !action.isEmpty else { revision += 1; return }
        let kind = action["type"] as? String ?? "search"
        if let url = action["url"] as? String, kind == "open_page" || kind == "find_in_page" {
            source(url: url, opened: status == "completed")
            operations[index].input = url
            operations[index].resultSummary = kind == "open_page" ? "页面打开事件 · 正文范围未提供" : "页内查找事件 · 正文范围未提供"
        } else {
            let entries = action["sources"] as? [[String: Any]] ?? []
            for entry in entries { if let url = entry["url"] as? String { source(url: url, title: entry["title"] as? String ?? "", appeared: true) } }
            operations[index].resultSummary = entries.isEmpty ? (status == "completed" ? "搜索已返回 · 未提供候选列表" : "搜索执行中") : "服务返回 \(entries.count) 条候选"
        }
        operations[index].output = operations[index].resultSummary
        revision += 1
    }
    private mutating func operation(_ id: String) -> Int {
        if let index = operations.firstIndex(where: { $0.id == id }) { return index }
        var op = ExecutionOperation(id: id); op.startedAt = timestamp()
        operations.append(op); return operations.count - 1
    }
    private mutating func setStatus(_ status: String, at index: Int) {
        let terminal = ExecutionOperation.terminalStatuses
        if terminal.contains(operations[index].status) && !terminal.contains(status) { return }
        operations[index].status = status
        if terminal.contains(status), operations[index].finishedAt == nil { operations[index].finishedAt = timestamp() }
    }
    private mutating func publishSummary(_ itemID: String, status: String = "running") {
        let id = "model:summary:" + itemID
        let parts = summaryParts[itemID] ?? [:]
        let text = String(parts.keys.sorted().compactMap { parts[$0] }.joined(separator: "\n\n").prefix(12000))
        guard !text.isEmpty else { return }
        stage(id, name: "模型公开推理摘要", status: status, output: text)
        if let index = pipeline.firstIndex(where: { $0.id == id }) {
            pipeline[index].module = "compute"; pipeline[index].channel = "reasoning-summary"
        }
    }
    private mutating func summary(_ event: [String: Any]) {
        let type = event["type"] as? String ?? ""
        // Only the documented public summary channel; never reasoning_text or encrypted content.
        guard ["response.reasoning_summary_text.delta", "response.reasoning_summary_text.done", "response.reasoning_summary_part.added", "response.reasoning_summary_part.done"].contains(type),
              let id = event["item_id"] as? String, !id.isEmpty,
              let index = event["summary_index"] as? Int, (0..<64).contains(index),
              summaryParts[id] != nil || summaryParts.count < 32,
              !pipeline.contains(where: { $0.id == "model:summary:" + id && $0.status != "running" }) else { return }
        let key = "\(id):\(index)"
        if let sequence = event["sequence_number"] as? Int {
            guard sequence > summarySequences[key, default: -1] else { return }
            summarySequences[key] = sequence
        }
        let part = event["part"] as? [String: Any]
        if type.hasSuffix(".delta"), let delta = event["delta"] as? String {
            summaryParts[id, default: [:]][index] = String((summaryParts[id]?[index] ?? "").appending(delta).prefix(12000))
        } else if let text = event["text"] as? String ?? (part?["type"] as? String == "summary_text" ? part?["text"] as? String : nil) {
            summaryParts[id, default: [:]][index] = String(text.prefix(12000))
        }
        publishSummary(id, status: event["status"] as? String == "incomplete" ? "interrupted" : "running")
    }
    private mutating func summaryItem(_ item: [String: Any], done: Bool) {
        guard item["type"] as? String == "reasoning", let id = item["id"] as? String,
              summaryParts[id] != nil || summaryParts.count < 32,
              !pipeline.contains(where: { $0.id == "model:summary:" + id && $0.status != "running" }) else { return }
        if let parts = item["summary"] as? [[String: Any]], !parts.isEmpty {
            var values: [Int: String] = [:]
            for (index, part) in parts.prefix(64).enumerated() where part["type"] as? String == "summary_text" {
                if let text = part["text"] as? String { values[index] = String(text.prefix(12000)) }
            }
            if !values.isEmpty { summaryParts[id] = values }
        }
        publishSummary(id, status: item["status"] as? String == "incomplete" ? "interrupted" : done ? "completed" : "running")
    }
    mutating func accept(_ event: [String: Any]) {
        let type = event["type"] as? String ?? ""
        summary(event)
        if let response = event["response"] as? [String: Any] {
            if let tier = ReasoningAppearance.reported(response), tier != reasoningAppearance { reasoningAppearance = tier; revision += 1 }
            if let model = response["model"] as? String, model != returnedModel { returnedModel = model; revision += 1 }
            for item in response["output"] as? [[String: Any]] ?? [] { tool(item); summaryItem(item, done: type == "response.completed" && response["status"] as? String == "completed") }
        }
        if type == "response.created" { stage(modelStageID, name: "模型请求", status: "running", output: "服务已接收请求，等待输出") }
        if type == "response.output_text.delta" { stage(modelStageID, name: "模型请求", status: "running", output: "正在接收模型输出") }
        if type.hasPrefix("response.") {
            let elapsed = (ProcessInfo.processInfo.systemUptime - requestStarted) * 1000
            firstResponse(eventMs: elapsed, textMs: type == "response.output_text.delta" && !(event["delta"] as? String ?? "").isEmpty ? elapsed : nil)
        }
        if type == "response.completed", let response = event["response"] as? [String: Any], response["status"] as? String == "completed" {
            stage(modelStageID, name: "模型请求", status: "completed", output: "模型返回完成" + (returnedModel.map { " · 服务返回模型：\($0)" } ?? " · 服务未报告模型标识"))
            for id in Array(summaryParts.keys) { publishSummary(id, status: "completed") }
        }
        if ["response.failed", "response.incomplete", "error"].contains(type) {
            stage(modelStageID, name: "模型请求", status: "failed", output: "未取得完整响应")
            for id in Array(summaryParts.keys) { publishSummary(id, status: type == "response.incomplete" ? "interrupted" : "failed") }
        }
        if let item = event["item"] as? [String: Any] { tool(item); summaryItem(item, done: type == "response.output_item.done") }
        if type.hasPrefix("response.web_search_call."), let id = event["item_id"] as? String {
            let index = operation(id)
            let status = type.hasSuffix("completed") ? "completed" : type.hasSuffix("failed") ? "failed" : "running"
            setStatus(status, at: index); revision += 1
        }
        if let response = event["response"] as? [String: Any] { apiReceipt(response, transport: "responses") }
    }
}
extension ExecutionObservation {
    /// A member's native searches are its own: while its turn runs (`job`, the
    /// 1-based assignment number from AgentLoopHooks.onMemberJob) operations
    /// that name no job are tagged `job-N:`, the prefix its tool calls carry.
    /// Each model request streams its own observation, so the lead's earlier
    /// calls are never retagged.
    func taggedForMember(_ job: Int?) -> ExecutionObservation {
        guard let job else { return self }
        var tagged = self
        tagged.operations = operations.map { op in
            var op = op
            if op.id.range(of: #"(^|:)job-[0-9]+[:#]"#, options: .regularExpression) == nil { op.id = "job-\(job):" + op.id }
            return op
        }
        return tagged
    }
}
struct ExecutionActivity: Codable, Equatable {
    var startedAt: String
    var finishedAt: String?
}

struct ExecutionRecord: Codable, Identifiable, Equatable {
    var id: String { runId }
    var version = 1
    var runId = UUID().uuidString
    var requestId = UUID().uuidString
    var chatId: String
    var query: String
    var startedAt = timestamp()
    var finishedAt: String?
    /// Local attempt intervals. Old records stay unknown instead of inventing pause time.
    var activeIntervals: [ExecutionActivity]?
    var status = "running"
    var completion: AgentCompletionReceipt?
    var sequence = 0
    var operations: [ExecutionOperation] = []
    var pipeline: [ExecutionStage]?
    var sources: [ExecutionSource] = []
    var artifacts: [String] = []
    var selectedImageIds: [String] = []
    var requestedImages = 1
    // Local observation only; older records omit this and remain readable.
    var imageProgress: ExecutionImageProgress?
    var lastModule: String?
    var events: [String] = []
    var restSeed = "0"
    var messageId: String?
    var requestedModel: String
    var returnedModel: String?
    var observationNote = "手机直连 · 真实工具与交付记录，非模型内部思维"
    var sourceDevice: String?
    /// Phone tool calls of this run (redacted digest, hash, status/code, timing).
    /// Local only: the frozen v1 sync scene does not carry them.
    var toolCalls: [ExecutionToolCall]?
    static func executionHistory(_ records: [ExecutionRecord], chatID: String, enabled: Bool = true) -> String {
        guard enabled else { return "" }
        let scenes: [[String: Any]] = records.filter { $0.chatId == chatID }.suffix(3).compactMap { record in
            var snapshot = record
            if !snapshot.terminal { snapshot.status = "interrupted" }
            guard let data = try? JSONEncoder().encode(snapshot) else { return nil }
            return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        }
        guard !scenes.isEmpty else { return "" }
        return SharedLoopPolicy.value("executionContext", ["scenes": scenes]) as? String ?? ""
    }
    var terminal: Bool { ["completed", "failed", "cancelled", "interrupted"].contains(status) }
    // The native fallback also counts old phone receipts without rewriting the record.
    var displayedToolCount: Int {
        var ids = Set(operations.map(\.id))
        for stage in pipeline ?? [] where stage.module == "create" && ["completed", "failed", "cancelled", "interrupted"].contains(stage.status) {
            if stage.id.hasPrefix("web:") && ["网页 · 打开", "网页 · 截图"].contains(stage.name)
                || stage.id.hasPrefix("device:") && stage.name.hasPrefix("手机数据 · ")
                || stage.id.hasPrefix("history:") && stage.name == "早期对话 · 读取原文" { ids.insert(stage.id) }
        }
        return ids.count
    }
    func elapsedMilliseconds(now: Date = Date()) -> Double? {
        guard !runId.hasPrefix("legacy-") else { return nil }
        return ExecutionClock.elapsed(startedAt, end: terminal ? ExecutionClock.date(finishedAt) : now)
    }
    mutating func beginActivity(at: String = timestamp(), newRun: Bool = false) {
        if activeIntervals == nil { guard newRun else { return }; activeIntervals = [] }
        guard activeIntervals?.last?.finishedAt != nil || activeIntervals?.isEmpty == true else { return }
        activeIntervals?.append(ExecutionActivity(startedAt: at))
    }
    func activeMilliseconds(now: Date = Date()) -> Double? {
        guard let intervals = activeIntervals, !intervals.isEmpty else { return nil }
        return intervals.reduce(0) { total, item in
            total + (ExecutionClock.elapsed(item.startedAt, end: ExecutionClock.date(item.finishedAt) ?? (terminal ? ExecutionClock.date(finishedAt) : now)) ?? 0)
        }
    }
    func pausedMilliseconds(now: Date = Date()) -> Double? {
        guard let elapsed = elapsedMilliseconds(now: now), let active = activeMilliseconds(now: now) else { return nil }
        return max(0, elapsed - active)
    }
    func modelMilliseconds(now: Date = Date()) -> Double? {
        let end = terminal ? ExecutionClock.date(finishedAt) : now
        let intervals: [(Date, Date)] = (pipeline ?? []).compactMap { stage in
            guard stage.id.hasPrefix("model:"), stage.channel != "reasoning-summary", !stage.id.hasSuffix(":summary"),
                  let start = ExecutionClock.date(stage.startedAt) else { return nil }
            let done = ["completed", "failed", "cancelled", "interrupted"].contains(stage.status)
            guard let stop = ExecutionClock.date(stage.finishedAt) ?? (done ? nil : end), stop >= start else { return nil }
            return (start, stop)
        }.sorted { $0.0 < $1.0 }
        guard var interval = intervals.first else { return nil }
        var total = 0.0
        for next in intervals.dropFirst() {
            if next.0 > interval.1 { total += interval.1.timeIntervalSince(interval.0); interval = next }
            else { interval.1 = max(interval.1, next.1) }
        }
        return (total + interval.1.timeIntervalSince(interval.0)) * 1000
    }
    mutating func reconcileReferences(message: ChatMessage, annotations: [WebSource] = []) {
        guard message.role == "assistant", messageId == message.id else { return }
        let references = WebReplyFormatter.references(in: message.content, annotations: annotations)
        let cited = Set(references.compactMap { WebSource.identity($0.url) })
        var reconciled: [ExecutionSource] = []
        for var source in sources {
            source.cited = WebSource.identity(source.url).map { cited.contains($0) } ?? false
            if !source.cited { source.citationUrl = nil; source.citationLabel = nil }
            ExecutionSource.merge(source, into: &reconciled)
        }
        var observation = ExecutionObservation(); observation.sources = reconciled
        for source in references { observation.source(url: source.url, title: source.title, cited: true, provider: nil) }
        guard observation.sources != sources else { return }
        sources = observation.sources; sequence += 1
        // Reconciliation never creates tool calls or changes their completion state.
    }
    static func reconcilingHistory(_ records: [ExecutionRecord], chats: [Conversation], messageSources: [String: [WebSource]]) -> [ExecutionRecord] {
        var result = records
        for chat in chats {
            var query = chat.title
            for message in chat.messages {
                if message.role == "user" { query = message.content }
                guard message.role == "assistant" else { continue }
                let annotations = messageSources[message.id] ?? []
                if let index = result.firstIndex(where: { $0.chatId == chat.id && $0.messageId == message.id }) {
                    result[index].reconcileReferences(message: message, annotations: annotations)
                } else {
                    let references = WebReplyFormatter.references(in: message.content, annotations: annotations)
                    if !references.isEmpty { result.append(.legacy(chatID: chat.id, message: message, query: query, sources: references)) }
                }
            }
        }
        return result.sorted { ($0.startedAt, $0.runId) < ($1.startedAt, $1.runId) }
    }
    static func legacy(chatID: String, message: ChatMessage, query: String, sources: [WebSource]) -> ExecutionRecord {
        var record = ExecutionRecord(chatId: chatID, query: query, requestedModel: "")
        record.runId = "legacy-" + message.id; record.requestId = record.runId
        record.startedAt = message.createdAt; record.finishedAt = message.createdAt
        var observed = ExecutionObservation()
        for source in sources { observed.source(url: source.url, title: source.title, cited: true, provider: nil) }
        record.sources = observed.sources; record.messageId = message.id; record.status = "completed"
        record.lastModule = record.sources.isEmpty ? nil : "search"
        record.observationNote = "历史引用 · 当时未保存工具调用，不补造执行记录"
        return record
    }
    /// Tool callbacks carry a short outcome; page bodies, screenshots and device data
    /// never enter the scene. Native search snapshots may arrive again afterwards.
    /// A call may first be recorded as running when it starts, then completed
    /// in place; a finished call is never rewritten.
    mutating func recordPhoneOperation(id: String, module: String, name: String, status: String,
                                       summary: String, page: [String: Any] = [:], textRead: Bool = false) {
        guard !terminal else { return }
        // The v1 stage ID is bounded. Hash unusually long provider IDs without
        // aliasing two calls whose IDs have the same prefix.
        let receiptID = id.utf16.count <= 200 ? id : "phone:" + SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
        let existing = operations.firstIndex(where: { $0.id == receiptID })
        if let existing, operations[existing].status != "running" { return }
        var op = ExecutionOperation(id: receiptID, module: module, name: name, status: status, provider: "iPhone",
                                    output: summary, resultSummary: summary)
        op.startedAt = existing.flatMap { operations[$0].startedAt } ?? timestamp()
        if ExecutionOperation.terminalStatuses.contains(status) { op.finishedAt = timestamp() }
        if status == "running", let url = page["url"] as? String, let safe = WebSource.validated(title: "", url: url), safe.url.utf16.count <= 2200 { op.input = safe.url }
        if status == "completed",
           let url = (page["finalUrl"] as? String).flatMap({ $0.isEmpty ? nil : $0 }) ?? page["url"] as? String,
           let safe = WebSource.validated(title: page["title"] as? String ?? "", url: url), safe.url.utf16.count <= 4000 {
            if safe.url.utf16.count <= 2200 { op.input = safe.url }
            var source = ExecutionSource(id: "source-" + UUID().uuidString, url: safe.url, title: safe.title, order: sources.count, rank: sources.count)
            source.providers = ["iPhone"]; source.opened = true
            source.titleProvided = !(page["title"] as? String ?? "").isEmpty
            if textRead, let text = page["text"] as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                source.accessed = true
                source.reading = (page["pageCount"] as? Int ?? 1) > 1 || page["truncated"] as? Bool == true ? "partial" : "extracted"
            }
            ExecutionSource.merge(source, into: &sources)
        }
        if let existing { if op.input.isEmpty { op.input = operations[existing].input }; operations[existing] = op } else { operations.append(op) }
        lastModule = module; sequence += 1
    }
    mutating func observe(_ observation: ExecutionObservation) {
        guard !terminal else { return }
        for var op in observation.operations {
            let ended = ExecutionOperation.terminalStatuses.contains(op.status)
            if let index = operations.firstIndex(where: { $0.id == op.id }) {
                op.startedAt = op.startedAt ?? operations[index].startedAt
                op.finishedAt = op.finishedAt ?? operations[index].finishedAt ?? (ended ? timestamp() : nil)
                operations[index] = op
            } else {
                op.startedAt = op.startedAt ?? timestamp()
                if ended { op.finishedAt = op.finishedAt ?? timestamp() }
                operations.append(op)
            }
        }
        for source in observation.sources { ExecutionSource.merge(source, into: &sources) }
        if let model = observation.returnedModel { returnedModel = model }
        for stage in observation.pipeline { mergeStage(stage) }
        lastModule = pipeline?.last(where: { $0.status == "running" })?.module ?? operations.last?.module
        sequence += 1
    }
    private mutating func mergeStage(_ stage: ExecutionStage) {
        if pipeline == nil { pipeline = [] }
        if let index = pipeline?.firstIndex(where: { $0.id == stage.id }) {
            // "interrupted" is how a pause closes whatever was running. When the reply is continued the
            // same stage reports again (a member at work, the model request that was cut off) and takes
            // over; it used to stay "interrupted" for good. Completed, failed and cancelled stay final.
            guard !["completed", "failed", "cancelled"].contains(pipeline![index].status) else { return }
            // The time spent paused is not part of the stage: it restarts from the new report.
            let start = pipeline![index].status == "interrupted" ? stage.startedAt ?? pipeline![index].startedAt : pipeline![index].startedAt
            let requested = pipeline![index].model
            let previous = pipeline![index]
            pipeline![index] = stage
            pipeline![index].startedAt = start ?? stage.startedAt
            pipeline![index].model = requested ?? stage.model
            pipeline![index].role = stage.role ?? previous.role
            pipeline![index].limits = stage.limits ?? previous.limits
            pipeline![index].evaluation = stage.evaluation ?? previous.evaluation
            pipeline![index].goalReview = stage.goalReview ?? previous.goalReview
            // A member's task arrives once, when it starts; its report must not erase it.
            if stage.input.isEmpty { pipeline![index].input = previous.input }
        } else { pipeline?.append(stage) }
    }
    mutating func recordStage(_ id: String, name: String, status: String, output: String = "", input: String = "", model: String? = nil, role: String? = nil, rounds: Int? = nil, evaluation: SyncValue? = nil, goalReview: SyncValue? = nil, startedAt: String? = nil) {
        guard !terminal else { return }
        let module = id.hasPrefix("internal:") ? "compute" : "create"
        mergeStage(ExecutionStage(id: id, module: module, name: name, status: status, input: input, output: output, model: model,
            startedAt: startedAt ?? (status == "running" ? timestamp() : nil), finishedAt: status == "running" ? nil : timestamp(),
            role: ["research", "social", "calculate", "lookup", "execute"].contains(role ?? "") ? role : nil,
            limits: rounds.map { ["rounds": max(0, min(100, $0))] }, evaluation: evaluation, goalReview: goalReview))
        lastModule = module; sequence += 1
    }
    /// Adds one tool-call record; ignored once the run has ended.
    mutating func recordToolCall(_ call: ExecutionToolCall) {
        guard !terminal else { return }
        if toolCalls == nil { toolCalls = [] }
        toolCalls?.append(call); sequence += 1
    }
    mutating func markRendered(messageID: String) {
        guard terminal, messageId == messageID, pipeline?.contains(where: { $0.id == "reply:render" }) != true else { return }
        mergeStage(ExecutionStage(id: "reply:render", name: "本机聊天渲染", status: "completed", output: "回答已呈现到本机聊天界面；不代表用户已阅读", finishedAt: timestamp()))
        sequence += 1
    }
    mutating func finish(_ state: String, messageID: String? = nil) {
        guard !terminal else { return }
        status = state; finishedAt = timestamp(); messageId = messageID; sequence += 1
        if let index = activeIntervals?.indices.last, activeIntervals?[index].finishedAt == nil { activeIntervals?[index].finishedAt = finishedAt }
        for index in operations.indices where ["running", "queued", "in_progress"].contains(operations[index].status) { operations[index].status = state == "cancelled" ? "cancelled" : "interrupted" }
        for index in (pipeline ?? []).indices where ["running", "queued"].contains(pipeline![index].status) {
            pipeline![index].status = state == "cancelled" ? "cancelled" : state == "failed" ? "failed" : "interrupted"
            pipeline![index].finishedAt = finishedAt
        }
        restSeed = String(sequence * 37, radix: 36)
    }
}

struct ExecutionViewPreference: Codable {
    var focus: String?
    var more: Bool
    var slot: Int
    var zoom: Double
}

// Layout A (2026-11-06): when the task-space screen (the war room) opens and
// closes by itself. Same rule as desktop-ui/executionPanel.js and Android's
// WarRoomPresentation: a live run opens it once, at its first observable
// step (a tool call, an assignment or an evaluation); a plain reply never
// does; a run the user closed while it ran stays closed; when the run ends it
// hands back to the chat unless the user has touched it. It never covers a
// prompt that needs the user (a call held for permission, a device action, a
// capability request): it steps aside and comes back once that is answered.
extension ExecutionRecord {
    var hasObservableExecution: Bool { !operations.isEmpty || (pipeline ?? []).contains { $0.id.hasPrefix("internal:") || $0.id.hasPrefix("task-evaluation:") } }
    var isFinished: Bool { ["completed", "failed", "cancelled", "interrupted", "stopped"].contains(status) }
    var needsUser: Bool { !isFinished && (operations.contains { $0.status == "waiting" } || (pipeline ?? []).contains { $0.id.hasPrefix("routing:approval:") && ["waiting", "running", "queued"].contains($0.status) }) }
}
struct WarRoomPresentation {
    private(set) var autoOpened: Set<String> = []
    private(set) var dismissed: Set<String> = []
    private(set) var aside: Set<String> = []
    var touched = false
    /// `blocked`: something outside the record needs the user (a system prompt).
    mutating func shouldOpen(_ record: ExecutionRecord?, presented: Bool, blocked: Bool = false) -> Bool {
        guard let record, !presented, !blocked, !record.isFinished, !record.needsUser, record.hasObservableExecution, !autoOpened.contains(record.runId), !dismissed.contains(record.runId) else { return false }
        autoOpened.insert(record.runId); touched = false; return true
    }
    func shouldClose(_ record: ExecutionRecord?) -> Bool {
        guard let record else { return false }
        return record.isFinished && autoOpened.contains(record.runId) && !touched
    }
    /// The war room leaves the screen for a prompt; this is not the user closing it.
    mutating func stepAside(_ record: ExecutionRecord?) { if let record, !record.isFinished { aside.insert(record.runId) } }
    mutating func shouldReturn(_ record: ExecutionRecord?, blocked: Bool = false) -> Bool {
        guard let record, !blocked, !record.needsUser, !record.isFinished, aside.contains(record.runId), !dismissed.contains(record.runId) else { return false }
        aside.remove(record.runId); return true
    }
    mutating func userClosed(_ record: ExecutionRecord?) { if let record, !record.isFinished, !aside.contains(record.runId) { dismissed.insert(record.runId) } }
    /// Every opening or closing starts a new showing. A delayed hand-back belongs to
    /// the showing it was scheduled in: closing and reopening (a history view
    /// included) in the meantime makes it stale, so it never closes the new page.
    private(set) var showing = 0
    mutating func showingChanged() { showing += 1 }
    func isCurrent(_ scheduled: Int) -> Bool { scheduled == showing }
}
