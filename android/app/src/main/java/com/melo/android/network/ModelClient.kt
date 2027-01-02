package com.melo.android.network

import com.melo.android.data.*
import com.melo.android.data.Connection
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.io.EOFException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class ModelReply(val text: String, val model: String?, val simulated: Boolean = false, val outcome: String = "completed", val stopReason: String? = null, val publicSummary: String? = null, val usage: JsonObject? = null,
    /** What the user can tap below it; [spoken] is a question with its answers, for where nothing can be tapped. */
    val choices: JsonObject? = null, val spoken: String? = null,
    /** What was done before the question, for the turn that answers it. */
    val work: JsonObject? = null)

object EndpointPolicy {
    private val fixtureHosts = setOf("127.0.0.1", "localhost", "10.0.2.2")
    fun validate(value: String, debug: Boolean = false): HttpUrl {
        val url = value.trim().toHttpUrlOrNull() ?: error("请输入有效的完整 HTTPS 服务地址。")
        require(url.username.isEmpty() && url.password.isEmpty() && url.fragment == null) { "服务地址不能包含凭证或 fragment。" }
        require(url.isHttps || debug && url.host in fixtureHosts && url.scheme == "http") { "模型和同步服务必须使用 HTTPS；HTTP 仅限 Debug 本地 Fixture。" }
        return url
    }
}

