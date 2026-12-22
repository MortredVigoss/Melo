package com.melo.android

import androidx.test.core.app.ApplicationProvider
import com.melo.android.data.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import okhttp3.mockwebserver.*
import org.junit.Assert.*
import org.junit.Test

class ReplyServiceStopTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()

    @Test fun aReplyStoppedRightAfterItStartedNeverTakesTheAppDown() = runBlocking {
        withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        val before = app.repository.data.value
        try {
            MockWebServer().use { server ->
                server.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest) = MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE) }
                server.start()
                val connection = Connection(name = "stop fixture", endpoint = server.url("/model").toString(), model = "fixture-model", stream = false)
                app.repository.saveConnection(connection, "fixture-key")
                val id = app.repository.newChat().also { id -> app.repository.editChat(id) { it.copy(connectionId = connection.id) } }
                repeat(60) { round ->
                    withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "stop $round")) }
                    withTimeout(10_000) { app.engine.runtime.first { it.turns[id]?.runId != null || id !in it.turns } }
                    delay(round % 6L)
                    withContext(Dispatchers.Main) { app.engine.cancel(id) }
                    withTimeout(10_000) { app.engine.runtime.first { id !in it.turns } }
                }
            }
            delay(1000)
        } finally { app.repository.change { before } }
        Unit
    }
}
