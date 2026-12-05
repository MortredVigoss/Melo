import Foundation

@main struct UsageBudgetTests {
    static func main() throws {
        let json = #"{"currency":"CNY","limits":[{"period":"day","metric":"requests","max":1}],"prices":{"unknown-model":{"meters":[{"metric":"requests","price":0.25,"per":1}]}}}"#
        let policy = try NativeUsageBudget.policy(json)
        precondition(policy["currency"] as? String == "CNY")
        try NativeUsageBudget.register(id:"arbitrary-service",endpoint:"https://future.example/v1",key:"fixture-only",json:json)
        let first = try NativeUsageBudget.begin(endpoint:"https://future.example/v1/messages",key:"fixture-only",model:"unknown-model")!
        var dispatched = 0
        do {
            _ = try NativeUsageBudget.begin(endpoint:"https://future.example/v1/messages",key:"fixture-only",model:"unknown-model")
            dispatched += 1
            preconditionFailure("Concurrent reservation bypassed limit")
        } catch is UsageBudgetFailure { }
        precondition(dispatched == 0)
        try first.settle(status:"cancelled")
        try first.settle(status:"completed") // Duplicate completion is ignored.
        let summary = try NativeUsageBudget.summary(id:"arbitrary-service",json:json)
        let row = (summary["recent"] as! [[String:Any]])[0]
        precondition(row["status"] as? String == "cancelled")
        precondition(row["cost"] as? Double == 0.25)
        let encoded=try JSONSerialization.data(withJSONObject:summary)
        precondition(!String(decoding:encoded,as:UTF8.self).contains("fixture-only"))
        do { _ = try NativeUsageBudget.policy(#"{"currency":"bad"}"#);preconditionFailure("Invalid policy accepted") }
        catch is UsageBudgetFailure { }
        precondition(!NativeUsageBudget.reachedVoiceReservation(["cached":0,"activeSeconds":2],reserved:["cached":0,"activeSeconds":5]))
        precondition(NativeUsageBudget.reachedVoiceReservation(["cached":1],reserved:["cached":0]))
        precondition(NativeUsageBudget.reachedVoiceReservation(["activeSeconds":5],reserved:["activeSeconds":5]))
        precondition(!NativeUsageBudget.reachedVoiceReservation(["requests":1],reserved:["requests":1]))
        print("Usage budgets: shared policy, arbitrary provider, persisted admission, cancellation, idempotence, price snapshots, secret exclusion passed.")
    }
}