class ModelClient(private val debug: Boolean, val http: OkHttpClient = OkHttpClient.Builder()
    .followRedirects(false).followSslRedirects(false).connectTimeout(20, TimeUnit.SECONDS)
    .readTimeout(90, TimeUnit.SECONDS).callTimeout(15, TimeUnit.MINUTES).build()) {
    suspend fun reply(connection: Connection, key: String, messages: List<Message>, instructions: String,
                      imageData: (Attachment) -> String, onDelta: (String) -> Unit): ModelReply =
        replyOwned(connection,key,messages,instructions,imageData,null,{},onDelta)

    internal suspend fun replyOwned(connection: Connection, key: String, messages: List<Message>, instructions: String,
                      imageData: (Attachment) -> String, validateOwner: (suspend () -> Unit)?,
                      onModelRequest: () -> Unit, onDelta: (String) -> Unit): ModelReply {
        require(connection.modelCapabilities[connection.model]?.jsonObject?.get("vision")?.jsonPrimitive?.booleanOrNull != false || messages.none { message -> message.attachments.any { it.mime.startsWith("image/") } }) { "此模型已设为不支持图片输入，请选择视觉模型或修改能力设置。" }
        ConnectionPolicy.validate(connection, key, debug)
        if (connection.protocol == "fixture") {
            val answer = "这是本地 Fixture 回复，用于验证 Melo Android 的聊天、取消、存储和后台恢复。\n\n收到：${messages.lastOrNull { it.role == "user" }?.content.orEmpty()}\n\n没有调用真实模型服务。"
            var text = ""
            for (chunk in answer.chunked(5)) { delay(70); text += chunk; onDelta(text) }
            return ModelReply(text, "local-fixture", true)
        }
        val url = EndpointPolicy.validate(connection.endpoint, debug)
        val context = messages.dropWhile { it.role != "user" }
        val requestMessages = buildJsonArray {
            if (connection.protocol == "chat-completions") add(buildJsonObject { put("role", "system"); put("content", instructions) })
            context.forEach { message -> add(buildJsonObject {
                put("role", message.role)
                if (message.attachments.isEmpty()) put("content", message.content)
                else put("content", buildJsonArray {
                    if (message.content.isNotBlank()) add(buildJsonObject { put("type", if (connection.protocol == "responses") "input_text" else "text"); put("text", message.content) })
                    message.attachments.forEach { image ->
                        val data = imageData(image)
                        add(buildJsonObject {
                            when (connection.protocol) {
                                "anthropic" -> { put("type", "image"); put("source", buildJsonObject { put("type", "base64"); put("media_type", image.mime); put("data", data) }) }
                                "responses" -> { put("type", "input_image"); put("image_url", "data:${image.mime};base64,$data") }
                                else -> { put("type", "image_url"); put("image_url", buildJsonObject { put("url", "data:${image.mime};base64,$data") }) }
                            }
                        })
                    }
                })
            }) }
        }
        val payload = buildJsonObject {
            put("model", connection.model); put("stream", connection.stream)
            if (connection.protocol == "responses") { put("input", requestMessages); put("max_output_tokens", minOf(8000, connection.contextTokens / 3)); put("instructions", instructions); put("store", false) }
            else { put("messages", requestMessages); if (connection.protocol == "anthropic") { put("system", instructions); put("max_tokens", minOf(8000, connection.contextTokens / 3)) } }
        }
        val request = Request.Builder().url(url).post(payload.toString().toRequestBody("application/json".toMediaType()))
            .header("Accept", if (connection.stream) "text/event-stream, application/json" else "application/json")
            .apply { if (connection.protocol == "anthropic") { header("x-api-key", key); header("anthropic-version", "2023-06-01") } else header("Authorization", "Bearer $key") }.build()
        val dispatch = ModelDispatch(http,validateOwner,onModelRequest)
        val reservation = UsageBudget.begin(connection)
        var usage: JsonObject? = null
        var completed = false
        try {
        val result: ModelReply = dispatch.await(request) { continuation ->
            object : Callback {
                override fun onFailure(call: Call, e: IOException) { if (continuation.isActive) continuation.resumeWithException(IOException("模型连接中断，请检查网络后重试；原记录已保留。", e)) }
                override fun onResponse(call: Call, response: Response) {
                    try {
                        val result = response.use {
                            require(response.isSuccessful) { statusError(response.code) }
                            val body = response.body
                            if (response.header("Content-Type").orEmpty().contains("text/event-stream")) {
                                val decoder = StreamDecoder(connection.protocol, onDelta)
                                readReplyEvents(body, { continuation.isActive }, { decoder.isTerminal },
                                    decoder::accept, decoder::publish)
                                decoder.finish()
                            } else {
                                val bytes = readBounded(body, 8 * 1024 * 1024)
                                decodeResponse(MeloJson.parseToJsonElement(String(bytes)).jsonObject, connection.protocol)
                            }
                        }
                        if (continuation.isActive) continuation.resume(result)
                    } catch (error: Throwable) { if (continuation.isActive) continuation.resumeWithException(error) }
                }
            }
        }
        usage = result.usage; completed = true; return result
        } finally { dispatch.settle(reservation, usage, if (completed) "completed" else if (!currentCoroutineContext().isActive) "cancelled" else "failed") }
    }
    suspend fun sync(endpoint: String, token: String, snapshot: Snapshot): JsonObject = withContext(Dispatchers.IO) {
        require(token.length >= 32) { "同步密钥至少需要 32 个字符。" }
        val payload = MeloJson.encodeToString(snapshot)
        require(payload.toByteArray().size <= SyncProtocol.MAX_BYTES) { "同步资料超过 8 MiB。" }
        val request = Request.Builder().url(EndpointPolicy.validate(endpoint, debug)).header("Authorization", "Bearer $token")
            .post(payload.toRequestBody("application/json".toMediaType())).build()
        http.newCall(request).execute().use { response ->
            require(response.isSuccessful) { statusError(response.code) }
            val bytes = readBounded(response.body, SyncProtocol.MAX_BYTES)
            MeloJson.parseToJsonElement(String(bytes)).jsonObject
        }
    }
    companion object {
        fun readBounded(body: ResponseBody, max: Int): ByteArray {
            val source = body.source()
            source.request(max.toLong() + 1)
            require(source.buffer.size <= max) { "服务响应超过容量限制，原记录已保留。" }
            return source.readByteArray()
        }
        fun statusError(code: Int): String = when (code) {
            401, 403 -> "服务拒绝凭证（$code），请检查连接设置。"
            409 -> "同步冲突，原有记录已保留。"
            413 -> "服务容量上限（413），请减少资料。"
            429 -> "服务限流或额度不足（429），请稍后重试。"
            in 300..399 -> "服务返回 Redirect，已停止，避免把凭证发送至其他地址。"
            else -> "服务请求失败（$code），原记录已保留。"
        }
        fun decodeResponse(value: JsonObject, protocol: String): ModelReply {
            require(value["error"] == null || value["error"] == JsonNull) { "模型返回错误，未保存为完整回答。" }
            val text = when (protocol) {
                "anthropic" -> { value.anthropicContent(allowTools=false).filter { it.jsonObject.text("type") == "text" }.joinToString("") { it.jsonObject.text("text") } }
                "responses" -> { answerItems(value.responsesOutput(allowTools=false)).flatMap { it.jsonObject["content"]?.jsonArray.orEmpty() }.filter { it.jsonObject.text("type") == "output_text" }.joinToString("") { it.jsonObject.text("text") } }
                else -> {
                    val choice = value.chatChoices(stream = false, allowTools = false).firstOrNull() ?: error("模型没有返回回答。")
                    require(choice.text("finish_reason") == "stop") { "模型回复被截断或缺少完成回执。" }
                    val message = choice["message"]?.jsonObject
                    require(message?.get("tool_calls")?.takeUnless { it == JsonNull }?.jsonArray.isNullOrEmpty())
                    message?.text("content").orEmpty()
                }
            }
            require(text.isNotBlank()) { "模型没有返回文字内容。" }
            val summary = if (protocol == "responses") value["output"]?.jsonArray.orEmpty().filter { it.jsonObject.text("type") == "reasoning" }
                .flatMap { it.jsonObject["summary"]?.jsonArray.orEmpty() }.filter { it.jsonObject.text("type") == "summary_text" }.joinToString("\n") { it.jsonObject.text("text") }.take(12000).ifBlank { null } else null
            return ModelReply(text, value.text("model").ifBlank { null }, publicSummary = summary, usage = value["usage"] as? JsonObject)
        }
    }
}

