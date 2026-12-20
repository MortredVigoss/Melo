import Foundation
import CryptoKit
import JavaScriptCore

struct UsageBudgetFailure: LocalizedError {
    var code: String = "BUDGET_LEDGER"
    let message: String
    var errorDescription: String? { message }
}
// Synchronous lock covers read, pure shared transition, and atomic disk replacement.
// API keys never enter the ledger. Each device owns its explicitly allocated quota.
enum NativeUsageBudget {
    @TaskLocal static var taskID: String?
    @TaskLocal static var currentConnectionID: String?
    private static let engineQueue = DispatchQueue(label:"melo.usage-policy")
    private static var engine: JSContext?
    private static let lock = NSRecursiveLock()
    private static var active = Set<String>()
    private static let directory: URL = {
        #if MELO_TEST
        return FileManager.default.temporaryDirectory.appendingPathComponent("melo-usage-tests-" + UUID().uuidString)
        #else
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent(Bundle.main.bundleIdentifier ?? "Melo").appendingPathComponent("UsageBudget")
        #endif
    }()
    private static func digest(_ value: String) -> String { SHA256.hash(data: Data(value.utf8)).map { String(format:"%02x", $0) }.joined() }
    private static func load(_ name: String, fallback: [String: Any]) throws -> [String: Any] {
        let url = directory.appendingPathComponent(name + ".json")
        guard FileManager.default.fileExists(atPath: url.path) else { return fallback }
        guard let value = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any] else { throw UsageBudgetFailure(message: "Usage ledger is invalid; request stopped.") }
        return value
    }
    private static func save(_ name: String, _ value: [String: Any]) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: value).write(to: directory.appendingPathComponent(name + ".json"), options: .atomic)
    }
    static func evaluate(_ fields: [String: Any]) throws -> [String: Any] {
        return try engineQueue.sync {
        // Serialized cached engine; no native IO bindings are exposed to JavaScript.
        let url: URL?
        #if MELO_TEST
        url = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("ios/Melo/AgentCore/agent-core.js")
        #else
        url = Bundle.main.url(forResource: "agent-core", withExtension: "js", subdirectory: "AgentCore")
        #endif
        guard let url, let js = engine ?? JSContext() else { throw UsageBudgetFailure(message:"Shared usage policy unavailable; request stopped.") }
        if engine == nil { js.evaluateScript(try String(contentsOf: url, encoding: .utf8)); guard js.exception == nil else { throw UsageBudgetFailure(message:"Shared usage policy could not load.") }; engine = js }
        js.exception = nil
        var request = fields; request["version"] = 1; request["op"] = "usageBudget"
        let json = String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
        guard let output = js.objectForKeyedSubscript("MeloAgent")?.objectForKeyedSubscript("evaluate")?.call(withArguments:[json])?.toString(), js.exception == nil,
              let result = try JSONSerialization.jsonObject(with: Data(output.utf8)) as? [String: Any] else { throw UsageBudgetFailure(message:"Shared usage policy failed; request stopped.") }
        guard result["ok"] as? Bool == true, let value = result["value"] as? [String: Any] else { throw UsageBudgetFailure(code:(result["error"] as? [String:Any])?["code"] as? String ?? "BUDGET_LEDGER",message:(result["error"] as? [String: Any])?["message"] as? String ?? "Usage budget unavailable.") }
        return value
        }
    }
    static func policy(_ json: String?) throws -> [String: Any] {
        let raw = try JSONSerialization.jsonObject(with: Data((json?.isEmpty == false ? json! : "{}").utf8))
        return try evaluate(["action":"policy", "policy":raw])
    }
    static func register(id: String, endpoint: String, key: String, json: String?) throws {
        lock.lock(); defer { lock.unlock() }
        let p = try policy(json)
        var registry = try load("connections", fallback: [:])
        registry[id] = ["endpoint":endpoint.trimmingCharacters(in: CharacterSet(charactersIn:"/")), "keyHash":digest(key), "policy":p]
        try save("connections", registry)
    }
    static func begin(endpoint: String, key: String, model: String, connectionID: String? = nil, json: String? = nil, reserve: [String: Double] = [:]) throws -> UsageReservation? {
        guard !key.isEmpty else { return nil }
        try Task.checkCancellation()
        lock.lock(); defer { lock.unlock() }
        let registry: [String:Any]
        #if os(iOS) && !MELO_TEST
        var saved=[String:Any]()
        for connection in try LLMConnection.saved() {
            saved[connection.id]=["endpoint":connection.baseURL.trimmingCharacters(in:CharacterSet(charactersIn:"/")), "keyHash":digest(connection.key), "policy":try policy(connection.usageBudgetJSON)]
        }
        registry=saved
        #else
        registry=try load("connections",fallback:[:])
        #endif
        let hash=digest(key)
        let matches = registry.filter { _, raw in
            guard let row = raw as? [String: Any], row["keyHash"] as? String == hash, let base = row["endpoint"] as? String else { return false }
            return endpoint == base || endpoint.hasPrefix(base + "/")
        }
        if json == nil, let selected=currentConnectionID, registry[selected] != nil, matches[selected] == nil {
            throw UsageBudgetFailure(code:"BUDGET_CONNECTION",message:"Connection credentials changed. Reload the connection before continuing.")
        }
        let selectedID = connectionID ?? (currentConnectionID.flatMap { matches[$0] != nil ? $0 : nil })
        if matches.count > 1 && selectedID == nil && matches.values.contains(where: { raw in !(((raw as? [String:Any])?["policy"] as? [String:Any])?["limits"] as? [[String:Any]] ?? []).isEmpty }) { throw UsageBudgetFailure(message:"Multiple connections share this credential. Keep one connection or use separate keys for separate quotas.") }
        let id = selectedID ?? matches.keys.first ?? "api-" + digest(endpoint + hash)
        let p = try json.map { try policy($0) } ?? (matches[id] as? [String: Any])?["policy"] as? [String: Any] ?? [:]
        let reservation = UsageReservation(id:UUID().uuidString, connection:id, policy:p, started:Date().timeIntervalSince1970)
        let state = try load("ledger", fallback:["version":1,"entries":[]])
        let next = try evaluate(["action":"reserve", "state":state, "policy":p, "connection":id, "task":taskID ?? reservation.id, "id":reservation.id, "model":model, "now":reservation.started * 1000, "reserve":reserve])
        try save("ledger", next)
        active.insert(reservation.id)
        return reservation
    }
    // Only the transport's pre-dispatch callback can prove a request did
    // not start. Never infer this from cancellation or from a failed POST.
    static func releaseUnsent(_ r: UsageReservation) throws {
        lock.lock(); defer { lock.unlock() }
        guard active.contains(r.id) else { return }
        defer { active.remove(r.id) }
        var state = try load("ledger", fallback:["version":1,"entries":[]])
        guard state["version"] as? Int == 1, var entries = state["entries"] as? [[String:Any]],
              let index = entries.firstIndex(where:{ $0["id"] as? String == r.id }),
              entries.lastIndex(where:{ $0["id"] as? String == r.id }) == index,
              entries[index]["connection"] as? String == r.connection,
              entries[index]["status"] as? String == "pending" else {
            throw UsageBudgetFailure(message:"Cannot verify the unsent reservation. Review local usage.")
        }
        entries.remove(at:index)
        state["entries"] = entries
        try save("ledger",state)
    }
    static func settle(_ r: UsageReservation, quantities: [String: Double], status: String) throws {
        lock.lock(); defer { lock.unlock() }
        let next = try evaluate(["action":"settle", "state":load("ledger", fallback:["version":1,"entries":[]]), "policy":r.policy, "id":r.id, "connection":r.connection, "now":Date().timeIntervalSince1970*1000, "status":status, "quantities":quantities])
        try save("ledger",next)
        active.remove(r.id)
    }
    static func reconcile(id: String, connection: String, json: String?, cost: Double, quantities: [String:Any], confirmed: Bool) throws {
        lock.lock(); defer { lock.unlock() }
        guard !active.contains(id) else { throw UsageBudgetFailure(message:"This request is still active. Stop it before reconciling usage.") }
        let next=try evaluate(["action":"reconcile","state":load("ledger",fallback:["version":1,"entries":[]]),"policy":policy(json),"id":id,"connection":connection,"cost":cost,"quantities":quantities,"confirmed":confirmed,"now":Date().timeIntervalSince1970*1000])
        try save("ledger",next)
    }
    static func summary(id: String, json: String?) throws -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        return try evaluate(["action":"summary", "state":load("ledger",fallback:["version":1,"entries":[]]), "policy":policy(json), "connection":id, "now":Date().timeIntervalSince1970*1000])
    }
    static func reachedVoiceReservation(_ quantities: [String:Double], reserved: [String:Double]) -> Bool {
        // Zero cache/standby usage consumes nothing. A zero allowance only stops
        // the call once that meter becomes positive; positive ceilings stop at equality.
        quantities.contains { key,value in key != "requests" && value > 0 && reserved[key].map { value >= $0 } == true }
    }
    static func beginRequest(_ url: URL, token: String, body: Data) throws -> UsageReservation? {
        guard let raw = try? JSONSerialization.jsonObject(with:body) as? [String: Any], let model = raw["model"] as? String else { return nil }
        return try begin(endpoint:url.absoluteString,key:token,model:model)
    }
}
final class UsageReservation: @unchecked Sendable {
    let id: String, connection: String, policy: [String: Any], started: TimeInterval
    init(id: String, connection: String, policy: [String: Any], started: TimeInterval) { self.id=id; self.connection=connection; self.policy=policy; self.started=started }
    func settle(_ data: Data? = nil, status: String = "completed", quantities: [String: Double] = [:]) throws {
        var meters = quantities
        if let data, let raw = try? JSONSerialization.jsonObject(with:data) as? [String: Any], let usage = raw["usage"] as? [String: Any] {
            let shared = try NativeUsageBudget.evaluate(["action":"meters", "usage":usage])
            meters.merge(shared.compactMapValues { $0 as? Double }) { _, new in new }
        }
        try NativeUsageBudget.settle(self,quantities:meters,status:status)
    }
}
