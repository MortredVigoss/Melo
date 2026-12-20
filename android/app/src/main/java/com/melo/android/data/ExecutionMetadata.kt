package com.melo.android.data

import kotlinx.serialization.json.*
import com.melo.android.device.deviceConnection
import java.security.MessageDigest

/** Process death is a Host observation; it must not leave persisted steps running. */
fun RunRecord.interrupted(at: String = now()): RunRecord {
    if (status != "running") return this
    val finished = sharedScene?.text("status") == "completed" || (sharedScene?.get("completion") as? JsonObject)?.text("outcome") == "completed"
    val recovered = sharedScene?.let { scene -> JsonObject((scene - "sessionEvents" - "completion") + buildJsonObject {
        put("status", "interrupted"); put("taskOutcome", "interrupted"); put("finishedAt", at); put("stopReason", "PROCESS_INTERRUPTED")
        for (key in listOf("operations", "pipeline")) put(key, JsonArray((scene[key] as? JsonArray).orEmpty().map { value ->
            val row = value as? JsonObject ?: return@map value
            if (row.text("status") in setOf("queued","waiting","running")) JsonObject(row + mapOf("status" to JsonPrimitive("interrupted"), "finishedAt" to JsonPrimitive(at))) else row
        }))
    }) }
    return copy(status = "interrupted", finishedAt = at, error = "上次运行被系统终止，提问和部分内容已保留。", sharedScene = recovered, retryBinding = if (finished) null else retryBinding)
}

// Retry is a new, explicitly requested model call. The previous question,
// active role, scope and destination must still match. Never store credentials.
internal fun AppData.retryIdentity(chat: Conversation, message: Message, connection: Connection, revision: String): String {
    val facts = buildJsonArray {
        add(chat.id); add(chat.agentId); add(chat.projectId?.jp() ?: JsonNull); add(chat.phoneUseEnabled)
        add(MeloJson.encodeToJsonElement(message))
        add(connection.id); add(connection.endpoint); add(connection.protocol); add(connection.model); add(revision)
        add(settings.agentRuntime)
        add(MeloJson.encodeToJsonElement(agents.singleOrNull { it.id == chat.agentId }?.contextSources))
    }
    return MessageDigest.getInstance("SHA-256").digest(facts.toString().toByteArray()).joinToString("") { "%02x".format(it) }
}

internal fun AppData.canRetryQuestion(chat: Conversation, run: RunRecord, revision: String): Boolean {
    if (run.chatId != chat.id || runs.lastOrNull { it.chatId == chat.id } != run ||
        run.status !in setOf("interrupted","cancelled","failed","partial","blocked","budget_exhausted","unverified")) return false
    val question = chat.messages.lastOrNull()?.takeIf { it.role == "user" } ?: return false
    val connection = deviceConnection(this, chat) ?: return false
    if (revision.isBlank() || run.retryBinding != retryIdentity(chat, question, connection, revision)) return false
    if (deviceRuns.any { it.parentRunId == run.id }) return false
    // A process can stop after the action but before its terminal receipt.
    // A fresh model must not be encouraged to run that action again.
    val operations = run.sharedScene?.get("operations") ?: return true
    return operations is JsonArray && operations.all { entry ->
        val row = entry as? JsonObject ?: return@all false
        row["executed"] == JsonPrimitive(false) || row.text("name") in
            setOf("web_search", "native_web_search", "fetch_url", "calculator", "read_history")
    }
}

fun replySources(text: String): List<String> = Regex("https?://[^\\s<>\\)\\]]+").findAll(text)
    .map { it.value.trimEnd('.', ',', '。', '，') }.filter { value ->
        value.length <= 4000 && runCatching { java.net.URI(value).let { it.host != null && it.userInfo == null } }.getOrDefault(false)
    }.distinct().take(2000).toList()

/** Portable completion evidence uses the same message metadata contract as iOS. */
fun RunRecord.messageMetadata(): JsonObject = buildJsonObject {
    put("chatId", chatId)
    put("models", buildJsonArray { add(buildJsonObject {
        put("requestedModel", requestedModel.take(180)); put("reportedModel", reportedModel?.take(180)?.jp() ?: JsonNull)
        put("simulated", simulated); put("purpose", "reply")
    }) })
    put("scene", sharedScene ?: buildJsonObject {
        put("runId", id); put("status", status)
        val stages = buildJsonArray { add(buildJsonObject {
            put("id", "model:response"); put("module", "compute"); put("name", if (simulated) "本地 Fixture" else "模型请求")
            put("status", status); put("input", prompt.take(2200)); put("output", error?.take(12000) ?: "回复完成并已保存。")
            put("model", requestedModel.take(180)); put("returnedModel", reportedModel?.take(180)?.jp() ?: JsonNull)
            put("startedAt", startedAt); put("finishedAt", finishedAt?.jp() ?: JsonNull)
        }) }
        put("operations", stages); put("pipeline", stages)
        put("sources", buildJsonArray { sources.take(2000).forEachIndexed { index, url -> add(buildJsonObject {
            put("id", "source-$index"); put("url", url); put("title", url.take(1000)); put("rank", index); put("order", index)
            put("cited", true); put("accessed", false); put("opened", false); put("appeared", true); put("reading", "unknown")
        }) } })
    })
}
