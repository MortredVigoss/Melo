package com.melo.android.chat

import com.melo.android.core.SharedCoreRuntime
import com.melo.android.core.value
import com.melo.android.data.Message
import com.melo.android.data.RunRecord
import com.melo.android.data.Connection
import com.melo.android.data.Conversation
import java.security.MessageDigest
import com.melo.android.data.text
import kotlinx.serialization.json.*

/**
 * How the Agent asks the user something on this phone, and what it may suggest to send next. The rules are the
 * shared ones (shared/agent/askUser.js, choices.js); this only carries them to the loop, the store and the page.
 * [work] is what an earlier turn had done before the question the user now answers. It stays on this phone.
 */
class ChatAsking(val suggestNext: Boolean, val work: JsonObject? = null, val scope: String = "")

// Only persist the final opaque binding. A key rotation can change recipients without changing the profile ID.
internal fun questionScope(chat: Conversation, connection: Connection, sources: Map<String, Boolean>,
                           calendar: Boolean, calendars: List<String>, shell: Boolean, accessibility: Boolean, credential: String): String {
    val binding = buildJsonArray {
        add(chat.id); add(chat.agentId); add(JsonPrimitive(chat.projectId)); add(chat.phoneUseEnabled)
        add(connection.id); add(connection.protocol); add(connection.endpoint); add(connection.model)
        add(buildJsonObject { for ((k, v) in sources.toSortedMap()) put(k, v) })
        add(calendar); add(buildJsonArray { calendars.sorted().forEach { add(it) } })
        add(shell); add(accessibility)
    }
    val digest = MessageDigest.getInstance("SHA-256")
    digest.update(binding.toString().toByteArray())
    digest.update(0)
    return digest.digest(credential.toByteArray()).joinToString("") { "%02x".format(it) }
}

/** Restore only the scenes created for this exact recipient. Legacy and imported scenes remain viewable locally. */
internal fun scopedHistory(runs: List<RunRecord>, chatId: String, scope: String): List<JsonObject?> {
    if (scope.isEmpty()) return emptyList()
    return runs.filter { it.chatId == chatId }.takeLast(3).mapNotNull { if (it.historyScope == scope) it.sharedScene else null }
}

internal fun questionBeforeAnswer(messages: List<Message>): String? {
    if (messages.lastOrNull()?.role != "user") return null
    return messages.getOrNull(messages.lastIndex - 1)?.takeIf { it.question != null }?.id
}

internal const val ASK_USER = "ask_user"

/** One row of the conversation for the shared rules. */
internal fun Message.loopRow() = buildJsonObject { put("role", role); put("content", content); choices?.let { put("choices", it) } }

internal suspend fun SharedCoreRuntime.askUser(action: String, fields: JsonObject = buildJsonObject {}): JsonElement =
    value("askUser", JsonObject(fields + ("action" to JsonPrimitive(action))))

/** The tokens a request may hold with a model of this capacity. */
internal suspend fun SharedCoreRuntime.inputTokens(capacity: Int): Int =
    value("contextPlan", buildJsonObject { put("context", buildJsonObject { put("capacity", capacity) }) }).jsonObject.getValue("inputLimit").jsonPrimitive.int

/** An earlier question as the model reads it: with the answers that were offered under it. */
internal suspend fun SharedCoreRuntime.forModel(message: Message): Message = message.question?.let { asked ->
    message.copy(content = askUser("forModel", buildJsonObject { put("content", message.content); put("choices", asked) }).jsonPrimitive.content)
} ?: message

internal suspend fun SharedCoreRuntime.earlierWork(asking: ChatAsking, messages: List<Message>): JsonObject? {
    val questionId = questionBeforeAnswer(messages) ?: return null
    val work = asking.work ?: return null
    return askUser("resume", buildJsonObject {
        put("record", work); put("scope", asking.scope); put("questionId", questionId)
    }) as? JsonObject
}
