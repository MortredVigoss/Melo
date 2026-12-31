package com.melo.android.core

import android.content.Context
import android.os.SystemClock
import com.melo.android.data.text
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.*

class SharedTurnStopped(val reason: String) : IllegalStateException("Shared Agent stopped: $reason")

/** Transport / lifecycle only; turn decisions live in the installed JS Core. */
class SharedCoreTurn private constructor(private val runtime: SharedCoreRuntime, private var state: JsonObject, private var control: JsonObject, val budget: SharedRunBudget) : AutoCloseable {
    val effects get() = buildJsonObject { put("internalRouting",true); put("successfulEffects",state["successfulEffects"] ?: JsonArray(emptyList())); put("uncertainEffects",state["uncertainEffects"] ?: JsonArray(emptyList())) }
    val completed get() = state["status"]?.jsonPrimitive?.content == "completed"
    val active get() = state["status"]?.jsonPrimitive?.content == "running"
    val roundsLeft get() = control.getValue("left").jsonPrimitive.int
    suspend fun command(stage: String, facts: JsonObjectBuilder.() -> Unit = {}): String =
        decision(stage, facts).getValue("action").jsonPrimitive.content
    private suspend fun decision(stage: String, facts: JsonObjectBuilder.() -> Unit): JsonObject {
        currentCoroutineContext().ensureActive()
        check(control["turnId"] == state["turnId"] && control["runId"] == state["runId"])
        val snapshot = control
        val next = runtime.value("dispatchPlan", buildJsonObject {
            put("control", snapshot)
            put("facts", buildJsonObject { facts(); put("stage", stage) })
        }).jsonObject
        currentCoroutineContext().ensureActive()
        check(snapshot === control)
        return next
    }
    suspend fun memberBoundary(): String {
        val exhausted = budget.exhausted()
        return command("round") { put("member", true); put("exhausted", exhausted) }
    }
    suspend fun replyPlan(names: List<String>, member: Boolean, ask: Boolean, catalog: Boolean) =
        command("reply") {
            put("names", JsonArray(names.map { JsonPrimitive(it) }))
            put("member", member); put("ask", ask); put("progress", catalog); put("route", catalog)
        }
    val rounds get() = state["rounds"]?.jsonPrimitive?.intOrNull ?: 0
    val failures get() = state["errors"]?.jsonPrimitive?.intOrNull ?: 0
    // `reason` is JSON null until the turn stops. Read as a plain primitive that was the word "null",
    // which then reached the stop text and the receipt of a reply ("本轮已停止（null）").
    val reason get() = (state["reason"] as? JsonPrimitive)?.contentOrNull.orEmpty()
    val recoveryHint get() = (state["recoveryHint"] as? JsonObject)?.text("message").orEmpty()
    suspend fun event(type: String, fields: JsonObject = buildJsonObject {}): JsonObject {
        currentCoroutineContext().ensureActive()
        val reply = runtime.evaluate(buildJsonObject {
            put("version", 1); put("op", "tracedAdvance"); put("state", state); put("now", SystemClock.elapsedRealtime())
            put("event", JsonObject(fields + buildJsonObject { put("type", type); put("runId", state.getValue("runId")); put("turnId", state.getValue("turnId")) }))
        })
        check(reply["ok"]?.jsonPrimitive?.boolean == true) { "共享 Agent 已停止：${reply["error"]?.jsonObject?.get("code")?.jsonPrimitive?.content.orEmpty()}。已执行操作保留。" }
        val traced = reply.getValue("value").jsonObject
        state = traced.getValue("state").jsonObject
        control = traced.getValue("control").jsonObject
        for (item in traced.getValue("events").jsonArray) {
            val event = item.jsonObject
            LoopTrace.emit(event.text("type"), event["data"]?.jsonObject ?: buildJsonObject {}, event["payload"], event["round"]?.jsonPrimitive?.intOrNull)
        }
        return state
    }
    suspend fun request(review: Boolean = false) {
        budget.check()
        val command = decision("round") { put("checking", review) }
        val step = command.text("action")
        if (step == "deliver") throw SharedTurnStopped("ROUND_LIMIT")
        if (step != "request" && step != "review") throw SharedTurnStopped(reason.ifBlank { "PENDING_EFFECT" })
        event("request", buildJsonObject { put("command", command); put("kind", if (step == "review") "check" else "tools") })
        if (!active) throw SharedTurnStopped(reason)
    }
    fun permits(id: String) = active && control.getValue("permits").jsonArray.any { it.jsonPrimitive.content == id }
    fun rejection(id: String) = state["rejections"]?.jsonObject?.text(id).orEmpty()
    /** The Core's own account of a refusal, when it wrote one (a call that keeps failing the same way). */
    fun rejectionNote(id: String) = ((state["rejectionResults"] as? JsonObject)?.get(id) as? JsonObject)?.text("output").orEmpty()
    suspend fun calls(calls: List<Pair<String, String>>, arguments: Map<String, JsonObject> = emptyMap(), requireAll: Boolean = true) {
        event("calls", buildJsonObject { put("calls", buildJsonArray { for ((id, name) in calls) add(buildJsonObject { put("id", id); put("name", name); arguments[id]?.let { put("arguments", it); put("fingerprint", fingerprint(name, it)) } }) }) })
        check(!requireAll || state.getValue("permitted").jsonArray.size == calls.size) { "本轮工具请求已拒绝（${state["rejections"]}），未执行。" }
    }
    suspend fun result(id: String, ok: Boolean, progressKey: String? = null, code: String? = null, output: String = "", executionStarted: Boolean = true, outcomeUnknown: Boolean = false) {
        event("result", buildJsonObject { put("callId", id); put("ok", ok); if (!executionStarted) put("executionStarted", false); if (outcomeUnknown) put("outcomeUnknown", true); code?.let { put("code", it) }; put("output", output.take(500)); progressKey?.let { put("progressKey", it) } })
    }
    suspend fun observeDevice(action: String, ok: Boolean, progressKey: String) {
        event("device-observation", buildJsonObject { put("action", action); put("ok", ok); put("progressKey", progressKey) })
    }
    override fun close() = runtime.close()

