package com.melo.android

import android.app.UiAutomation
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*
import java.util.concurrent.atomic.AtomicInteger

/** Local model HTTP + real native media/Accessibility + production ChatEngine. Emulator only. */
class PlaybackCompletionFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private lateinit var ui: UiAutomation
    private var before: AppData? = null
    private var enabled = ""
    private fun shell(command: String) = ui.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { r -> r.readText().trim() } }
    private fun waitFor(message: String, check: () -> Boolean) { val end = SystemClock.elapsedRealtime() + 30_000; while (!check() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(50); assertTrue(message, check()) }
    @Before fun setup(): Unit = runBlocking {
        Assume.assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        ui = InstrumentationRegistry.getInstrumentation().getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        enabled = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        shell("settings put secure enabled_accessibility_services " + (enabled.split(':').filter(String::isNotBlank) + "com.melo.android/com.melo.android.device.MeloAccessibilityService").distinct().joinToString(":"))
        shell("settings put secure accessibility_enabled 1")
        if (Build.VERSION.SDK_INT >= 33) shell("pm grant com.melo.android android.permission.POST_NOTIFICATIONS")
        waitFor("Accessibility bound") { DeviceAccess.service != null }
        app.engine.initialize().join(); withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        before = app.repository.data.value; app.repository.change { AppData(settings = Settings()) }
    }
    @After fun cleanup(): Unit = runBlocking {
        if (!::ui.isInitialized) return@runBlocking
        withContext(Dispatchers.Main) { app.engine.cancel(); app.deviceAgent.cancel() }
        withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty() || app.deviceAgent.runtime.value.running) delay(50) }
        app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        before?.let { snapshot -> app.repository.change { snapshot } }
        if (enabled.isBlank()) shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $enabled")
    }
    private fun textResponse(text: String): MockResponse {
        val payload = buildJsonObject {
            put("choices", buildJsonArray { add(buildJsonObject {
                put("finish_reason", "stop")
                put("message", buildJsonObject { put("role", "assistant"); put("content", text) })
            }) })
        }
        return MockResponse().setBody(payload.toString())
    }
    private fun action(id: String, args: JsonObject): MockResponse {
        val payload = buildJsonObject {
            put("choices", buildJsonArray { add(buildJsonObject {
                put("finish_reason", "tool_calls")
                put("message", buildJsonObject {
                    put("role", "assistant")
                    put("tool_calls", buildJsonArray { add(buildJsonObject {
                        put("id", id); put("type", "function")
                        put("function", buildJsonObject { put("name", "phone_action"); put("arguments", args.toString()) })
                    }) })
                })
            }) })
        }
        return MockResponse().setBody(payload.toString())
    }
    private fun result(body: JsonObject): JsonObject = MeloJson.parseToJsonElement(body["messages"]!!.jsonArray.map { it.jsonObject }.last { it.text("role") == "tool" }.text("content")).jsonObject
    private fun finish(screen: JsonObject, text: String = "Episode 2") = buildJsonObject { put("action", "finish"); put("outcome", "achieved"); put("summary", "Episode 2 is playing."); put("screen_id", screen.text("screen_id")); put("expected_package", "com.melo.android"); put("visible_text", text) }
    private suspend fun run(server: MockWebServer, goal: String, playing: Boolean, controls: Boolean): Pair<RunRecord, DeviceRun> {
        val connection = Connection(name = "Local playback model fixture", endpoint = server.url("/chat").toString(), model = "fixture", stream = false)
        app.repository.saveConnection(connection, "fixture-key")
        val chat = app.repository.newChat("main", null)
        app.repository.editChat(chat) { it.copy(connectionId = connection.id, phoneUseEnabled = true) }
        app.startActivity(Intent(app, MediaFixtureActivity::class.java).putExtra("playing", playing).putExtra("controls", controls).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        SystemClock.sleep(700)
        withContext(Dispatchers.Main) { assertTrue(app.engine.send(chat, goal)) }
        withTimeout(40_000) { while (app.engine.runtime.value.turns.containsKey(chat) || app.deviceAgent.runtime.value.running) delay(50) }
        return app.repository.data.value.runs.single { it.chatId == chat } to app.repository.data.value.deviceRuns.single()
    }
    @Test fun nativePlayingStateCompletesWithoutAnyReviewerRequest() = runBlocking {
        MockWebServer().use { server ->
            val rounds = AtomicInteger(); val reviews = AtomicInteger()
            val failure = java.util.concurrent.atomic.AtomicReference<Throwable?>(null)
            server.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse { try {
                val b = MeloJson.parseToJsonElement(request.body.readUtf8()).jsonObject
                if (b.toString().contains("You are Melo's task completion checker")) { reviews.incrementAndGet(); return textResponse("{}") }
                return when (rounds.incrementAndGet()) {
                    1 -> action("observed", buildJsonObject { put("action", "wait"); put("duration_ms", 1500) })
                    2 -> { val s = result(b); assertEquals("playing", s["media_playback"]!!.jsonObject.text("state")); assertEquals("media_session", s["media_playback"]!!.jsonObject.text("source")); action("finished", finish(s)) }
                    3 -> textResponse("Episode 2 is playing.")
                    else -> MockResponse().setResponseCode(500)
                }
            } catch (error: Throwable) { failure.set(error); return MockResponse().setResponseCode(500).setBody("Fixture assertion failed") } } }
            server.start(); val (root, device) = run(server, "Play Episode 2", true, false)
            failure.get()?.let { throw AssertionError("Local model fixture assertion", it) }
            assertEquals("completed", root.status); assertEquals("achieved", device.status)
            assertEquals(0, reviews.get()); assertEquals(3, rounds.get()); assertEquals(0, device.modelRequests)
            assertEquals(listOf("wait", "finish"), device.steps.map { it.action })
            assertTrue(root.sharedScene!!["pipeline"]!!.jsonArray.any { it.jsonObject.text("id") == "goal-proof" })
        }
    }
    @Test fun aTitleWithoutPlaybackCannotFinishButTheSameSessionCanStartPlayback() = runBlocking {
        MockWebServer().use { server ->
            val rounds = AtomicInteger(); val reviews = AtomicInteger()
            val failure = java.util.concurrent.atomic.AtomicReference<Throwable?>(null)
            server.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse { try {
                val b = MeloJson.parseToJsonElement(request.body.readUtf8()).jsonObject
                if (b.toString().contains("You are Melo's task completion checker")) { reviews.incrementAndGet(); return textResponse("{}") }
                return when (rounds.incrementAndGet()) {
                    1 -> action("observed", buildJsonObject { put("action", "wait"); put("duration_ms", 1000) })
                    2 -> action("too-early", finish(result(b)))
                    3 -> { val s = result(b); assertEquals("playback_unverified", s.text("code")); val play = s["nodes"]!!.jsonArray.map { it.jsonObject }.first { it.text("text") == "播放" }; action("play", buildJsonObject { put("action", "tap"); put("screen_id", s.text("screen_id")); put("node_id", play.text("node_id")) }) }
                    4 -> action("finished", finish(result(b)))
                    5 -> textResponse("Episode 2 is playing.")
                    else -> MockResponse().setResponseCode(500)
                }
            } catch (error: Throwable) { failure.set(error); return MockResponse().setResponseCode(500).setBody("Fixture assertion failed") } } }
            server.start(); val (root, device) = run(server, "Play Episode 2", false, true)
            failure.get()?.let { throw AssertionError("Local model fixture assertion", it) }
            assertEquals("completed", root.status); assertEquals("achieved", device.status)
            assertEquals(0, reviews.get()); assertEquals(5, rounds.get())
            assertEquals("playback_unverified", device.steps[1].code)
            assertTrue(device.steps.any { it.action == "tap" && it.ok })
            assertFalse(device.steps.any { it.code == "DEVICE_TASK_FINISHED" })
            assertTrue(app.repository.data.value.deviceScripts.none { it.cacheKind == "task" })
        }
    }
}
