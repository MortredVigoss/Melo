package com.melo.android.network

import com.melo.android.core.*
import com.melo.android.data.*
import com.melo.android.device.DeviceToolResult
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import okhttp3.*
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

/**
 * HTTP / TLS / credentials only, for Yang's Agent Board skill library (2026-12-02).
 * Schema, request shape and receipts come from Core (boardSkillsRequest / boardSkillsResult),
 * the same division as [SharedSearchAdapter]. The token is this device's per-agent Board token,
 * kept in the CredentialVault under [credentialId]; it never enters AppData or exports.
 */
class BoardSkillsAdapter(private val debug: Boolean, http: OkHttpClient) {
    companion object {
        fun credentialId(endpoint: String, debug: Boolean): String {
            val target = EndpointPolicy.validate(endpoint, debug).toString()
            return "board:" + MessageDigest.getInstance("SHA-256").digest(target.toByteArray()).joinToString("") { "%02x".format(it) }
        }
        private const val TIMEOUT_MS = 20_000L
        private const val BODY_LIMIT = 2_097_152

        /** Everything checkable before the Core shapes a request; null means proceed. JVM-testable. */
        fun guard(board: JsonObject?, credential: String, debug: Boolean): DeviceToolResult? {
            if (board == null || board.text("endpoint").isBlank()) return DeviceToolResult.error("没有配置 Agent Board 地址；请在「系统 → Agent Board」填写。", "BOARD_UNAVAILABLE")
            if (credential.isBlank()) return DeviceToolResult.error("Agent Board 缺少本机 token；请在「系统 → Agent Board」填写。", "BOARD_CREDENTIAL_UNAVAILABLE")
            if (credential.length > 4096 || credential.any { it.code !in 33..126 }) return DeviceToolResult.error("Agent Board token 格式无效。", "BOARD_CREDENTIAL_INVALID")
            runCatching { EndpointPolicy.validate(board.text("endpoint"), debug) }.getOrElse { return DeviceToolResult.error("Agent Board 地址不可用：" + (it.message ?: "需要完整的 HTTPS 地址。"), "BOARD_UNAVAILABLE") }
            return null
        }
    }

    private val client = http.newBuilder().followRedirects(false).followSslRedirects(false).callTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS).build()

    suspend fun call(runtime: SharedCoreRuntime, args: JsonObject, config: JsonObject, credential: String, kind: String): DeviceToolResult {
        guard(config["board"]?.jsonObject, credential, debug)?.let { return it }
        val endpoint = EndpointPolicy.validate(config.getValue("board").jsonObject.text("endpoint"), debug)
        val effect = runtime.value("boardSkillsRequest", buildJsonObject { put("arguments", args); put("config", config); put("kind", kind) }).jsonObject
        val target = runCatching { EndpointPolicy.validate(effect.text("url"), debug) }.getOrElse { return DeviceToolResult.error("Agent Board 地址不可用：" + (it.message ?: "需要完整的 HTTPS 地址。"), "BOARD_UNAVAILABLE") }
        // The token belongs to this Board address: same host/port/scheme, and only the skills paths
        // under the configured base path. A request shaped for anywhere else never carries it.
        val basePath = endpoint.encodedPath.trimEnd('/')
        if (!(target.host == endpoint.host && target.port == endpoint.port && target.scheme == endpoint.scheme && target.encodedPath.startsWith("$basePath/board/agent-api/skills/"))) return DeviceToolResult.error("Skill 请求与凭证地址不匹配。", "BOARD_UNAVAILABLE")
        val request = Request.Builder().url(target).header("Accept", "application/json")
            .header(effect.text("credentialHeader"), effect.text("credentialPrefix") + credential).build()
        val result = withTimeoutOrNull(TIMEOUT_MS) { exchange(request) }
            ?: return DeviceToolResult.error("Agent Board 在 ${TIMEOUT_MS / 1000} 秒内没有返回，本次读取未完成。", "BOARD_TIMEOUT")
        if (!result.ok) return result
        val raw = runCatching { MeloJson.parseToJsonElement(result.data.text("body")) }.getOrNull()
            ?: return DeviceToolResult.error("Agent Board 返回格式无效。", "INVALID_BOARD_RESPONSE")
        return DeviceToolResult(runtime.value("boardSkillsResult", buildJsonObject {
            put("result", raw); put("observation", buildJsonObject { put("fetchedAt", now()); put("kind", kind) })
        }).jsonObject)
    }

    private suspend fun exchange(request: Request): DeviceToolResult = suspendCancellableCoroutine { continuation ->
        val call = client.newCall(request)
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, error: IOException) {
                if (continuation.isActive) continuation.resume(DeviceToolResult.error("Agent Board 请求中断，未完成。", "BOARD_REQUEST_FAILED"))
            }
            override fun onResponse(call: Call, response: Response) {
                val result = try { response.use {
                    val text = ModelClient.readBounded(it.body, BODY_LIMIT).toString(Charsets.UTF_8)
                    if (!it.isSuccessful) {
                        // The Board's own refusal (unknown skill, tier off, bad token) is the useful message.
                        val detail = runCatching { MeloJson.parseToJsonElement(text).jsonObject.text("error") }.getOrNull().orEmpty()
                        DeviceToolResult.error("Agent Board 返回 HTTP ${it.code}。" + if (detail.isNotBlank()) " $detail" else "", "BOARD_HTTP_${it.code}")
                    } else DeviceToolResult(buildJsonObject { put("ok", true); put("body", text) })
                } } catch (_: Exception) { DeviceToolResult.error("Agent Board 响应过大或格式无效。", "BOARD_RESPONSE_LIMIT") }
                if (continuation.isActive) continuation.resume(result)
            }
        })
    }
}
