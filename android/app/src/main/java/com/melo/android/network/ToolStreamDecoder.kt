package com.melo.android.network

import com.melo.android.data.*
import kotlinx.serialization.json.*

// Interpret provider metadata before projecting content or decoding business
// arguments. A nested row cannot reopen an already closed envelope.
private fun JsonObject.requireConsistentStatus(open: Boolean) {
    val status = get("status")
    require((get("error") ?: JsonNull) == JsonNull &&
        (get("incomplete_details") ?: JsonNull) == JsonNull &&
        (get("is_error") ?: JsonPrimitive(false)) == JsonPrimitive(false) &&
        text("type") != "error" &&
        (status == null || status == JsonPrimitive("completed") ||
            open && status == JsonPrimitive("in_progress"))) { "模型回复状态冲突，未执行。" }
}

internal fun JsonObject.checkAnthropicEnvelope(stream: Boolean) {
    val metadata = listOfNotNull(this, get("message") as? JsonObject, get("content_block") as? JsonObject,
        get("delta") as? JsonObject)
    val open=stream && text("type") !in setOf("message_stop","content_block_stop") &&
        metadata.none { (it["stop_reason"] ?: JsonNull)!=JsonNull }
    for (row in metadata) {
        ModelRequestFailure.incomplete(row.text("stop_reason"))?.let { throw it }
        row.requireConsistentStatus(open)
        if (row !== this || stream) require(row.text("stop_reason") in setOf("","end_turn","stop_sequence","tool_use"))
        (row["content"] as? JsonArray)?.forEach { it.jsonObject.requireConsistentStatus(open) }
    }
}

// A terminal conflict in one row invalidates the whole Chat Completions
// batch. Inspect each layer before a decoder can discard provider fields.
internal fun JsonObject.chatChoices(stream: Boolean, allowTools: Boolean): List<JsonObject> {
    val choices=get("choices")?.jsonArray.orEmpty()
    val open=stream && choices.none { (it.jsonObject["finish_reason"] ?: JsonNull)!=JsonNull }
    fun check(row: JsonObject) = row.requireConsistentStatus(open)
    check(this)
    return get("choices")?.jsonArray.orEmpty().map { element ->
        val choice = element.jsonObject
        check(choice)
        for (field in listOf("message", "delta")) {
            val body = choice[field]?.takeUnless { it == JsonNull }?.jsonObject ?: continue
            check(body)
            for (part in body["tool_calls"]?.takeUnless { it == JsonNull }?.jsonArray.orEmpty()) {
                require(allowTools) { "模型返回了未请求的工具调用。" }
                val item = part.jsonObject
                check(item)
                val function = item["function"]?.jsonObject
                if (function != null) check(function)
                if (!stream) require(function != null && function["name"]?.jsonPrimitive?.isString == true &&
                    function.text("name").isNotBlank()) { "工具回执不完整。" }
            }
        }
        choice
    }
}

// Validate the entire reply as a unit before a single call can be admitted.
// JSON fallback and the stream assembler share the same wire contract.
internal fun JsonObject.responsesOutput(allowTools: Boolean): List<JsonObject> {
    if (this["error"] != null && this["error"] != JsonNull) throw ModelRequestFailure.stream(this)
    if (text("status") == "incomplete") {
        ModelRequestFailure.incomplete((this["incomplete_details"] as? JsonObject)?.text("reason").orEmpty())?.let { throw it }
    }
    require(text("status") == "completed") { "模型请求尚未完成。" }
    // Some compatible providers omit per-item status. Once supplied it
    // must confirm the call. Do not filter an invalid item out of a batch.
    requireConsistentStatus(false)
    val output = get("output")?.jsonArray.orEmpty().map { it.jsonObject }
    require(output.all { item ->
        item.text("type") != "function_call" ||
            (allowTools && ("status" !in item || item["status"] == JsonPrimitive("completed")))
    }) { "模型工具内容和结束状态不一致，未执行。" }
    for (item in output.filter { it.text("type") == "function_call" }) {
        item.requireConsistentStatus(false)
        require(listOf("name", "call_id", "arguments").all { (item[it] as? JsonPrimitive)?.isString == true })
        require(item.text("call_id").isNotBlank())
    }
    return output
}

