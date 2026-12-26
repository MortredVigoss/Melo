package com.melo.android

import com.melo.android.chat.replyFailure
import com.melo.android.core.SharedBudgetExhausted
import com.melo.android.core.SharedTurnStopped
import com.melo.android.data.MeloJson
import com.melo.android.network.ModelRequestFailure
import com.melo.android.network.ProviderErrorDiagnostic
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

// 2026-11-10. In one full emulator run a reply the user had stopped was recorded as blocked with
// "共享 Runtime 执行中断": an engine error surfaced in the same moment and its type decided the
// record. These tests pin how the end of a reply is recorded and what is thrown on to the engine,
// which tells "stopped" from "failed" by the type of what reaches it.
class ReplyFailureTest {
    @Test fun aStoppedReplyIsRecordedAsStoppedWhateverElseFailed() {
        val engine = IllegalStateException("共享 Runtime 执行中断（IsolateTerminatedException），已停止；没有自动重放操作。")
        val (reason, thrown) = replyFailure(stopped = true, error = engine)
        assertEquals("CANCELLED", reason)
        assertTrue(thrown is CancellationException)
        assertSame("the engine error stays reachable for diagnosis", engine, thrown.cause)
        val cancellation = CancellationException("stop")
        assertSame(cancellation, replyFailure(true, cancellation).second)
        for (other in listOf(SharedBudgetExhausted(), SharedTurnStopped("ROUND_LIMIT"), ModelRequestFailure("MODEL_HTTP_500", "http-response", "fixture"))) {
            val (stoppedReason, stoppedError) = replyFailure(true, other)
            assertEquals("CANCELLED", stoppedReason); assertTrue(stoppedError is CancellationException)
        }
    }

    @Test fun aReplyThatEndedOnItsOwnKeepsItsReasonAndItsError() {
        val timeout = runBlocking { try { withTimeout(1) { delay(1_000) }; null } catch (error: TimeoutCancellationException) { error } }!!
        val cases = listOf(
            SharedBudgetExhausted() to "BUDGET_EXHAUSTED", timeout to "DEADLINE_EXCEEDED", SharedTurnStopped("NO_PROGRESS") to "NO_PROGRESS",
            CancellationException("scope ended") to "CANCELLED", ModelRequestFailure("MODEL_HTTP_429", "http-response", "fixture") to "MODEL_HTTP_429",
            IllegalStateException("fixture") to "REQUEST_FAILED",
        )
        for ((error, expected) in cases) {
            val (reason, thrown) = replyFailure(stopped = false, error = error)
            assertEquals(expected, reason); assertSame(error, thrown)
        }
    }

    // What the shared retry rule is told: facts of the transport, never the wording of a message.
    @Test fun aServiceFailureIsDescribedByItsStatusAndCodes() {
        fun facts(error: ModelRequestFailure) = error.facts()?.toString()
        val quota = MeloJson.parseToJsonElement("""{"error":{"code":"insufficient_quota","type":"new_kind"}}""").jsonObject
        assertEquals("""{"kind":"http","status":503,"retryAfterMs":2000,"codes":[]}""", facts(ModelRequestFailure.http(503, retryAfter = "2")))
        assertEquals("""{"kind":"http","status":429,"codes":["insufficient_quota","new_kind"]}""",
            facts(ModelRequestFailure.http(429, diagnostic = ProviderErrorDiagnostic("parsed", named = ProviderErrorDiagnostic.named(quota)), retryAfter = "Wed, 21 Oct 2026 07:28:00 GMT")))
        assertEquals("""{"kind":"stream","codes":["insufficient_quota","new_kind"]}""", facts(ModelRequestFailure.stream(quota)))
        assertEquals("""{"kind":"stalled","codes":[]}""", facts(ModelRequestFailure.network(SocketTimeoutException(), "reading-response")))
        assertEquals("""{"kind":"network","codes":["ENOTFOUND"]}""", facts(ModelRequestFailure.network(UnknownHostException(), "connecting")))
        assertEquals("""{"kind":"network","codes":["ECONNRESET"]}""", facts(ModelRequestFailure.network(IOException("reset"), "reading-response")))
        for (final in listOf(ModelRequestFailure.network(SSLException("certificate"), "connecting"), ModelRequestFailure.invalid(), ModelRequestFailure.incomplete("length")!!)) assertNull(final.code, facts(final))
    }
}
