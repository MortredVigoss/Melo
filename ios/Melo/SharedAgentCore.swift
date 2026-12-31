import Foundation
import CryptoKit
import JavaScriptCore

enum PhoneReplyLanguage {
    @TaskLocal static var current: String?
    static func resolve(_ text: String, agent: String? = nil, history: [[String: String]] = [], interfaceLanguage: String? = nil) -> String {
        SharedLoopPolicy.value("locale", ["agentLanguage": agent ?? "", "text": text, "chat": ["messages": history], "interfaceLanguage": interfaceLanguage ?? UserDefaults.standard.string(forKey: "melo.interfaceLanguage") ?? Locale.preferredLanguages.first ?? "en"]) as? String ?? "en"
    }
}

/// Additive persisted receipt; old records have no receipt and stay unknown.
struct AgentCompletionReceipt: Codable, Equatable, Sendable {
    var version: Int
    var kind: String
    var outcome: String
    var goalState: String
    var reason: String
    var evidenceIds: [String]
    var completedSteps: Int
    var summary: String
    var task: AgentGoalSnapshot? = nil
    var limitReason: String? = nil
    var dictionary: [String: Any]? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
    static func team(goal: String, reply: String, members: [[String: Any]], accepted: Bool, cancelled: Bool, budgetExceeded: Bool) -> Self? {
        guard let value = SharedLoopPolicy.value("teamCompletion", ["team": ["locale": PhoneReplyLanguage.current ?? PhoneReplyLanguage.resolve(goal), "goal": goal, "reply": reply, "members": members, "accepted": accepted, "cancelled": cancelled, "budgetExceeded": budgetExceeded]]), let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }
    static func make(goal: String, reply: String, observations: [[String: Any]] = [], terminalReason: String = "", task: [String: Any]? = nil) -> Self? {
        var input: [String: Any] = ["goal": goal, "reply": reply, "observations": observations, "terminalReason": terminalReason, "locale": PhoneReplyLanguage.current ?? PhoneReplyLanguage.resolve(goal)]
        if let task { input["task"] = task }
        guard let value = SharedLoopPolicy.value("completion", ["completion": input]),
              let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }
}

struct AgentGoalSnapshot: Codable, Equatable, Sendable {
    struct Requirement: Codable, Equatable, Sendable { var text: String; var status: String; var evidenceIds: [String] }
    var version: Int; var id: String; var original: String; var amendments: [String]; var revision: Int
    var evaluation: [String: AgentEvaluationValue]? = nil
    var limitDelivery: Bool? = nil; var limitReason: String? = nil; var deliveryCheck: String? = nil
    var corrections: Int; var requirements: [Requirement]; var decision: String?; var reason: String; var explanation: String?
}

