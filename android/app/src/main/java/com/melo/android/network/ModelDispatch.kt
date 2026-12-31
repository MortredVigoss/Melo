package com.melo.android.network

import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonObject
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import java.io.IOException

// Every physical exchange (including independent search and redirects)
// rechecks the owner on the network worker after the dispatcher queue.
internal fun OkHttpClient.authorizedTransport(
    owner: kotlin.coroutines.CoroutineContext,
    validate: (suspend () -> Unit)?,
    beforeSend: () -> Unit = {},
) = newBuilder().retryOnConnectionFailure(false)
    .followRedirects(false).followSslRedirects(false)
    .addNetworkInterceptor { chain ->
        try {
            owner.ensureActive()
            if (validate != null) runBlocking { validate() }
            owner.ensureActive()
            check(!chain.call().isCanceled())
            beforeSend()
        } catch (error: Exception) {
            throw IOException("请求已停止，对话、连接或权限已改变。", error)
        }
        chain.proceed(chain.request())
    }.build()

/** One object per physical model attempt, including feature negotiation. */
internal class ModelDispatch(
    private val http: OkHttpClient,
    private val validateOwner: (suspend () -> Unit)?,
    private val onModelRequest: () -> Unit,
) {
    private enum class Phase { RESERVED, SENDING, SETTLED }
    private val phase = java.util.concurrent.atomic.AtomicReference(Phase.RESERVED)

    suspend fun <T> await(request: Request, callback: (CancellableContinuation<T>) -> Callback): T {
        val owner = currentCoroutineContext()
        // An ordinary POST body is replayable by OkHttp, including some HTTP
        // retry responses. Only the caller can admit and meter another send.
        val body = requireNotNull(request.body)
        val singleUse = object : RequestBody() {
            override fun contentType() = body.contentType()
            override fun contentLength() = body.contentLength()
            override fun isOneShot() = true
            override fun writeTo(sink: okio.BufferedSink) = body.writeTo(sink)
        }
        val client = http.authorizedTransport(owner,validateOwner) {
            // Cancellation and settlement compete with the last admission.
            // Only the winner may cross the transport boundary.
            check(phase.compareAndSet(Phase.RESERVED,Phase.SENDING))
            onModelRequest()
        }
        val call = client.newCall(request.newBuilder().post(singleUse).build())
        owner.ensureActive()
        validateOwner?.invoke()
        owner.ensureActive()
        return suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { call.cancel() }
            val handler = callback(continuation)
            if (continuation.isActive) {
                call.enqueue(handler)
            }
        }
    }

    suspend fun settle(reservation: UsageBudget.Reservation?, usage: JsonObject?, status: String) {
        when (phase.getAndSet(Phase.SETTLED)) {
            Phase.RESERVED -> UsageBudget.releaseUnsent(reservation)
            Phase.SENDING -> UsageBudget.settle(reservation,usage,status)
            Phase.SETTLED -> error("重复结算请求")
        }
    }
}