/** The service labels what the model says on the way, before it searches, `commentary`. It is no part of the answer (hostedSearch.js answerMessages). */
internal fun answerItems(output: List<JsonObject>): List<JsonObject> =
    if (output.any { it.text("phase") == "final_answer" }) output.filter { it.text("phase") != "commentary" } else output
/** While a reply arrives: its answer begins, and what was said on the way makes room for it. */
internal fun beginsAnswer(event: JsonObject) = (event["item"] as? JsonObject)?.text("phase") == "final_answer"

/**
 * The items a Responses stream sent one by one. After a hosted search the service closes with an empty list
 * although it has sent them (seen 2026-12-26); then what was received counts, with its citations.
 */
internal class ReceivedItems {
    private val items = sortedMapOf<Int, JsonObject>()
    private val open = mutableSetOf<Int>()
    fun accept(event: JsonObject) {
        val index = event.getValue("output_index").jsonPrimitive.int
        require(index >= 0)
        if (event.text("type") == "response.output_item.added") {
            items.remove(index)
            open += index
        } else {
            items[index] = event.getValue("item").jsonObject
            open.remove(index)
        }
    }
    fun closing(response: JsonObject): JsonObject {
        val output = response["output"]
        // The provider can omit the list completely, or send [] after hosted
        // search. Only omission can borrow previously completed local calls.
        if (output != null && (output !is JsonArray || output.isNotEmpty())) return response
        if (output == null) require(open.isEmpty()) { "Incomplete response items" }
        val completed = items.values.filter { output == null || it.text("type") != "function_call" }
        return JsonObject(response + ("output" to JsonArray(completed)))
    }
}

class StreamDecoder(private val protocol: String, private val onText: (String) -> Unit = {}) {
    private val received = ReceivedItems()
    private val draft = StringBuilder()
    private var lastPublished = ""
    private var dirty = false
    val text: String get() = draft.toString()
    internal val isTerminal: Boolean get() = terminal

    private fun append(part: String) {
        if (part.isEmpty()) return
        draft.append(part)
        dirty = true
        if (lastPublished.isEmpty() && part.isNotBlank()) publish()
    }