final class PhoneGoalState {
    private var state: [String: Any]
    init(_ goal: String, history: [[String: Any]] = []) throws {
        guard let initial = SharedLoopPolicy.value("goal", ["action": "start", "goal": goal, "messages": history, "id": UUID().uuidString]) as? [String: Any] else { throw SharedAgentCoreError.unavailable }
        state = initial
    }
    var original: String { state["original"] as? String ?? "" }
    // Run on the queue's private admission copy. The live loop amends its
    // own state only when the corresponding user text reaches the model.
    func reserveSupplement(_ text: String) -> Bool {
        let input: [String: Any] = ["action": "amend", "state": state, "amendment": text]
        guard let next = SharedLoopPolicy.value("goal", input) as? [String: Any],
              next["goalTruncated"] as? Bool == false,
              (next["amendments"] as? [String])?.last == text else { return false }
        state = next
        return true
    }
    func resumeData() throws -> Data { try JSONSerialization.data(withJSONObject: state) }
    func resume(_ data: Data?) throws {
        guard let data else { return }
        guard let saved = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              saved["version"] as? Int == 1 else { throw SharedAgentCoreError.invalidReply }
        state = saved
    }
    /// The Agent left something open itself, or no tool did what was asked: it goes on once with this feedback.
    var repairPending: Bool { state["reviewReused"] as? Bool == true && state["phase"] as? String == "working" }
    var repairFeedback: String { state["feedback"] as? String ?? "" }
    var reasonText: String { (state["explanation"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? state["reason"] as? String ?? "" }
    var checking: Bool { state["phase"] as? String == "checking" }
    /// The Agent has written an answer to the request as it stands now (an amendment clears it).
    var answered: Bool { !(state["candidate"] as? String ?? "").isEmpty }
    var snapshot: [String: Any]? { SharedLoopPolicy.value("goal", ["action": "snapshot", "state": state]) as? [String: Any] }
    @discardableResult func delivery(_ action: String, _ fields: [String: Any] = [:]) throws -> [String: Any] {
        var input = fields; input["action"] = action; input["state"] = state
        guard let next = SharedLoopPolicy.value("delivery", input) as? [String: Any] else { throw SharedAgentCoreError.invalidReply }
        if action == "candidate" { state = next }
        return next
    }
    func safeReply(_ reply: String, locale: String, observations: [[String: Any]]) throws -> String {
        guard let value = SharedLoopPolicy.value("goal", ["action": "reply", "state": state, "reply": reply, "locale": locale, "observations": observations]) as? String else { throw SharedAgentCoreError.invalidReply }
        return value
    }
    /// Messages the user may want to send next, from the last line of the answer as the Agent wrote it.
    func suggestions(_ reply: String, outcome: String) -> Any? {
        SharedLoopPolicy.value("askUser", ["action": "suggest", "reply": reply, "state": state, "outcome": outcome])
    }
    @discardableResult func update(_ action: String, _ fields: [String: Any] = [:]) throws -> [String: Any] {
        var input = fields; input["action"] = action; input["state"] = state
        guard let next = SharedLoopPolicy.value("goal", input) as? [String: Any] else { throw SharedAgentCoreError.invalidReply }
        if !["request","progressResult","progressSnapshot","reviewSnapshot"].contains(action) { state = next }
        LoopTrace.emit(action == "review" ? "goal.check" : "goal.updated", ["action":action], payload:next)
        return next
    }
}

enum SharedAgentCoreError: Error { case unavailable, invalidBundle, invalidReply, closed }

/// One serial JSCore context per turn. No native IO functions are exposed.
final class SharedAgentCore: @unchecked Sendable {
    private let queue = DispatchQueue(label: "melo.agent-core.\(UUID().uuidString)")
    private var context: JSContext?
    private var closed = false
    let bundleHash: String

    static func resourceURL(_ name: String, _ ext: String) -> URL? {
        if let url = Bundle.main.url(forResource: name, withExtension: ext, subdirectory: "AgentCore") { return url }
        #if MELO_TEST
        return URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("ios/Melo/AgentCore/\(name).\(ext)")
        #else
        return nil
        #endif
    }

    init(bundleURL: URL? = SharedAgentCore.resourceURL("agent-core", "js"),
         manifestURL: URL? = SharedAgentCore.resourceURL("manifest", "json")) throws {
        guard let bundleURL, let manifestURL else { throw SharedAgentCoreError.unavailable }
        let bytes = try Data(contentsOf: bundleURL)
        let manifest = try JSONSerialization.jsonObject(with: Data(contentsOf: manifestURL)) as? [String: Any]
        bundleHash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        guard manifest?["sha256"] as? String == bundleHash, let source = String(data: bytes, encoding: .utf8) else { throw SharedAgentCoreError.invalidBundle }
        try queue.sync {
            guard let js = JSContext() else { throw SharedAgentCoreError.unavailable }
            js.evaluateScript(source)
            guard js.exception == nil, js.objectForKeyedSubscript("MeloAgent")?.isObject == true else { throw SharedAgentCoreError.invalidBundle }
            context = js
        }
    }

    // Synchronous policy decisions (budgets/permits) must finish before an OS
    // effect. They use the same serial context and JSON-only data boundary.
    func evaluateSync(_ request: [String: Any]) throws -> [String: Any] {
        let bytes = try JSONSerialization.data(withJSONObject: request)
        guard bytes.count <= 2_000_000, let json = String(data: bytes, encoding: .utf8) else { throw SharedAgentCoreError.invalidReply }
        return try queue.sync { try evaluateOnQueue(json) }
    }

    private func evaluateOnQueue(_ json: String) throws -> [String: Any] {
        guard !closed, let context else { throw SharedAgentCoreError.closed }
        context.exception = nil
        // JSON is an argument value, never interpolated into source.
        guard let output = context.objectForKeyedSubscript("MeloAgent")?.objectForKeyedSubscript("evaluate")?.call(withArguments: [json])?.toString(),
              context.exception == nil, let data = output.data(using: .utf8),
              let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { throw SharedAgentCoreError.invalidReply }
        return value
    }

    func evaluate(_ request: [String: Any]) async throws -> [String: Any] {
        try Task.checkCancellation()
        let bytes = try JSONSerialization.data(withJSONObject: request)
        guard bytes.count <= 2_000_000, let json = String(data: bytes, encoding: .utf8) else { throw SharedAgentCoreError.invalidReply }
        let result: [String: Any] = try await withCheckedThrowingContinuation { continuation in
            queue.async { [self] in
                do { continuation.resume(returning: try evaluateOnQueue(json)) }
                catch { continuation.resume(throwing: error) }
            }
        }
        try Task.checkCancellation()
        return result
    }

    func close() { queue.async { [self] in closed = true; context = nil } }
}

/// Pure operations share a serial engine, with no persistent JS state. Hosts
/// retain native locks/object identity; missing/corrupt policy never grants work.
enum SharedLoopPolicy {
    private static let core = try? SharedAgentCore()
    static func value(_ operation: String, _ fields: [String: Any]) -> Any? {
        guard let core else { return nil }
        var request = fields
        request["version"] = 1; request["op"] = operation
        guard let reply = try? core.evaluateSync(request), reply["ok"] as? Bool == true else { return nil }
        return reply["value"]
    }
}

/// Native ownership for the portable reducer. The Host retains transport,
/// cancellation, approvals and persistence; no decision is reimplemented here.
final class PhoneCoreTurn {
    static func effect(_ name: String, arguments: String) -> String {
        let args = (try? JSONSerialization.jsonObject(with: Data(arguments.utf8))) as? [String: Any] ?? [:]
        return SharedLoopPolicy.value("toolEffect", ["name": name, "arguments": args]) as? String ?? "unknown"
    }
    private var state: [String: Any]
    private var control: [String: Any]
    private var modelCommand: [String: Any]?
    private static func clock() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }
    var effects: [String: Any] { ["internalRouting":true,"successfulEffects":state["successfulEffects"] ?? [],"uncertainEffects":state["uncertainEffects"] ?? []] }
    var rounds: Int { state["rounds"] as? Int ?? 0 }
    var failures: Int { state["errors"] as? Int ?? 0 }
    var completed: Bool { state["status"] as? String == "completed" }
    var active: Bool { state["status"] as? String == "running" }
    var reason: String { state["reason"] as? String ?? "LOOP_STOPPED" }
    init(tools: [String], rounds: Int, callsPerRound: Int, timeoutMs: Double? = nil) throws {
        var limits: [String: Any] = ["rounds": rounds, "callsPerRound": callsPerRound, "finalReport": true]
        if let timeoutMs { limits["timeoutMs"] = max(1, floor(timeoutMs)) }
        let turn: [String: Any] = ["runId": LoopTrace.current?.runID ?? UUID().uuidString, "turnId": UUID().uuidString, "now": Self.clock(),
            "allowedTools": tools, "hostToolSchemas": true, "limits": limits]
        guard let value = SharedLoopPolicy.value("tracedStart", ["turn": turn]) as? [String: Any] else { throw SharedAgentCoreError.unavailable }
        guard let next = value["state"] as? [String: Any], let plan = value["control"] as? [String: Any],
              plan["turnId"] as? String == next["turnId"] as? String,
              plan["runId"] as? String == next["runId"] as? String else { throw SharedAgentCoreError.invalidReply }
        state = next
        control = plan
        LoopTrace.events(value["events"] as? [[String: Any]] ?? [])
    }
    @discardableResult func event(_ type: String, _ fields: [String: Any] = [:]) throws -> Bool {
        var event = fields
        if type == "request" {
            let review = event["mode"] as? String == "review" || event["kind"] as? String == "check"
            if modelCommand == nil { _ = try command("round", ["checking": review]) }
            guard let admission = modelCommand else { throw SharedAgentCoreError.invalidReply }
            event["command"] = admission
            event["kind"] = review ? "check" : "tools"
        }
        modelCommand = nil
        event["type"] = type; event["runId"] = state["runId"]; event["turnId"] = state["turnId"]
        guard let value = SharedLoopPolicy.value("tracedAdvance", ["state": state, "event": event, "now": Self.clock()]) as? [String: Any] else {
            state["status"] = "blocked"; state["reason"] = "INVALID_LOOP_EVENT"
            throw SharedAgentCoreError.invalidReply
        }
        guard let next = value["state"] as? [String: Any], let plan = value["control"] as? [String: Any],
              plan["turnId"] as? String == next["turnId"] as? String,
              plan["runId"] as? String == next["runId"] as? String else { throw SharedAgentCoreError.invalidReply }
        state = next
        control = plan
        LoopTrace.events(value["events"] as? [[String: Any]] ?? [])
        return active
    }
    func command(_ stage: String, _ facts: [String: Any] = [:]) throws -> String {
        var input = facts
        input["stage"] = stage
        guard let result = SharedLoopPolicy.value("dispatchPlan", ["control": control, "facts": input]) as? [String: Any],
              let action = result["action"] as? String else { throw SharedAgentCoreError.invalidReply }
        modelCommand = stage == "round" ? result : nil
        return action
    }
    func resumeData(inFlight: Bool = false) throws -> Data {
        guard let saved = SharedLoopPolicy.value("dispatchCheckpoint", ["state": state, "journal": ["inFlight": inFlight]]) as? [String: Any]
        else { throw SharedAgentCoreError.invalidReply }
        return try JSONSerialization.data(withJSONObject: saved)
    }
    func resume(_ data: Data?) throws {
        guard let data else { return }
        guard let saved = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let result = SharedLoopPolicy.value("restoreDispatch", ["state": state, "saved": saved]) as? [String: Any],
              let next = result["state"] as? [String: Any], let plan = result["control"] as? [String: Any]
        else { throw SharedAgentCoreError.invalidReply }
        state = next
        control = plan
        modelCommand = nil
    }
    func permits(_ id: String) -> Bool { active && (control["permits"] as? [String] ?? []).contains(id) }
    func rejection(_ id: String) -> (code: String, output: String) {
        let code = (state["rejections"] as? [String: String])?[id] ?? "TOOL_NOT_PERMITTED"
        let result = (state["rejectionResults"] as? [String: [String: Any]])?[id]
        return (code, result?["output"] as? String ?? "Tool request rejected by the shared loop policy: \(code)")
    }
    func reply(_ text: String) -> String { SharedLoopPolicy.value("stopReply", ["reason": reason, "text": text, "locale": PhoneReplyLanguage.current ?? PhoneReplyLanguage.resolve(text)]) as? String ?? "共享运行策略不可用，本轮已停止。" }
    static func fingerprint(_ text: String) -> String { SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined() }
}

// Preserve the optional versioned evaluation ledger through receipt storage and
// sync; old receipts remain decodable and unknown future fields survive.
indirect enum AgentEvaluationValue: Codable, Equatable, Sendable {
    case object([String: AgentEvaluationValue]), array([AgentEvaluationValue]), string(String), number(Double), bool(Bool), null
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let v = try? value.decode(Bool.self) { self = .bool(v) }
        else if let v = try? value.decode(Double.self) { self = .number(v) }
        else if let v = try? value.decode(String.self) { self = .string(v) }
        else if let v = try? value.decode([AgentEvaluationValue].self) { self = .array(v) }
        else { self = .object(try value.decode([String: AgentEvaluationValue].self)) }
    }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self { case .null: try value.encodeNil(); case .bool(let v): try value.encode(v); case .number(let v): try value.encode(v); case .string(let v): try value.encode(v); case .array(let v): try value.encode(v); case .object(let v): try value.encode(v) }
    }
}
