package com.melo.android

import android.app.UiAutomation
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.util.Log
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
import org.junit.Assume.assumeTrue
import java.io.File

/**
 * Opt-in (stepLatency=true): how long the host itself takes for one phone step. The scripted model answers
 * at once, so the time between two model requests is everything that is not the model: the native step,
 * the wait for the screen, the read, the Core and the journal. Also records what each request carries.
 */
class PhoneStepLatencyProbeTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private lateinit var automation: UiAutomation
    private var enabledBefore = ""
    private var before: AppData? = null
    private val serviceName = "com.melo.android/com.melo.android.device.MeloAccessibilityService"
    private fun shell(command: String): String = automation.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { reader -> reader.readText().trim() } }
    private fun waitFor(check: () -> Boolean) { val end = SystemClock.elapsedRealtime() + 15_000; while (!check() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(80); assertTrue("Condition not reached", check()) }
    @Before fun setup() {
        assumeTrue("Explicit opt-in only", InstrumentationRegistry.getArguments().getString("stepLatency") == "true")
        assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        automation = instrumentation.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        enabledBefore = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        shell("settings put secure enabled_accessibility_services " + (enabledBefore.split(':').filter(String::isNotBlank) + serviceName).distinct().joinToString(":"))
        shell("settings put secure accessibility_enabled 1")
        runBlocking {
            app.engine.initialize().join()
            withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
            withContext(Dispatchers.Main) { app.engine.dismissError(); app.deviceAgent.dismissError() }
            before = app.repository.data.value
            app.repository.change { it.copy(deviceScripts = emptyList()) }
        }
        waitFor { DeviceAccess.service != null }
        app.startActivity(Intent(app, PhoneStepsFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        SystemClock.sleep(1500)
    }
    @After fun restore() {
        if (!::automation.isInitialized) return
        runBlocking {
            withContext(Dispatchers.Main) { app.engine.cancel(); app.deviceAgent.cancel(); app.engine.dismissError(); app.deviceAgent.dismissError() }
            withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty() || app.deviceAgent.runtime.value.running) delay(40) }
            before?.let { snapshot -> app.repository.change { snapshot } }
        }
        if (enabledBefore.isBlank()) shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $enabledBefore")
        if (serviceName !in enabledBefore.split(':')) waitFor { DeviceAccess.service == null }
    }
    private fun call(name: String, id: String, args: JsonObject) = MockResponse().setBody(buildJsonObject {
        put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "tool_calls"); put("message", buildJsonObject {
            put("role", "assistant"); put("tool_calls", buildJsonArray { add(buildJsonObject {
                put("id", id); put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", args.toString()) })
            }) })
        }) }) })
    }.toString())

    /** What one screen of a real app costs in a request: the node list that was sent until 2026-11-14, and the outline sent now. */
    @Test fun charactersSentForOneScreenOfInstalledApps() = runBlocking {
        val rows = buildJsonArray {
            val service = DeviceAccess.service!!; service.begin(0, false)
            for (name in listOf("com.android.settings", "com.android.chrome", "com.google.android.apps.maps", "com.google.android.youtube", "com.google.android.dialer", "com.google.android.apps.messaging")) {
                val opened = service.execute(buildJsonObject { put("action", "open_app"); put("package_name", name) })
                if (!opened.ok) { add(buildJsonObject { put("app", name); put("error", opened.data.text("code")) }); continue }
                delay(1500)
                val at = SystemClock.elapsedRealtime()
                val screen = service.execute(buildJsonObject { put("action", "observe") })
                add(buildJsonObject {
                    put("app", name); put("observeMs", SystemClock.elapsedRealtime() - at); put("nodes", screen.data["nodes"]?.jsonArray?.size ?: 0)
                    put("nodeListChars", JsonObject(screen.data.filterKeys { it != "outline" }).toString().length); put("outlineChars", DeviceModelText.render(screen.data).length)
                    put("image", screen.jpeg != null)
                })
            }
            service.execute(buildJsonObject { put("action", "home") })
            withContext(Dispatchers.Main) { service.end() }
        }
        buildJsonObject { put("screens", rows) }.toString().chunked(3000).forEach { Log.i("MeloStepLatency", it) }
    }

    @Test fun hostTimePerPhoneStepWithAnInstantModel() = runBlocking {
        val steps = InstrumentationRegistry.getArguments().getString("steps")?.toIntOrNull() ?: 10
        val rows = java.util.concurrent.CopyOnWriteArrayList<JsonObject>()
        val failure = java.util.concurrent.atomic.AtomicReference<String?>(null)
        MockWebServer().use { server ->
            var round = 0
            var last = 0L
            var previousHead: String? = null
            var previousMessages: String? = null
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = try {
                    val now = SystemClock.elapsedRealtime()
                    val wire = request.body.clone().readUtf8()
                    val body = MeloJson.parseToJsonElement(wire).jsonObject
                    if (wire.contains("You are Melo's task completion checker")) {
                        rows += buildJsonObject { put("kind", "check"); put("sinceLastMs", now - last); put("wireChars", wire.length) }
                        last = SystemClock.elapsedRealtime()
                        MockResponse().setBody(buildJsonObject { put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "stop"); put("message", buildJsonObject {
                            put("role", "assistant"); put("content", """{"decision":"complete","turnKind":"task","reasonType":"fulfilled","reason":"probe","requirements":[{"text":"probe","kind":"external_fact","status":"met","evidenceIds":["finished"]}]}""") }) }) }) }.toString())
                    } else {
                        val messages = body["messages"]!!.jsonArray.map { it.jsonObject }
                        val tools = body["tools"]?.jsonArray.orEmpty()
                        val results = messages.filter { it.text("role") == "tool" }
                        val action = messages.lastOrNull { it["tool_calls"] is JsonArray }?.get("tool_calls")?.jsonArray?.first()?.jsonObject?.get("function")?.jsonObject?.text("name").orEmpty()
                        rows += buildJsonObject {
                            put("kind", "step"); put("round", ++round); put("after", action); put("sinceLastMs", if (last == 0L) 0 else now - last)
                            put("wireChars", wire.length); put("toolCount", tools.size); put("toolsChars", tools.toString().length)
                            put("systemChars", messages.firstOrNull { it.text("role") == "system" }?.text("content")?.length ?: 0)
                            put("resultChars", results.sumOf { it.text("content").length }); put("lastResultChars", results.lastOrNull()?.text("content")?.length ?: 0)
                            put("images", Regex("data:image/").findAll(wire).count())
                            // A provider's prompt cache only helps while each request begins with the one before it.
                            val head = tools.toString() + "\n" + messages.firstOrNull { it.text("role") == "system" }?.text("content").orEmpty()
                            val sent = JsonArray(messages).toString().dropLast(1)
                            put("sameHead", previousHead == null || previousHead == head); put("extendsPrevious", previousMessages == null || sent.startsWith(previousMessages!!))
                            previousHead = head; previousMessages = sent
                        }
                        val screen = results.lastOrNull()?.let { ModelScreen.parse(it.text("content")) }
                        fun element(text: String) = screen!!["nodes"]!!.jsonArray.map { it.jsonObject }.first { it.text("text") == text }.text("node_id").removePrefix("n").toInt()
                        val reply = when {
                            round == 1 -> call("phone_screen", "c$round", buildJsonObject {})
                            round > steps -> call("phone_finish", "finished", buildJsonObject { put("outcome", "achieved"); put("summary", "probe done"); put("screen", screen!!.text("screen_id")); put("expected_package", "com.melo.android"); put("visible_text", "Hold me") })
                            round % 3 == 2 -> call("phone_tap", "c$round", buildJsonObject { put("screen", screen!!.text("screen_id")); put("id", element("Hold me")) })
                            round % 3 == 0 -> call("phone_scroll", "c$round", buildJsonObject { put("screen", screen!!.text("screen_id")); put("direction", if (round % 2 == 0) "down" else "up") })
                            else -> call("phone_tap", "c$round", buildJsonObject { put("screen", screen!!.text("screen_id")); put("id", element("Night mode")) })
                        }
                        if (round > steps + 1) MockResponse().setBody("""{"model":"probe","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"probe done","tool_calls":null}}]}""").also { last = SystemClock.elapsedRealtime() }
                        else reply.also { last = SystemClock.elapsedRealtime() }
                    }
                } catch (error: Throwable) {
                    failure.compareAndSet(null, error.toString().take(600))
                    MockResponse().setBody("""{"model":"probe","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"probe failed","tool_calls":null}}]}""")
                }
            }
            server.start()
            val connection = Connection(name = "Step latency probe", endpoint = server.url("/chat").toString(), model = "probe", stream = false)
            app.repository.saveConnection(connection, "local-fixture-key")
            val id = app.repository.newChat().also { chat -> app.repository.editChat(chat) { it.copy(connectionId = connection.id, phoneUseEnabled = true) } }
            val started = SystemClock.elapsedRealtime()
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "在当前测试页面依次点击和滚动，完成后停下")) }
            withTimeout(120_000) { while (app.engine.runtime.value.turns.containsKey(id)) delay(40) }
            val total = SystemClock.elapsedRealtime() - started
            // The native part alone, on the same screen and with the same steps.
            val native = buildJsonArray {
                val service = DeviceAccess.service!!; service.begin(0, false)
                suspend fun timed(name: String, args: JsonObject): DeviceToolResult { val at = SystemClock.elapsedRealtime(); val result = service.execute(args); add(buildJsonObject { put("action", name); put("ms", SystemClock.elapsedRealtime() - at); put("ok", result.ok) }); return result }
                var screen = timed("observe", buildJsonObject { put("action", "observe") })
                repeat(3) {
                    val hold = ModelScreen.parse(DeviceModelText.render(screen.data))["nodes"]!!.jsonArray.map { it.jsonObject }.first { it.text("text") == "Hold me" }.text("node_id")
                    screen = timed("tap", buildJsonObject { put("action", "tap"); put("screen_id", screen.data.text("screen_id")); put("node_id", hold) })
                    screen = timed("scroll", buildJsonObject { put("action", "scroll"); put("screen_id", screen.data.text("screen_id")); put("direction", if (it % 2 == 0) "down" else "up") })
                    screen = timed("observe", buildJsonObject { put("action", "observe") })
                }
                withContext(Dispatchers.Main) { service.end() }
            }
            val report = buildJsonObject { put("steps", steps); put("totalMs", total); failure.get()?.let { put("failure", it) }; put("rows", JsonArray(rows.toList())); put("native", native) }
            File(app.filesDir, "phone-step-latency.json").writeText(report.toString())
            report.toString().chunked(3000).forEach { Log.i("MeloStepLatency", it) }
            assertNull(failure.get(), failure.get())
        }
    }
}