    internal fun publish() {
        if (!dirty) return
        dirty = false
        val next = text
        if (next.isNotBlank() && next != lastPublished) {
            lastPublished = next
            onText(next)
        }
    }
    private var model: String? = null
    private var terminal = false
    private var stopped = false
    private var summary: String? = null
    private var usage: JsonObject? = null
    fun accept(data: String) {
        require(!terminal) { "Data after terminal response" }
        if (data == "[DONE]") {
            require(protocol == "chat-completions")
            terminal = true
            return
        }
        val value = MeloJson.parseToJsonElement(data).jsonObject
        if (protocol == "anthropic" && stopped) {
            require(value.text("type") !in setOf("message_start", "content_block_start", "content_block_delta", "content_block_stop"))
            require((value["delta"] as? JsonObject)?.text("stop_reason").isNullOrEmpty())
        }
        require((value["error"] == null || value["error"] == JsonNull) && value.text("type") !in setOf("error", "response.failed", "response.incomplete")) { "模型流返回错误或未完成，部分文字已保留。" }
        when (protocol) {
            "anthropic" -> value.checkAnthropicEnvelope(true)
            "chat-completions" -> value.chatChoices(stream = true, allowTools = false)
        }
        (value["usage"] as? JsonObject)?.let { usage = JsonObject(usage.orEmpty() + it) }
        value.text("model").takeIf(String::isNotBlank)?.let { model = it }
        when (protocol) {
            "responses" -> when (value.text("type")) {
                "response.output_item.added" -> { received.accept(value); if (beginsAnswer(value)) { draft.clear(); dirty = false } }
                "response.output_text.delta" -> append(value.text("delta"))
                "response.output_item.done" -> received.accept(value)
                "response.completed" -> {
                    val response = received.closing(value["response"]?.jsonObject ?: error("缺少完成回执。"))
                    val final = ModelClient.decodeResponse(response, "responses")
                    // The terminal output is authoritative; deltas may be missing or revised.
                    draft.clear()
                    append(final.text)
                    model = final.model ?: model
                    summary = final.publicSummary
                    usage = final.usage ?: usage
                    terminal = true
                    stopped = true
                }
            }
            "anthropic" -> when (value.text("type")) {
                "message_start" -> { model = value["message"]?.jsonObject?.text("model"); usage = value["message"]?.jsonObject?.get("usage") as? JsonObject }
                "content_block_start" -> {
                    val block=value["content_block"]!!.jsonObject
                    require(block.text("type") != "tool_use")
                    if (block.text("type") == "text") append(block.text("text"))
                }
                "content_block_delta" -> {
                    val delta = value["delta"]?.jsonObject
                    require(delta?.text("type") != "input_json_delta")
                    if (delta?.text("type") == "text_delta") append(delta.text("text"))
                }
                "message_delta" -> { val reason = value["delta"]?.jsonObject?.text("stop_reason").orEmpty(); if (reason.isNotEmpty()) { require(reason in setOf("end_turn", "stop_sequence")) { "模型回复未完成。" }; stopped = true } }
                "message_stop" -> terminal = true
            }
            else -> value["choices"]?.jsonArray.orEmpty().filter { it.jsonObject["index"]?.jsonPrimitive?.intOrNull in setOf(null, 0) }.forEach { item ->
                val choice = item.jsonObject
                require(choice["delta"]?.jsonObject?.get("tool_calls")?.takeUnless { it == JsonNull }?.jsonArray.isNullOrEmpty())
                val reason = choice.text("finish_reason")
                val delta = choice["delta"] as? JsonObject
                require(!stopped || (reason.isEmpty() && delta.isNullOrEmpty())) { "Data after terminal choice" }
                append(delta?.text("content").orEmpty())
                if (reason.isNotEmpty()) { require(reason == "stop") { "模型回复未完成（$reason）。" }; stopped = true }
            }
        }
    }
    fun finish(): ModelReply {
        require(stopped && (terminal || protocol == "chat-completions") && text.isNotBlank()) { "连接结束但缺少完整回复回执；部分文字已保留，可重试。" }
        return ModelReply(text, model, publicSummary = summary, usage = usage)
    }
}

// Both text transports share framing and cancellation. The protocol decoder
// alone decides whether the terminal receipt allows an answer or a tool call.
internal fun readReplyEvents(body: ResponseBody, active: () -> Boolean, terminal: () -> Boolean,
                             accept: (String) -> Unit, publish: () -> Unit) {
    val source = body.source()
    val frame = StringBuilder()
    var bytes = 0L
    fun flush() {
        if (frame.isEmpty()) return
        if (!active()) throw CancellationException()
        accept(frame.toString().trimEnd('\n'))
        frame.clear()
    }
    try {
        while (!terminal()) {
            if (!active()) throw CancellationException()
            // Even a nonempty buffer may hold just part of the next line.
            if (source.buffer.indexOf('\n'.code.toByte()) < 0) publish()
            if (!active()) throw CancellationException()
            if (source.exhausted()) break
            val line = try { source.readUtf8LineStrict(1024 * 1024L) }
            catch (_: EOFException) {
                require(source.buffer.size <= 1024 * 1024L) { "服务事件超过单条容量限制。" }
                source.readUtf8Line()
            } ?: break
            bytes += line.toByteArray().size
            require(bytes <= 16 * 1024 * 1024) { "模型响应超过容量限制。" }
            when {
                line.isBlank() -> flush()
                line.startsWith("data:") -> frame.append(line.substring(5).removePrefix(" ")).append('\n')
            }
        }
        if (!terminal()) flush()
        if (!active()) throw CancellationException()
    } finally {
        // Preserve decoded text on interruption without accepting an incomplete message.
        if (active()) publish()
    }
}