internal fun JsonObject.anthropicContent(
    allowTools: Boolean, argumentLimit: Int = ToolStreamDecoder.MAX_ARGUMENT_CHARS,
): JsonArray {
    checkAnthropicEnvelope(false)
    val reason = text("stop_reason")
    ModelRequestFailure.incomplete(reason)?.let { throw it }
    val content = get("content") as? JsonArray ?: error("模型没有返回内容。")
    val tools = content.map { it.jsonObject }.filter { it.text("type") == "tool_use" }
    require(if (tools.isEmpty()) reason in setOf("end_turn", "stop_sequence") else allowTools && reason == "tool_use") {
        "模型工具内容和结束状态不一致，未执行。"
    }
    for (block in tools) {
        val name = block["name"] as? JsonPrimitive
        val input = block["input"] as? JsonObject
        require((block["id"] as? JsonPrimitive)?.isString == true && block.text("id").isNotBlank())
        require(name?.isString == true && name.content.isNotBlank() && input != null && input.toString().length <= argumentLimit) {
            "模型工具名称或参数无效，未执行。"
        }
    }
    return content
}

/**
 * Collect wire fragments; no call can be dispatched until a valid terminal receipt.
 * `onText` receives the answer text accumulated so far, so the host can show it while it
 * arrives; it is display only and never a completed reply.
 */
internal class ToolStreamDecoder(private val protocol: String, private val progress: (String) -> Unit = {}, private val onText: (String) -> Unit = {}) {
    private var model = ""
    private var toolRound = false
    private var visible = ""
    private var draft = ""
    private fun offer(next: String) {
        if (toolRound || next.isBlank()) return
        draft = next
        if (visible.isEmpty()) publish()
    }
    fun publish() {
        if (toolRound || draft == visible) return
        visible = draft
        progress("模型正在返回文字…")
        onText(visible)
    }
    private fun markToolRound() {
        if (!toolRound && visible.isNotEmpty()) onText("")
        toolRound = true
    }
    private fun showBlocks() = offer(blocks.values.filter { it.text("type") == "text" }.joinToString("") { it.text("text") })
    private var text = ""
    private var streamed = ""
    private var reasoning: String? = null
    private var refusal: String? = null
    private var finishReason = ""
    private var terminal = false
    private var usage: JsonObject? = null
    private var response: JsonObject? = null
    private val received = ReceivedItems()
    private val calls = sortedMapOf<Int, JsonObject>()
    private val blocks = sortedMapOf<Int, JsonObject>()
    private val inputs = mutableMapOf<Int, String>()
    private val openBlocks = mutableSetOf<Int>()
    // A tool input that stopped mid-JSON. Whether that is a reply cut at its output limit is known
    // only when the stop reason arrives, after the block has closed.
    private var brokenInput = false
    val isTerminal: Boolean get() = terminal
    private var arrivedBytes = 0L
    /** How much of the reply has arrived, text and tool arguments: what an attempt that broke off has cost. */
    val receivedTokens: Long get() = (arrivedBytes + 2) / 3
    private fun arrived(part: String): String { arrivedBytes += part.toByteArray().size; return part }

