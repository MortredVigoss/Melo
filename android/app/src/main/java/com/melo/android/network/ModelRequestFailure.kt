package com.melo.android.network

import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException
import com.melo.android.data.MeloJson
import kotlinx.serialization.json.*
import okhttp3.ResponseBody
import okio.Buffer
import java.util.concurrent.TimeUnit

/** Only known protocol identifiers survive. Error messages may echo private input. */
data class ProviderErrorDiagnostic(val state: String, val code: String? = null, val type: String? = null, val param: String? = null, private val localMessage: String? = null,
    /** What the service named, for the retry rule only (shared/agent/modelRetry.js); never shown and never logged. */
    val named: List<String> = emptyList()) {
    fun json() = buildJsonObject {
        put("bodyState", state)
        code?.let { put("providerCode", it) }; type?.let { put("providerType", it) }; param?.let { put("param", it) }
    }
    // This payload goes only to local Trace, never to the model or the Chat error.
    fun traceJson() = JsonObject(json() + buildJsonObject { localMessage?.let { put("providerMessageLocalOnly", it) } })
    fun summary(): String = listOfNotNull(code?.let { "服务端代码：$it" } ?: type?.let { "服务端类型：$it" }, param?.let { "拒绝字段：$it" }).joinToString("；")
    companion object {
        private val identifiers = setOf("invalid_request_error", "invalid_request", "invalid_argument", "invalid_value", "unsupported_parameter", "unsupported_value", "unknown_parameter", "model_not_found", "context_length_exceeded", "invalid_api_key", "authentication_error", "permission_error", "rate_limit_error", "insufficient_quota", "server_error", "api_error", "overloaded_error")
        private val parameter = Regex("(?:messages|input|tools|model|stream|tool_choice|parallel_tool_calls|reasoning|temperature|max_tokens|max_output_tokens|max_completion_tokens|instructions|system|store|include)(?:\\[\\d{1,4}\\]|\\.[A-Za-z_][A-Za-z_0-9]{0,48}){0,12}")
        fun read(body: ResponseBody?, credential: String): ProviderErrorDiagnostic {
            if (body == null) return ProviderErrorDiagnostic("empty")
            // A definitive HTTP status must survive slow, endless or malformed error bodies.
            val source = body.source()
            val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(250)
            val timeout = source.timeout()
            timeout.deadlineNanoTime(if (timeout.hasDeadline()) minOf(timeout.deadlineNanoTime(), deadline) else deadline)
            val buffer = Buffer()
            try {
                while (buffer.size <= 16_384L) {
                    if (source.read(buffer, minOf(4096L, 16_385L - buffer.size)) == -1L) break
                }
            } catch (_: Exception) { return ProviderErrorDiagnostic("unavailable") }
            if (buffer.size > 16_384L) return ProviderErrorDiagnostic("oversized")
            if (buffer.size == 0L) return ProviderErrorDiagnostic("empty")
            val raw = buffer.readUtf8()
            val json = runCatching { MeloJson.parseToJsonElement(raw) as? JsonObject }.getOrNull()
                ?: return ProviderErrorDiagnostic("unstructured", code = if (raw.contains("ServerDisconnectedError")) "upstream_disconnected" else null)
            val error = (json["error"] as? JsonObject) ?: json
            fun field(name: String) = (error[name] as? JsonPrimitive)?.contentOrNull
                ?.takeUnless { credential.isNotEmpty() && it.contains(credential) }
            val localMessage = (error["message"] as? JsonPrimitive)?.contentOrNull
                ?.let { if (credential.isEmpty()) it else it.replace(credential, "[redacted]") }?.take(2000)
            return ProviderErrorDiagnostic("parsed", field("code")?.takeIf { it in identifiers }, field("type")?.takeIf { it in identifiers }, field("param")?.takeIf { it.length <= 120 && parameter.matches(it) }, localMessage, named(json))
        }
        /** The error codes in an error answer or in an error event of a stream. */
        fun named(value: JsonObject): List<String> {
            val error = (value["error"] as? JsonObject) ?: ((value["response"] as? JsonObject)?.get("error") as? JsonObject) ?: value
            return listOf("code", "type").mapNotNull { (error[it] as? JsonPrimitive)?.contentOrNull }
        }
    }
}

