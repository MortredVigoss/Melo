package com.melo.android.chat

import com.melo.android.core.SharedCoreRuntime
import com.melo.android.core.value
import com.melo.android.data.Message
import com.melo.android.data.text
import kotlinx.serialization.json.*

/**
 * How the Agent asks the user something on this phone, and what it may suggest to send next. The rules are the
 * shared ones (shared/agent/askUser.js, choices.js); this only carries them to the loop, the store and the page.
 * [work] is what an earlier turn had done before the question the user now answers. It stays on this phone.
 */
class ChatAsking(val suggestNext: Boolean, val work: JsonObject? = null)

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

/** The saved work for the message the user sends now, while the question is still part of the conversation. */
internal suspend fun SharedCoreRuntime.earlierWork(work: JsonObject?, messages: List<Message>): JsonObject? =
    work?.takeIf { row -> messages.any { it.id == row.text("messageId") } }?.let { askUser("resume", buildJsonObject { put("record", it) }) as? JsonObject }