    private fun JsonObject.index(): Int = get("index")?.jsonPrimitive?.intOrNull?.also { require(it in 0..127) } ?: error("Missing stream index")
    fun accept(data: String) {
        require(!terminal) { "Data after terminal response" }
        if (data == "[DONE]") { require(protocol == "chat-completions" && finishReason.isNotBlank()); terminal = true; publish(); return }
        val value = MeloJson.parseToJsonElement(data).jsonObject
        if (value["error"] != null && value["error"] != JsonNull) throw ModelRequestFailure.stream(value)
        if (protocol == "anthropic" && value.text("type") != "error") value.checkAnthropicEnvelope(true)
        if (protocol != "anthropic") value["usage"]?.takeIf { it is JsonObject }?.jsonObject?.let { usage = it }
        value.text("model").takeIf(String::isNotBlank)?.let { model = it }
        when (protocol) {
            "responses" -> when (value.text("type")) {
                "response.incomplete" -> throw ModelRequestFailure.incomplete((value["response"] as? JsonObject)?.get("incomplete_details")?.let { it as? JsonObject }?.text("reason").orEmpty()) ?: IllegalStateException("Incomplete response stream")
                "error", "response.failed" -> throw ModelRequestFailure.stream(value)
                "response.output_item.added", "response.output_item.done" -> {
                    received.accept(value)
                    if ((value["item"] as? JsonObject)?.text("type") == "function_call") markToolRound()
                    if (value.text("type") == "response.output_item.added" && beginsAnswer(value)) streamed = ""
                }
                "response.output_text.delta" -> { streamed += arrived(value.text("delta")); offer(streamed) }
                "response.function_call_arguments.delta" -> { markToolRound(); arrived(value.text("delta")); progress("模型正在生成工具参数，尚未执行…") }
                "response.completed" -> { value.requireConsistentStatus(false); response = received.closing(value["response"]!!.jsonObject); terminal = true }
            }
            "anthropic" -> when (value.text("type")) {
                "error" -> throw ModelRequestFailure.stream(value)
                "message_start" -> {
                    require(finishReason.isEmpty())
                    val message = value["message"]!!.jsonObject
                    if (message["error"] != null && message["error"] != JsonNull) throw ModelRequestFailure.stream(message)
                    model = message.text("model"); usage = message["usage"]?.jsonObject
                }
                "content_block_start" -> {
                    val index = value.index(); require(finishReason.isEmpty() && index !in blocks)
                    blocks[index] = value["content_block"]!!.jsonObject
                    openBlocks += index
                    val start = blocks.getValue(index)
                    when (start.text("type")) {
                        "tool_use" -> markToolRound()
                        "text" -> { arrived(start.text("text")); showBlocks() }
                    }
                }
                "content_block_delta" -> {
                    val index = value.index(); val block = blocks[index] ?: error("Unknown block")
                    require(index in openBlocks)
                    val delta = value["delta"]!!.jsonObject
                    when (delta.text("type")) {
                        "text_delta" -> {
                            require(block.text("type") == "text")
                            blocks[index] = JsonObject(block + ("text" to JsonPrimitive(block.text("text") + arrived(delta.text("text")))))
                            showBlocks()
                        }
                        "input_json_delta" -> {
                            val part = delta["partial_json"] as? JsonPrimitive
                            // Only an empty opening object may be populated by deltas.
                            // An already populated object owns the entire input.
                            require(block.text("type") == "tool_use" && (block["input"] as? JsonObject)?.isEmpty() == true && part?.isString == true)
                            inputs[index] = inputs[index].orEmpty() + arrived(part.content)
                            require(inputs[index]!!.length <= MAX_ARGUMENT_CHARS)
                            progress("模型正在生成工具参数，尚未执行…")
                        }
                        // Keep signed opaque content for subsequent provider requests. Never display it.
                        "thinking_delta" -> blocks[index] = JsonObject(block + ("thinking" to JsonPrimitive(block.text("thinking") + delta.text("thinking"))))
                        "signature_delta" -> blocks[index] = JsonObject(block + ("signature" to JsonPrimitive(block.text("signature") + delta.text("signature"))))
                    }
                }
                "content_block_stop" -> {
                    val index = value.index(); val block = blocks[index] ?: error("Unknown block")
                    require(openBlocks.remove(index))
                    // A call without arguments streams an empty partial_json: the block keeps the `{}` it
                    // started with. Parsing "" failed the request for every argument-free tool (todo_list).
                    inputs.remove(index)?.takeIf(String::isNotBlank)?.let { raw ->
                        val input = runCatching { MeloJson.parseToJsonElement(raw).jsonObject }.getOrNull()
                        if (input == null) brokenInput = true else blocks[index] = JsonObject(block + ("input" to input))
                    }
                }
                "message_delta" -> {
                    val reason = (value["delta"] as? JsonObject)?.text("stop_reason").orEmpty()
                    if (reason.isNotBlank()) {
                        require(finishReason.isEmpty() && openBlocks.isEmpty())
                        finishReason = reason
                    }
                    value["usage"]?.jsonObject?.let { usage = JsonObject(usage.orEmpty() + it) }
                }
                "message_stop" -> { require(inputs.isEmpty() && openBlocks.isEmpty()); terminal = true }
            }
            else -> value.chatChoices(stream = true, allowTools = true).forEach { choice ->
                if ((choice["index"]?.jsonPrimitive?.intOrNull ?: 0) != 0) return@forEach
                val delta = choice["delta"]?.takeIf { it is JsonObject }?.jsonObject
                val reason = choice.text("finish_reason")
                require(finishReason.isEmpty() || (reason.isBlank() && delta.isNullOrEmpty())) {
                    "Data after terminal choice"
                }
                if (delta != null) {
                    if ((delta["tool_calls"] as? JsonArray)?.isNotEmpty() == true) markToolRound()
                    delta["reasoning_content"]?.takeIf { it is JsonPrimitive && it != JsonNull }?.jsonPrimitive?.content?.let { reasoning = reasoning.orEmpty() + it }
                    delta["content"]?.takeIf { it is JsonPrimitive && it != JsonNull }?.jsonPrimitive?.content?.let { text += arrived(it); offer(text) }
                    delta["refusal"]?.takeIf { it is JsonPrimitive && it != JsonNull }?.jsonPrimitive?.content?.let { refusal = refusal.orEmpty() + it }
                    delta["tool_calls"]?.jsonArray.orEmpty().forEach { item ->
                        val fragment = item.jsonObject; val index = fragment.index(); val prior = calls[index]
                        val oldFunction = prior?.get("function")?.jsonObject
                        val fn = fragment["function"]?.jsonObject
                        val id = fragment.text("id").ifBlank { prior?.text("id").orEmpty() }
                        val name = fn?.text("name").orEmpty().ifBlank { oldFunction?.text("name").orEmpty() }
                        require(prior?.text("id").isNullOrBlank() || prior.text("id") == id)
                        require(oldFunction?.text("name").isNullOrBlank() || oldFunction.text("name") == name)
                        fragment["id"]?.takeUnless { it == JsonNull }?.let { require(it.jsonPrimitive.isString) }
                        fn?.get("name")?.takeUnless { it == JsonNull }?.let { require(it.jsonPrimitive.isString) }
                        require("type" !in fragment || fragment.text("type") == "function")
                        if (fn != null && "arguments" in fn) require((fn["arguments"] as? JsonPrimitive)?.isString == true)
                        val args = oldFunction?.text("arguments").orEmpty() + arrived(fn?.text("arguments").orEmpty())
                        require(args.length <= MAX_ARGUMENT_CHARS)
                        calls[index] = buildJsonObject {
                            put("id", id); put("type", "function")
                            put("function", buildJsonObject { put("name", name); put("arguments", args) })
                        }
                        progress("模型正在生成工具参数，尚未执行…")
                    }
                }
                if (reason.isNotBlank()) { finishReason = reason; publish() }
            }
        }
        if (terminal) publish()
    }
    fun finish(): JsonObject = when (protocol) {
        "responses" -> {
            require(terminal)
            (response ?: error("No completed response")).also { it.responsesOutput(allowTools = true) }
        }
        "anthropic" -> {
            if (terminal) ModelRequestFailure.incomplete(finishReason)?.let { throw it }
            require(terminal && !brokenInput)
            buildJsonObject {
                put("model", model); put("stop_reason", finishReason); put("content", JsonArray(blocks.values.toList()))
                usage?.let { put("usage", it) }
            }.also { it.anthropicContent(allowTools = true) }
        }
        else -> {
            // Compatible servers may end at finish_reason instead of sending [DONE].
            ModelRequestFailure.incomplete(finishReason)?.let { throw it }
            require(finishReason in setOf("stop", "tool_calls"))
            require((finishReason == "tool_calls") == calls.isNotEmpty())
            buildJsonObject {
                put("model", model); usage?.let { put("usage", it) }
                put("choices", buildJsonArray { add(buildJsonObject {
                    put("finish_reason", finishReason); put("message", buildJsonObject {
                        // A reply without calls must not carry `tool_calls: []`: this message is sent back when
                        // the completion check asks for another round, and Chat Completions rejects an empty
                        // array there (HTTP 400 "empty array. Expected an array with minimum length 1").
                        put("role", "assistant"); put("content", text); if (calls.isNotEmpty()) put("tool_calls", JsonArray(calls.values.toList()))
                        reasoning?.let { put("reasoning_content", it) }; refusal?.let { put("refusal", it) }
                    })
                }) })
            }
        }
    }
    companion object {
        // One call's arguments. The same bound as desktop (src/tools/functionSchema.js, 256 KiB); the
        // device channel keeps its own 12 000 in DeviceAgentClient.decode. At 12 000 for every channel a
        // task_progress batch of a few cited items failed the whole reply as an invalid response.
        const val MAX_ARGUMENT_CHARS = 262_144
    }
}
