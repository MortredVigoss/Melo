package com.melo.android

import android.app.UiAutomation
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.device.DeviceAccess
import com.melo.android.device.DeviceActionSession
import com.melo.android.device.DeviceRun
import com.melo.android.chat.SharedChatAgent
import com.melo.android.network.ModelClient
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*
import java.util.concurrent.TimeUnit

/** Real ChatEngine, Core, native Accessibility and a separately installed link receiver. */
class MediaHandoffFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private lateinit var automation: UiAutomation
    private var before: AppData? = null
    private var services = ""
    private val serviceName = "com.melo.android/com.melo.android.device.MeloAccessibilityService"
    private val url = "https://www.bilibili.com/video/BV13U4y1s7zE/"
    private fun shell(text: String) = automation.executeShellCommand(text).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { it.readText().trim() } }
    private fun waitFor(check: () -> Boolean) { val deadline = SystemClock.elapsedRealtime() + 15_000; while (!check() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50); assertTrue("Condition not reached", check()) }
    @Before fun setup() = runBlocking {
        Assume.assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        automation = InstrumentationRegistry.getInstrumentation().getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        services = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        shell("settings put secure enabled_accessibility_services " + (services.split(':').filter(String::isNotBlank) + serviceName).distinct().joinToString(":")); shell("settings put secure accessibility_enabled 1")
        app.engine.initialize().join(); withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        withContext(Dispatchers.Main) { app.engine.dismissError(); app.deviceAgent.dismissError() }
        before = app.repository.data.value; app.repository.change { it.copy(deviceScripts = emptyList()) }
        waitFor { DeviceAccess.service != null }
        app.startActivity(Intent(app, NavigationFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        fun tap(label: String) { waitFor { automation.rootInActiveWindow?.findAccessibilityNodeInfosByText(label)?.isNotEmpty() == true }; assertTrue(automation.rootInActiveWindow.findAccessibilityNodeInfosByText(label).first().performAction(AccessibilityNodeInfo.ACTION_CLICK)) }
        tap("Saved Home"); tap("Start driving")
        waitFor { app.getSharedPreferences("navigation-fixture", 0).getBoolean("active", false) }
    }
    @After fun restore() = runBlocking {
        if (!::automation.isInitialized) return@runBlocking
        withContext(Dispatchers.Main) { app.engine.cancel(); app.deviceAgent.cancel(); app.engine.dismissError(); app.deviceAgent.dismissError() }
        withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty() || app.deviceAgent.runtime.value.running) delay(30) }
        before?.let { app.repository.change { _ -> it } }
        if (services.isBlank()) shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $services")
        Unit
    }
    private fun reply(text: String) = MockResponse().setBody(buildJsonObject { put("choices", buildJsonArray { add(buildJsonObject {
        put("finish_reason", "stop"); put("message", buildJsonObject { put("role", "assistant"); put("content", text) })
    }) }) }.toString())
    private fun review(ok: Boolean) = reply(buildJsonObject {
        put("decision", if (ok) "complete" else "partial"); put("turnKind", "task"); put("reasonType", if (ok) "fulfilled" else "unavailable"); put("reason", "Synthetic media delivery check")
        put("requirements", buildJsonArray { add(buildJsonObject { put("text", "Find and open the verified fixture video"); put("kind", "external_effect"); put("status", if (ok) "met" else "missing"); put("evidenceIds", buildJsonArray { if (ok) add("opened") }) }) })
    }.toString())
    private fun call(name: String, id: String, args: JsonObject): MockResponse {
        val function = buildJsonObject { put("name", name); put("arguments", args.toString()) }
        val tool = buildJsonObject { put("id", id); put("type", "function"); put("function", function) }
        val message = buildJsonObject { put("role", "assistant"); put("tool_calls", JsonArray(listOf(tool))) }
        val choice = buildJsonObject { put("finish_reason", "tool_calls"); put("message", message) }
        return MockResponse().setBody(buildJsonObject { put("choices", JsonArray(listOf(choice))) }.toString())
    }
    private suspend fun chat(model: MockWebServer, backend: MockWebServer): String {
        val c = Connection(name = "Media handoff fixture", endpoint = model.url("/model").toString(), model = "fixture", stream = false)
        app.repository.saveConnection(c, "fixture-key")
        app.repository.change { it.copy(settings = it.settings.copy(agentRuntime = buildJsonObject { put("search", buildJsonObject { put("backend", "http"); put("endpoint", backend.url("/search").toString()) }) })) }
        return app.repository.newChat().also { id -> app.repository.editChat(id) { it.copy(connectionId = c.id, phoneUseEnabled = true) } }
    }
    private suspend fun complete(id: String) = withTimeout(40_000) { while (app.engine.runtime.value.turns.containsKey(id)) delay(40) }
    @Test fun liveBedrockChoosesWebBeforeAContentLink() = runBlocking {
        Assume.assumeTrue("Explicit opt-in only; ordinary tests never use a live key", InstrumentationRegistry.getArguments().getString("bedrockMediaSmoke") == "true")
        val credential = app.repository.credential(BenchCredentialSetup.CREDENTIAL_ID)
        check(credential.length >= 20) { "Configure the owned Emulator's existing Bedrock credential first" }
        val connection = Connection(id = BenchCredentialSetup.CREDENTIAL_ID, name = "Bedrock media smoke", endpoint = BenchCredentialSetup.ENDPOINT, model = "us.anthropic.claude-opus-5-5", protocol = "anthropic", stream = true, contextTokens = 400000)
        val goal = "在网页搜索 B站视频 Fixture media content，然后用哔哩哔哩打开找到的具体视频。不要在 App 内搜索，不要返回导航。这是隔离测试，页面和来源都明确标记 Fixture，不是真实视频播放。"
        val runId = newId(); val session = DeviceActionSession(checkNotNull(DeviceAccess.service), "media-live-fixture", DeviceRun(goal = goal, connectionName = connection.name), {}, {})
        val started = SystemClock.elapsedRealtime()
        MockWebServer().use { backend ->
            var first = true
            backend.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse {
                if (first) { first = false; assertTrue(automation.rootInActiveWindow.findAccessibilityNodeInfosByText("Navigation active").isNotEmpty()) }
                return MockResponse().setHeader("Content-Type", "application/json").setBody("""{"results":[{"title":"Fixture media content","url":"$url","snippet":"Isolated test content by Fixture creator. The installed link receiver displays Fixture media content and this exact URL. No actual video playback."}]}""")
            } }; backend.start()
            val config = buildJsonObject { put("search", buildJsonObject { put("backend", "http"); put("endpoint", backend.url("/search").toString()) }) }
            var completed = false
            try {
                val result = withTimeout(150_000) { SharedChatAgent(app, ModelClient(true), true).reply(connection, credential,
                    listOf(Message(role = "user", content = goal)), "This is an isolated tool-transport test. Only synthetic fixture content is supplied. Use the registered tools and verify the requested visible end state.", config,
                    { "" }, true, runId, "media-live-fixture", { error("No private image attachments") }, invokePhone = { error("No child phone agent") }, onPhase = {}, onScene = {}, invokeDevice = session::execute) }
                completed = result.outcome == "completed"
                val actions = session.run.steps.map { it.action }
                val report = buildJsonObject {
                    put("outcome", result.outcome); put("model", result.model); put("durationMs", SystemClock.elapsedRealtime() - started)
                    put("searchRequests", backend.requestCount); put("actions", JsonArray(actions.map(::JsonPrimitive))); put("searchBackend", "isolated-fixture"); put("realPlayback", false)
                }
                java.io.File(app.filesDir, "media-handoff-live-result.json").writeText(report.toString())
                assertTrue(report.toString(), completed); assertTrue(backend.requestCount >= 1)
                assertTrue(actions.contains("open_link")); assertFalse(actions.any { it in setOf("open_app", "list_apps", "type_text", "submit_input", "back", "home") })
                assertEquals("tv.danmaku.bili", automation.rootInActiveWindow.packageName.toString())
                assertTrue(app.getSharedPreferences("navigation-fixture", 0).getBoolean("active", false))
            } finally { session.close(rootCompleted = completed) }
        }
    }
    @Test fun repeatedSameLinkDoesNotRedispatchAnEffect() = runBlocking {
        check(shell("pm path tv.danmaku.bili").startsWith("package:"))
        val executor = checkNotNull(DeviceAccess.service)
        executor.begin(0, false)
        try {
            val args = buildJsonObject { put("action", "open_link"); put("url", url) }
            val first = executor.execute(args); assertTrue(first.data.toString(), first.ok)
            assertEquals(true, first.data["launch_dispatched"]!!.jsonPrimitive.boolean)
            val second = executor.execute(args); assertTrue(second.data.toString(), second.ok)
            assertEquals(false, second.data["launch_dispatched"]!!.jsonPrimitive.boolean)
            assertEquals(url, second.data.text("opened_url")); assertEquals("already_foreground", second.data.text("code"))
        } finally { executor.end() }
    }
    @Test fun unverifiedLinkDoesNotAcquireDeviceLeaseOrDisturbNavigation() = runBlocking {
        MockWebServer().use { model -> MockWebServer().use { backend ->
            model.enqueue(call("phone_action", "unsourced", buildJsonObject { put("action", "open_link"); put("url", url) }))
            model.enqueue(reply("未核实具体视频来源，未操作手机。")); model.enqueue(review(false)); model.start(); backend.start()
            val id = chat(model, backend)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "在网页搜索 B站 Fixture media content，再打开具体视频，暂不返回导航")) }; complete(id)
            val state = app.repository.data.value
            assertTrue(state.deviceRuns.none { it.taskContext?.chatId == id }); assertEquals(0, backend.requestCount)
            assertTrue(state.runs.last { it.chatId == id }.sharedScene.toString().contains("MEDIA_SOURCE_UNVERIFIED"))
            assertTrue(app.getSharedPreferences("navigation-fixture", 0).getBoolean("active", false)); assertEquals(3, model.requestCount)
        } }
    }
    @Test fun searchThenPinnedAppLinkUsesOneLoopWithoutClosingNavigation() = runBlocking {
        check(shell("pm path tv.danmaku.bili").startsWith("package:")) { "Build/install android/test-fixtures/media-link on this owned Emulator first" }
        MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse {
                assertTrue(automation.rootInActiveWindow.findAccessibilityNodeInfosByText("Navigation active").isNotEmpty())
                return MockResponse().setHeader("Content-Type", "application/json").setBody("""{"results":[{"title":"Fixture media content","url":"$url","snippet":"Synthetic creator and episode 2. No real search or playback."}]}""")
            } }
            var round = 0; var lookup = 0
            model.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse {
                val body = MeloJson.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                if (body.toString().contains("You are Melo's task completion checker")) return review(true)
                val offered = body.getValue("tools").jsonArray.mapNotNull { it.jsonObject["function"]?.jsonObject?.text("name") }
                // Delegation is optional; the lead and the scoped reader both retain authorized retrieval.
                if (body.toString().contains("internal research specialist")) {
                    assertTrue("web_search" in offered); assertTrue(offered.none { it.startsWith("phone_") })
                    return if (++lookup == 1) call("web_search", "searched", buildJsonObject { put("query", "Bilibili fixture media episode 2") })
                        else reply("Fixture media content episode 2: $url")
                }
                // 2026-11-14: the skill names the phone tool the model is offered (phone_open with a url), not the canonical open_link.
                assertTrue(body.toString().contains("web-media-handoff")); assertTrue(body.toString().contains("phone_open(url="))
                assertTrue("route_task" in offered); assertTrue("web_search" in offered)
                return when (++round) {
                    1 -> call("phone_action", "forbidden-fallback", buildJsonObject { put("action", "open_app"); put("package_name", "com.android.chrome") })
                    2 -> {
                        assertTrue(body.toString().contains("MEDIA_LINK_REQUIRED"))
                        call("route_task", "routed", buildJsonObject { put("role", "research"); put("task", "Find the Bilibili video Fixture media content episode 2"); put("scope", "step"); put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Isolate the source-reading context for this fixture task.") }) })
                    }
                    3 -> call("phone_action", "opened", buildJsonObject { put("action", "open_link"); put("url", url) })
                    4 -> {
                        val tool = body["messages"]!!.jsonArray.map { it.jsonObject }.last { it.text("role") == "tool" }
                        val screen = ModelScreen.parse(tool.text("content"))
                        assertEquals(url, screen.text("opened_url")); assertEquals("tv.danmaku.bili", screen.text("package_name"))
                        call("phone_action", "finished", buildJsonObject { put("action", "finish"); put("outcome", "achieved"); put("summary", "Fixture media content opened; playback unverified"); put("screen_id", screen.text("screen_id")); put("expected_package", "tv.danmaku.bili"); put("visible_text", "Fixture media content") })
                    }
                    else -> reply("已打开 Fixture media content；未验证播放，也未返回导航。")
                }
            } }
            model.start(); backend.start(); val id = chat(model, backend)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "在网页搜索 B站 Fixture media content 第2集，再打开具体视频，不要在 App 内搜索，暂不返回导航")) }; complete(id)
            val state = app.repository.data.value; val run = state.deviceRuns.single { it.taskContext?.chatId == id }
            assertEquals(listOf("open_link", "finish"), run.steps.map { it.action }); assertEquals("achieved", run.status); assertEquals(0, run.modelRequests)
            // Five lead rounds, two of the research member, one completion check.
            assertEquals(1, backend.requestCount); assertEquals(8, model.requestCount)
            assertEquals("completed", state.runs.last { it.chatId == id }.status)
            assertEquals("tv.danmaku.bili", automation.rootInActiveWindow.packageName.toString())
            val nav = app.getSharedPreferences("navigation-fixture", 0); assertTrue(nav.getBoolean("active", false)); assertEquals(0, nav.getInt("unexpected", -1))
            assertTrue(state.deviceScripts.none { it.sourceRunId == run.id })
        } }
    }
}