/** Safe diagnostic fields only. Provider bodies, URLs and credentials are not UI errors. */
class ModelRequestFailure(
    val code: String,
    val phase: String,
    message: String,
    val httpStatus: Int? = null,
    val requestId: String? = null,
    cause: Throwable? = null,
    private val named: List<String> = emptyList(),
    private val retryAfterMs: Long? = null,
) : IOException(message, cause) {
    /** How much of a reply had arrived before it broke off. */
    var receivedTokens: Long = 0
    /** What the shared rules need to decide whether the request is sent again and what it cost. Null: the same request would fail again. */
    fun facts(): JsonObject? {
        val (kind, codes) = when {
            httpStatus != null -> "http" to named
            code == "MODEL_STREAM_FAILED" -> "stream" to named
            code == "MODEL_TIMEOUT" -> "stalled" to emptyList()
            code == "MODEL_DNS_FAILED" -> "network" to listOf("ENOTFOUND")
            code == "MODEL_CONNECT_FAILED" -> "network" to listOf("ECONNREFUSED")
            code == "MODEL_CONNECTION_INTERRUPTED" -> "network" to listOf("ECONNRESET")
            else -> return null
        }
        return buildJsonObject {
            put("kind", kind); httpStatus?.let { put("status", it) }; retryAfterMs?.let { put("retryAfterMs", it) }
            if (receivedTokens > 0) put("receivedTokens", receivedTokens)
            put("codes", JsonArray(codes.map(::JsonPrimitive)))
        }
    }
    companion object {
        fun http(status: Int, id: String? = null, diagnostic: ProviderErrorDiagnostic? = null, retryAfter: String? = null): ModelRequestFailure {
            val requestId = id?.takeIf { it.matches(Regex("[A-Za-z0-9_.:-]{1,120}")) }
            val detail = when (status) {
                400, 404, 422 -> "接口拒绝请求格式或所选模型，请核对模型与协议"
                401, 403 -> "模型服务拒绝凭证，请检查连接设置"
                429 -> "模型服务限流或额度不足"
                502, 503, 504 -> "模型服务或上游网关暂时不可用"
                in 300..399 -> "模型接口返回 Redirect，已停止转发凭证"
                else -> "模型服务返回请求错误"
            }
            return ModelRequestFailure("MODEL_HTTP_$status", "http-response", "$detail（HTTP $status）。" + diagnostic?.summary()?.takeIf { it.isNotEmpty() }?.let { "$it。" }.orEmpty() + "本次响应未触发工具；此前已执行步骤保留。" + requestId?.let { " Request ID: $it" }.orEmpty(), status, requestId,
                named = diagnostic?.named.orEmpty(), retryAfterMs = retryAfter?.trim()?.toDoubleOrNull()?.let { (it * 1000).toLong() })
        }
        /** The service reported an error inside a stream it had already started. */
        fun stream(event: JsonObject) = ModelRequestFailure("MODEL_STREAM_FAILED", "reading-response", "模型服务在回复途中报告了错误。未完成的工具参数不会执行；此前已执行步骤保留。", named = ProviderErrorDiagnostic.named(event))
        fun network(error: IOException, phase: String): ModelRequestFailure {
            if (error is ModelRequestFailure) return error
            val code = when (error) {
                is SocketTimeoutException, is InterruptedIOException -> "MODEL_TIMEOUT"
                is UnknownHostException -> "MODEL_DNS_FAILED"
                is SSLException -> "MODEL_TLS_FAILED"
                is ConnectException -> "MODEL_CONNECT_FAILED"
                else -> "MODEL_CONNECTION_INTERRUPTED"
            }
            val detail = when (code) {
                "MODEL_TIMEOUT" -> "等待模型响应超时"
                "MODEL_DNS_FAILED" -> "无法解析模型服务域名"
                "MODEL_TLS_FAILED" -> "模型服务 TLS 连接失败"
                "MODEL_CONNECT_FAILED" -> "无法连接模型服务"
                else -> "模型连接在完整回执返回前中断"
            }
            return ModelRequestFailure(code, phase, "$detail（$phase）。未完成的工具参数不会执行；此前已执行步骤保留。", cause = error)
        }
        fun invalid(cause: Throwable? = null) = ModelRequestFailure("MODEL_RESPONSE_INVALID", "decode-response", "模型未返回完整、有效的 Tool Calling 回执，请检查模型及接口协议。未完成的工具参数不会执行。", cause = cause)
        /**
         * A reply the provider ended early is not a protocol fault. Until 2026-11-10 a reply cut at its
         * output limit and a reply the provider declined were both reported as "请检查模型及接口协议",
         * which sent the user to the connection settings for something no setting there causes. The
         * request still fails, as on desktop (src/openai.js chatCompletionsToolReply, src/providers/anthropic.js
         * `completed`): what arrived is incomplete and is never used.
         */
        fun incomplete(reason: String): ModelRequestFailure? {
            val named = reason.filter { it.isLetterOrDigit() || it == '_' }.take(60)
            return when (named) {
                "length", "max_tokens", "max_output_tokens", "model_context_window_exceeded" ->
                    ModelRequestFailure("MODEL_OUTPUT_TRUNCATED", "decode-response", "模型的回复超过了单次输出上限，在写完之前被截断（$named）。这段回复没有采用，未完成的工具参数不会执行；可以把问题拆小后重试。")
                "content_filter", "refusal" ->
                    ModelRequestFailure("MODEL_REFUSED", "decode-response", "模型服务拒绝生成这次回复（$named）。这不是连接或协议问题；本次没有执行任何工具。")
                else -> null
            }
        }
    }
}
