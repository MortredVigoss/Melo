package com.melo.android

import android.app.NotificationManager
import android.app.UiAutomation
import android.content.Intent
import android.graphics.Rect
import android.os.Build
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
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

/**
 * What the user sees of a phone task over another app (2026-11-15, after dsh-Go's control overlay): the
 * capsule, its pause, the card that takes what the user types, the card that asks before a sensitive tap,
 * and the notice after a reply that ended in another app. Real Accessibility service, real overlay windows;
 * the "person" is input injected by the instrumentation, which is what a finger is to the overlay.
 */
class PhoneOverlayFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private lateinit var automation: UiAutomation
    private var enabledBefore = ""
    private var before: AppData? = null
    private val serviceName = "com.melo.android/com.melo.android.device.MeloAccessibilityService"
    private fun shell(command: String): String = automation.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { reader -> reader.readText().trim() } }
    private fun waitFor(check: () -> Boolean) { val end = SystemClock.elapsedRealtime() + 15_000; while (!check() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(100); assertTrue("Condition not reached", check()) }

    @Before fun setup() {
        assumeTrue("Device fixture tests only run on Emulator", Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        automation = instrumentation.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        automation.serviceInfo = automation.serviceInfo.apply { flags = flags or android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS }
        enabledBefore = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        shell("settings put secure enabled_accessibility_services " + (enabledBefore.split(':').filter(String::isNotBlank) + serviceName).distinct().joinToString(":"))
        shell("settings put secure accessibility_enabled 1")
        // The reply notification is posted only where the user allowed notifications.
        shell("pm grant com.melo.android android.permission.POST_NOTIFICATIONS")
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
            withContext(Dispatchers.Main) { app.engine.cancel(); app.deviceAgent.cancel(); app.engine.dismissError(); app.deviceAgent.dismissError(); DeviceAccess.service?.end() }
            withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty() || app.deviceAgent.runtime.value.running) delay(40) }
            before?.let { snapshot -> app.repository.change { snapshot } }
        }
        app.getSystemService(NotificationManager::class.java).cancelAll()
        if (enabledBefore.isBlank()) shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $enabledBefore")
        if (serviceName !in enabledBefore.split(':')) waitFor { DeviceAccess.service == null }
    }

    private fun overlay(text: String): AccessibilityNodeInfo? = automation.windows.filter { it.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY }
        .firstNotNullOfOrNull { window -> window.root?.findAccessibilityNodeInfosByText(text)?.firstOrNull { it.text?.toString() == text || it.text?.toString()?.startsWith(text) == true } }
    private fun dump(): String = automation.windows.joinToString(" | ") { window ->
        val texts = mutableListOf<String>()
        fun walk(node: AccessibilityNodeInfo?, depth: Int) { if (node == null || depth > 8) return; node.text?.let { texts += it.toString() }; for (i in 0 until node.childCount) walk(node.getChild(i), depth + 1) }
        walk(window.root, 0); "type=${window.type} ${window.title}: ${texts.take(8)}"
    }
    private suspend fun awaitOverlay(text: String): AccessibilityNodeInfo {
        var found: AccessibilityNodeInfo? = null
        val end = SystemClock.elapsedRealtime() + 15_000
        while (found == null && SystemClock.elapsedRealtime() < end) { found = overlay(text); if (found == null) delay(100) }
        return found ?: error("No overlay text \"$text\" in: " + dump())
    }
    /** A finger on the element: down and up through the instrumentation. */
    private fun press(node: AccessibilityNodeInfo) {
        val box = Rect().also(node::getBoundsInScreen); val x = box.exactCenterX(); val y = box.exactCenterY(); val down = SystemClock.uptimeMillis()
        for ((action, at) in listOf(MotionEvent.ACTION_DOWN to down, MotionEvent.ACTION_UP to down + 60)) {
            val event = MotionEvent.obtain(down, at, action, x, y, 0).apply { source = InputDevice.SOURCE_TOUCHSCREEN }
            assertTrue(automation.injectInputEvent(event, true)); event.recycle()
        }
    }
    /** The capsule resizes when its text changes: wait for the layout to settle, then find the element again and press it. */
    private suspend fun pressOverlay(text: String) { awaitOverlay(text); delay(700); press(awaitOverlay(text)) }
    private fun args(action: String, vararg fields: Pair<String, Any>) = buildJsonObject { put("action", action); fields.forEach { (key, value) -> when (value) { is Int -> put(key, value); is Boolean -> put(key, value); else -> put(key, value.toString()) } } }
    private fun call(id: String, name: String, arguments: JsonObject) = MockResponse().setBody(buildJsonObject {
        put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "tool_calls"); put("message", buildJsonObject {
            put("role", "assistant"); put("content", JsonNull); put("tool_calls", buildJsonArray { add(buildJsonObject {
                put("id", id); put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", arguments.toString()) })
            }) })
        }) }) })
    }.toString())
    private fun tools(vararg fields: Pair<String, Any>) = buildJsonObject { fields.forEach { (key, value) -> when (value) { is Int -> put(key, value); is Boolean -> put(key, value); else -> put(key, value.toString()) } } }

    @Test fun theCapsulePausesTheTaskAndWhatTheUserTypesReachesTheModelOnce() = runBlocking<Unit> {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val first = service.execute(args("observe"))
        assertTrue(first.ok); assertTrue(awaitOverlay("Melo 正在").text.toString().contains("看屏幕"))
        val backgroundStep = com.melo.android.device.background.BackgroundStepText.describe(args("tap"), buildJsonObject { put("text", "搜索") })
        withContext(Dispatchers.Main) { assertTrue(service.prepareBackgroundStep(backgroundStep)) }
        assertEquals("Melo 正在后台点击「搜索」", awaitOverlay("Melo 正在后台点击「搜索」").text.toString())
        withContext(Dispatchers.Main) { service.noteBackgroundStep(backgroundStep) }
        // Paused: the next step waits until the user goes on.
        pressOverlay("暂停"); awaitOverlay("继续")
        val waiting = async { service.execute(args("observe")) }
        delay(1500); assertFalse("a paused task must not act", waiting.isCompleted)
        pressOverlay("继续")
        assertTrue(withTimeout(10_000) { waiting.await() }.ok)
        // Typed on the card: it comes with the next result, before the receipt, and only once.
        pressOverlay("Melo 正在")
        assertNotNull(awaitOverlay("· 后台点击「搜索」"))
        val field = awaitOverlay("告诉 Melo…")
        assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, android.os.Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "先别点发送") }))
        pressOverlay("发送")
        val next = service.execute(args("observe"))
        assertEquals(listOf("先别点发送"), next.data["user_said"]!!.jsonArray.map { it.jsonPrimitive.content })
        val text = DeviceModelText.render(next.data)
        assertTrue(text, text.startsWith("The user just told you on the phone")); assertTrue(text.contains("«先别点发送»"))
        assertEquals(next.data.text("screen_id"), DeviceModelText.receipt(text)!!.text("screen_id"))
        assertNull(service.execute(args("observe")).data["user_said"])
        // Stop on the capsule ends the work of Melo, as the old stop button did.
        withContext(Dispatchers.Main) { service.end() }
        assertNull(overlay("暂停"))
    }

    @CoreFlow @Test fun aSensitiveTapIsAskedOnACardOverTheAppAndOnlyAFingerCanAnswer() = runBlocking<Unit> {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val body = MeloJson.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                    if (PhoneLoopFixture.isReview(body)) return PhoneLoopFixture.review(true, "c2")
                    val results = body.getValue("messages").jsonArray.map { it.jsonObject }.filter { it.text("role") == "tool" }
                    if (results.size >= 3) return PhoneLoopFixture.answer("已发送")
                    val content = results.lastOrNull()?.text("content") ?: return call("c1", "phone_screen", tools())
                    val screen = ModelScreen.parse(content)
                    fun number(text: String) = screen.getValue("nodes").jsonArray.map { it.jsonObject }.first { it.text("text") == text }.text("node_id").removePrefix("n").toInt()
                    return when (results.size) {
                        1 -> call("c2", "phone_tap", tools("screen" to screen.text("screen_id"), "id" to number("Send now")))
                        else -> call("c3", "phone_finish", tools("outcome" to "achieved", "summary" to "已发送", "screen" to screen.text("screen_id"), "visible_text" to "Sent"))
                    }
                }
            }; server.start()
            val connection = Connection(name = "Overlay fixture", endpoint = server.url("/v1/chat/completions").toString(), model = "device-fixture")
            app.repository.saveConnection(connection, "device-fixture-key")
            app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }
            val goal = "点发送 ${newId().take(8)}"
            withContext(Dispatchers.Main) { assertTrue(app.deviceAgent.start(goal, 0, false, forceProbe = true)) }
            val allow = awaitOverlay("允许")
            assertNotNull(overlay("拒绝")); assertNotNull(overlay("停止")); assertTrue(overlay("Melo 需要你确认") != null)
            // Another accessibility service clicking it, or a tap in its first 600 ms, answers nothing.
            assertFalse(allow.performAction(AccessibilityNodeInfo.ACTION_CLICK))
            delay(800)
            assertNotNull("the card is still waiting", overlay("允许"))
            press(overlay("允许")!!)
            val run = withTimeout(20_000) { var found: DeviceRun? = null; while (found == null) { found = app.repository.data.value.deviceRuns.firstOrNull { it.goal == goal && it.status != "running" }; delay(100) }; found }
            assertEquals("error=${run.error}; steps=${run.steps}", "achieved", run.status)
            assertNull(overlay("允许"))
        }
    }

    @Test fun aReplyThatEndsInAnotherAppIsShownThereAndMeloIsNotBroughtBack() = runBlocking<Unit> {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val wire = request.body.clone().readUtf8()
                    if (wire.contains("You are Melo's task completion checker")) return MockResponse().setBody("""{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"{\"decision\":\"complete\",\"turnKind\":\"task\",\"reasonType\":\"fulfilled\",\"reason\":\"fixture\",\"requirements\":[{\"text\":\"open\",\"kind\":\"external_effect\",\"status\":\"met\",\"evidenceIds\":[\"c2\"]}]}"}}]}""")
                    val body = MeloJson.parseToJsonElement(wire).jsonObject
                    val results = body.getValue("messages").jsonArray.map { it.jsonObject }.filter { it.text("role") == "tool" }
                    return when (results.size) {
                        0 -> call("c1", "phone_intent", tools("kind" to "settings", "page" to "home"))
                        1 -> {
                            val screen = ModelScreen.parse(results.last().text("content"))
                            val shown = screen.getValue("nodes").jsonArray.map { it.jsonObject.text("text") }.first { it.length >= 3 }
                            call("c2", "phone_finish", tools("outcome" to "achieved", "summary" to "已打开设置", "screen" to screen.text("screen_id"), "expected_package" to "com.android.settings", "visible_text" to shown))
                        }
                        else -> MockResponse().setBody("""{"model":"fixture","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"**设置**已经打开。","tool_calls":null}}]}""")
                    }
                }
            }; server.start()
            val connection = Connection(name = "Notice fixture", endpoint = server.url("/chat").toString(), model = "fixture-model", stream = false)
            app.repository.saveConnection(connection, "local-fixture-key")
            val chatId = app.repository.newChat().also { id -> app.repository.editChat(id) { it.copy(connectionId = connection.id, phoneUseEnabled = true) } }
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(chatId, "打开设置")) }
            withTimeout(30_000) { while (app.engine.runtime.value.turns.containsKey(chatId)) delay(50) }
            assertEquals("completed", app.repository.data.value.runs.last { it.chatId == chatId }.status)
            // Settings stays in front: Melo was not brought back.
            assertFalse(app.visible)
            assertEquals("com.android.settings", automation.rootInActiveWindow?.packageName?.toString())
            // The reply is shown where the user is, without its Markdown, and kept as a notification that opens the chat.
            assertTrue(awaitOverlay("Melo · 完成") != null); assertNotNull(overlay("设置已经打开。"))
            // The system lists a notification a moment after notify() has returned.
            waitFor { app.getSystemService(NotificationManager::class.java).activeNotifications.any { it.tag == "phone-result:$chatId" } }
            val posted = app.getSystemService(NotificationManager::class.java).activeNotifications.single { it.tag == "phone-result:$chatId" }
            assertEquals("Melo · 完成", posted.notification.extras.getString(android.app.Notification.EXTRA_TITLE))
            assertEquals(android.app.Notification.VISIBILITY_PRIVATE, posted.notification.visibility)
            shell("input keyevent KEYCODE_HOME")
        }
    }
}