    companion object {
        private fun canonical(value: JsonElement): JsonElement = when (value) {
            is JsonObject -> JsonObject(value.toSortedMap().mapValues { canonical(it.value) })
            is JsonArray -> JsonArray(value.map(::canonical))
            else -> value
        }
        private fun fingerprint(name: String, args: JsonObject) = java.security.MessageDigest.getInstance("SHA-256")
            .digest((name + canonical(args)).toByteArray()).joinToString("") { "%02x".format(it) }

        suspend fun open(context: Context, runId: String, turnId: String, allowedTools: List<String>, rounds: Int, timeoutMs: Int = 600_000, callsPerRound: Int = 32, finalReport: Boolean = false, budget: SharedRunBudget? = null): SharedCoreTurn {
            val runtime = SharedCoreRuntime.open(context)
            try {
                val reply = runtime.evaluate(buildJsonObject {
                    put("version", 1); put("op", "tracedStart")
                    put("turn", buildJsonObject {
                        put("runId", runId); put("turnId", turnId); put("now", SystemClock.elapsedRealtime())
                        put("allowedTools", JsonArray(allowedTools.map { JsonPrimitive(it) }))
                        put("limits", buildJsonObject { put("rounds", rounds); put("finalReport", finalReport); put("timeoutMs", timeoutMs); put("callsPerRound", callsPerRound) })
                    })
                })
                check(reply["ok"]?.jsonPrimitive?.boolean == true) { "共享 Agent 无法初始化。" }
                val traced = reply.getValue("value").jsonObject
                for (item in traced.getValue("events").jsonArray) { val event = item.jsonObject; LoopTrace.emit(event.text("type"), event["data"]?.jsonObject ?: buildJsonObject {}, event["payload"]) }
                return SharedCoreTurn(runtime, traced.getValue("state").jsonObject, traced.getValue("control").jsonObject, budget ?: SharedRunBudget.open(runtime, options = buildJsonObject { put("deadlineMs", timeoutMs) }))
            } catch (error: Throwable) { runtime.close(); throw error }
        }
    }
}
