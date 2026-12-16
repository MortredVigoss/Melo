package com.melo.android

import android.app.UiAutomation
import android.content.Intent
import android.graphics.Bitmap
import android.os.*
import android.view.*
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.pet.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.CopyOnWriteArrayList

/** Owned Emulator only: real overlay/touches/voice Activity, injected speech, real ChatEngine and native Tools. */
class PetVoiceImageFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private lateinit var ui: UiAutomation
    private var before: AppData? = null
    private var prefs: PetSettings? = null
    private var services = ""
    private var previousSizeOverride: String? = null
    private val images = mutableListOf<String>()
    private val inputs = CopyOnWriteArrayList<ControlledSpeech>()
    private val state get() = PetOverlayService.state.value
    private fun shell(command: String) = ui.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { it.readText().trim() } }
    private fun waitFor(message: String, timeout: Long = 20_000, check: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + timeout
        while (!check() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(50)
        if (!check()) ui.takeScreenshot()?.let { bitmap -> java.io.File(app.filesDir, "pet-test-failure.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }; bitmap.recycle() }
        assertTrue("$message · $state", check())
    }
    private class ControlledSpeech : PetSpeechInput {
        lateinit var listener: PetSpeechListener
        override fun start(language: String, listener: PetSpeechListener) { this.listener = listener; listener.onReady() }
        var stops = 0
        override fun stop() { stops++ }
        override fun cancel() {}
        // Keep the old callback deliberately: the host, not a cooperative recognizer, must reject it.
        override fun destroy() {}
    }
    private fun image(color: Int, w: Int = 24, h: Int = 32): ByteArray {
        val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888); bitmap.eraseColor(color)
        return ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it); bitmap.recycle() }.toByteArray()
    }
    private fun import(bytes: ByteArray): String = PetImageStore(app).importImage(ByteArrayInputStream(bytes)).also { images += it }
    @Before fun setup() = runBlocking {
        Assume.assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        ui = InstrumentationRegistry.getInstrumentation().getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        shell("appops set ${app.packageName} SYSTEM_ALERT_WINDOW allow")
        shell("pm grant ${app.packageName} android.permission.RECORD_AUDIO")
        if (Build.VERSION.SDK_INT >= 33) shell("pm grant ${app.packageName} android.permission.POST_NOTIFICATIONS")
        ui.serviceInfo = ui.serviceInfo.apply { flags = flags or android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or android.accessibilityservice.AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS }
        services = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        shell("settings put secure enabled_accessibility_services " + (services.split(':').filter(String::isNotBlank) + "com.melo.android/com.melo.android.device.MeloAccessibilityService").distinct().joinToString(":"))
        waitFor("native service bound") { com.melo.android.device.DeviceAccess.service != null }
        app.engine.initialize().join(); withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        before = app.repository.data.value; prefs = app.petPreferences.value
        app.repository.change { AppData(settings = Settings()) }
        app.petPreferences.update { it.copy(enabled = true, customImage = import(image(0xff628af0.toInt())), imageSizeDp = 80, chatId = "", autoActions = false, speakReplies = false, anchorX = -1, anchorY = -1, staticDisplay = false) }
        PetOverlayService.speechInputFactory = { ControlledSpeech().also { inputs += it } }
        app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.start(app) }
        waitFor("static pet visible", 40_000) { state.attached && state.skin == "custom" && state.playing }
    }
    @After fun cleanup() = runBlocking {
        if (!::ui.isInitialized) return@runBlocking
        withContext(Dispatchers.Main) { app.engine.cancel(); PetOverlayService.stop(app) }
        waitFor("overlay removed") { !state.attached }
        PetOverlayService.speechInputFactory = null
        shell("am force-stop com.android.settings")
        restoreDisplaySize()
        withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty()) delay(50) }
        before?.let { original -> app.repository.change { original } }
        prefs?.let { original -> app.petPreferences.update { original } }
        images.forEach { PetImageStore(app).delete(it) }
        if (services.isBlank()) shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $services")
    }
    private fun finger(action: Int, x: Float, y: Float, down: Long) {
        val props = MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_FINGER }
        val coords = MotionEvent.PointerCoords()
        coords.x = x; coords.y = y; coords.pressure = 1f; coords.size = 1f
        val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, 1, arrayOf(props), arrayOf(coords), 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
        assertEquals(x, event.rawX, 0.01f); assertEquals(y, event.rawY, 0.01f)
        // Do not insert the system window-transition barrier between DOWN/UP.
        // Its wait stretches a 35ms finger tap into a long press on the Emulator.
        val send = UiAutomation::class.java.getMethod("injectInputEvent", android.view.InputEvent::class.java, Boolean::class.javaPrimitiveType, Boolean::class.javaPrimitiveType)
        assertTrue(send.invoke(ui, event, false, false) as Boolean); event.recycle()
    }
    private fun doubleTap() {
        SystemClock.sleep(350) // Separate successive double-tap gestures, not a three/four-tap stream.
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        val body = state.body; val x = body.exactCenterX(); val y = body.exactCenterY()
        repeat(2) { val down = SystemClock.uptimeMillis(); finger(MotionEvent.ACTION_DOWN, x, y, down); SystemClock.sleep(35); finger(MotionEvent.ACTION_UP, x, y, down); SystemClock.sleep(65) }
    }
    private fun tapPet() {
        SystemClock.sleep(350) // A separate tap, not the third touch of the preceding double tap.
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        val body = state.body; val down = SystemClock.uptimeMillis()
        finger(MotionEvent.ACTION_DOWN, body.exactCenterX(), body.exactCenterY(), down)
        SystemClock.sleep(35); finger(MotionEvent.ACTION_UP, body.exactCenterX(), body.exactCenterY(), down)
    }
    private fun longPressPet() {
        InstrumentationRegistry.getInstrumentation().waitForIdleSync(); SystemClock.sleep(350)
        val body = state.body; val x = body.exactCenterX(); val y = body.exactCenterY(); val down = SystemClock.uptimeMillis()
        finger(MotionEvent.ACTION_DOWN, x, y, down)
        try { repeat(15) { SystemClock.sleep(60); finger(MotionEvent.ACTION_MOVE, x, y, down) } }
        finally { finger(MotionEvent.ACTION_UP, x, y, down) }
        waitFor("pet menu") { state.menu }
    }
    private fun findText(text: String): AccessibilityNodeInfo? {
        val queue = java.util.ArrayDeque<AccessibilityNodeInfo>()
        ui.windows.sortedByDescending { it.isFocused }.mapNotNull { it.root }.forEach { queue.add(it) }
        while (queue.isNotEmpty()) {
            val node = queue.removeFirst()
            if (node.text?.toString() == text || node.contentDescription?.toString() == text) return node
            for (i in 0 until node.childCount) node.getChild(i)?.let(queue::addLast)
        }
        return null
    }
    private fun click(text: String) {
        waitFor("visible $text") { findText(text) != null }
        var node = findText(text)
        while (node != null && !node.isClickable) node = node.parent
        assertTrue("click $text", node?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true)
    }
    @Test fun cancelledRecognitionAndDuplicateLateResultsDoNotSendATurn() {
        doubleTap(); waitFor("one recognizer") { inputs.size == 1 && state.microphone }
        assertNull("no voice panel", findText("桌宠语音指令"))
        assertNotNull("original app still exposed", findText("Target button"))
        val old = inputs[0]
        doubleTap(); waitFor("microphone released") { !state.microphone }
        old.listener.onResult("This result arrived after cancellation")
        SystemClock.sleep(300)
        assertTrue(app.repository.data.value.runs.isEmpty())
        assertTrue(app.repository.data.value.chats.isEmpty())
        doubleTap(); waitFor("fresh recognizer") { inputs.size == 2 && state.microphone }
        old.listener.onError("Old error must not interrupt current recording")
        SystemClock.sleep(200); assertTrue(state.microphone)
        inputs[1].listener.onError("Fixture recognition failed")
        waitFor("recognition failure releases microphone") { !state.microphone }
        assertTrue(app.repository.data.value.runs.isEmpty())
        doubleTap(); waitFor("retry opens a fresh session") { inputs.size == 3 && state.microphone }
        doubleTap()
    }
    @Test fun builtInStaticDisplayDestroysPlayerAndKeepsTheExistingVoiceGestures() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            app.petPreferences.update { it.copy(skin = "duck", customImage = "", staticDisplay = true) }
        }
        waitFor("built-in static frame without a player", 30_000) { state.staticDisplay && state.skin == "duck" && state.clip == "static" && !state.playerAllocated }
        assertNotNull("original app remains visible", findText("Target button"))
        val body = state.body; assertTrue(body.width() > 0 && body.height() > 0)
        doubleTap(); waitFor("same voice recognizer in static mode") { inputs.size == 1 && state.microphone }
        assertFalse(state.playerAllocated)
        tapPet(); waitFor("same single-tap finish") { inputs[0].stops == 1 }
        doubleTap(); waitFor("same cancel without a model turn") { !state.microphone }
        inputs[0].listener.onResult("late result must not send")
        SystemClock.sleep(250); assertTrue(app.repository.data.value.runs.isEmpty())
        InstrumentationRegistry.getInstrumentation().runOnMainSync { app.petPreferences.update { it.copy(staticDisplay = false) } }
        waitFor("animation player restored", 30_000) { state.playerAllocated && !state.staticDisplay && state.playing && state.clip != "static" }
        assertEquals("duck", app.petPreferences.value.skin)
    }
    @Test fun staticColdStartAndEveryBuiltInSkinHaveStablePixelsWithoutAPlayer() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.stop(app) }
        waitFor("previous overlay stopped") { !state.attached }
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            app.petPreferences.update { it.copy(skin = "duck", customImage = "", staticDisplay = true) }
            PetOverlayService.start(app)
        }
        for (skin in listOf("duck", "winter", "fish")) {
            InstrumentationRegistry.getInstrumentation().runOnMainSync { app.petPreferences.update { it.copy(skin = skin) } }
            waitFor("$skin static without WebView", 30_000) { state.attached && state.skin == skin && state.staticDisplay && state.clip == "static" && !state.playerAllocated }
            fun frame(): String? {
                var value: String? = null
                InstrumentationRegistry.getInstrumentation().runOnMainSync { value = PetOverlayService.staticFrameHash() }
                return value
            }
            val beforeFrame = frame(); assertNotNull("$skin actually has a displayed image", beforeFrame)
            SystemClock.sleep(1200)
            assertEquals("$skin should not animate", beforeFrame, frame())
            assertFalse(state.playerAllocated); assertTrue(app.repository.data.value.runs.isEmpty()); assertTrue(inputs.isEmpty())
            assertTrue(PetPreferences(app).value.staticDisplay)
        }
    }
    @Test fun singleTapEndsCaptureAndDoubleTapCancelsWithoutOpeningAPanel() {
        doubleTap(); waitFor("recording ready") { inputs.size == 1 && state.bubble == "我在听…" }
        assertNull("no recording dialog", findText("桌宠语音指令"))
        assertNotNull("fixture remains visible", findText("Target button"))
        tapPet(); waitFor("single tap calls stopListening") { inputs[0].stops == 1 && state.bubble == "正在识别…" }
        assertTrue("wait for the final recognition, not partial text", app.repository.data.value.runs.isEmpty())
        assertTrue(state.microphone)
        doubleTap(); waitFor("double tap cancels awaiting recognition") { !state.microphone }
        inputs[0].listener.onResult("A late result after cancel must not send")
        SystemClock.sleep(300); assertTrue(app.repository.data.value.runs.isEmpty())
    }
    private fun reply(text: String) = MockResponse().setBody(buildJsonObject {
        put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "stop"); put("message", buildJsonObject { put("role", "assistant"); put("content", text) }) }) })
    }.toString())
    private fun call(id: String, name: String, args: JsonObject) = MockResponse().setBody(buildJsonObject {
        put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "tool_calls"); put("message", buildJsonObject { put("role", "assistant"); put("tool_calls", buildJsonArray { add(buildJsonObject {
            put("id", id); put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", args.toString()) })
        }) }) }) }) })
    }.toString())
    @Test fun voiceOpensSettingsThroughRegisteredToolsAndNextCommandCanReplayTheCache() = runBlocking {
        MockWebServer().use { server ->
            val round = java.util.concurrent.atomic.AtomicInteger(); val workflow = java.util.concurrent.atomic.AtomicReference<JsonObject?>(null)
            server.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse {
                val body = MeloJson.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                if (body.toString().contains("You are Melo's task completion checker")) return reply("""{"decision":"complete","turnKind":"task","reasonType":"fulfilled","reason":"Settings visibly opened","requirements":[{"text":"Open Android Settings","kind":"external_effect","status":"met","evidenceIds":["opened"]}]}""")
                assertTrue(body.getValue("tools").jsonArray.any { it.jsonObject["function"]?.jsonObject?.text("name") == "phone_tap" })
                return when (round.incrementAndGet()) {
                    1 -> if (workflow.get() == null) call("opened", "phone_action", buildJsonObject { put("action", "open_app"); put("package_name", "com.android.settings") })
                         else call("opened", "phone_workflow", workflow.get()!!)
                    2 -> if (workflow.get() != null) reply("Android Settings has been opened.") else {
                        val tool = body["messages"]!!.jsonArray.map { it.jsonObject }.last { it.text("role") == "tool" }
                        val screen = ModelScreen.parse(tool.text("content"))
                        assertEquals("com.android.settings", screen.text("package_name"))
                        call("finished", "phone_action", buildJsonObject { put("action", "finish"); put("outcome", "achieved"); put("screen_id", screen.text("screen_id")); put("expected_package", "com.android.settings"); put("summary", "Settings opened") })
                    }
                    else -> reply("Android Settings has been opened.")
                }
            } }
            server.start()
            val connection = Connection(id = "pet-voice-fixture", name = "Pet local model", endpoint = server.url("/model").toString(), model = "fixture", stream = false)
            app.repository.saveConnection(connection, "fixture-key")
            app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }
            doubleTap(); waitFor("recording") { inputs.size == 1 && state.microphone }
            tapPet(); waitFor("manual finish") { inputs[0].stops == 1 }
            inputs[0].listener.onResult("Open Android Settings")
            inputs[0].listener.onResult("Open Android Settings")
            waitFor("native settings and delivered reply", 60_000) { state.reply.contains("Settings") && app.repository.data.value.runs.lastOrNull()?.status == "completed" }
            assertFalse(state.microphone)
            assertEquals("com.android.settings", ui.rootInActiveWindow.packageName.toString())
            assertEquals(1, app.repository.data.value.runs.size)
            val first = app.repository.data.value.deviceRuns.single()
            assertEquals(listOf("open_app", "finish"), first.steps.map { it.action }); assertEquals(0, first.modelRequests)
            val cached = app.repository.data.value.deviceScripts.single { it.sourceRunId == first.id && it.cacheKind == "action" }
            workflow.set(buildJsonObject { put("workflow_id", "script.${cached.id}"); put("revision", cached.revision); put("parameters", buildJsonObject {}) }); round.set(0)
            waitFor("first task fully settled") { !PetOverlayService.taskActive() }
            // Settings may hide third-party overlays. Restore the same ordinary
            // fixture foreground as the first command before invoking the pet again.
            app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            waitFor("original fixture foreground") { findText("Target button") != null }
            doubleTap(); waitFor("second recording") { inputs.size == 2 && state.microphone }
            tapPet(); waitFor("second manual finish") { inputs[1].stops == 1 }
            inputs[1].listener.onResult("Open Android Settings again")
            waitFor("second voice turn complete", 60_000) { app.repository.data.value.runs.size == 2 && app.repository.data.value.runs.last().status == "completed" && !PetOverlayService.taskActive() }
            val second = app.repository.data.value.deviceRuns.last()
            assertEquals("achieved", second.status); assertEquals(cached.id, second.scriptId)
            assertEquals(0, second.modelRequests)
            assertEquals(4, app.repository.data.value.chats.single().messages.size)
            assertEquals("com.android.settings", ui.rootInActiveWindow.packageName.toString())
        }
    }
    @Test fun stoppingAnExecutingVoiceTurnAllowsAnotherRecording() = runBlocking {
        MockWebServer().use { server ->
            val requested = java.util.concurrent.CountDownLatch(1)
            val release = java.util.concurrent.CountDownLatch(1)
            server.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse {
                requested.countDown(); release.await(20, java.util.concurrent.TimeUnit.SECONDS)
                return reply("This delayed fixture response must not restart a cancelled turn.")
            } }
            server.start()
            val connection = Connection(id = "pet-cancel-fixture", name = "Pet cancel fixture", endpoint = server.url("/model").toString(), model = "fixture", stream = false)
            app.repository.saveConnection(connection, "fixture-key"); app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }
            try {
                doubleTap(); waitFor("recording") { inputs.size == 1 && state.microphone }
                tapPet(); waitFor("manual finish before model") { inputs[0].stops == 1 }
                inputs[0].listener.onResult("Wait for the model response")
                waitFor("model request is in flight") { requested.count == 0L && PetOverlayService.taskActive() }
                longPressPet(); click("停止当前任务")
                waitFor("cancelled turn") { app.repository.data.value.runs.singleOrNull()?.status == "cancelled" && !PetOverlayService.taskActive() }
                doubleTap(); waitFor("new recorder after stop") { inputs.size == 2 && state.microphone }
                doubleTap()
                assertEquals(1, app.repository.data.value.runs.size)
                assertTrue(app.repository.data.value.deviceRuns.isEmpty())
            } finally { release.countDown() }
        }
    }
    @Test fun providerSegmentsAccumulateUntilManualSendAndOldCallbacksAreIgnored() = runBlocking {
        val connection = Connection(id = "pet-continuous-fixture", name = "Local speech fixture", model = "local-fixture", protocol = "fixture")
        app.repository.saveConnection(connection, null)
        app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }
        doubleTap(); waitFor("first segment ready") { inputs.size == 1 && state.microphone && state.bubble == "我在听…" }
        inputs[0].listener.onPartial("解释一下")
        inputs[0].listener.onSpeechEnd()
        inputs[0].listener.onResult("解释一下 B站")
        waitFor("provider final starts another segment without sending") { inputs.size == 2 && state.transcript == "解释一下 B站" }
        assertTrue(app.repository.data.value.runs.isEmpty()); assertTrue(state.microphone)
        inputs[0].listener.onResult("旧结果不能重复提交")
        inputs[0].listener.onError("旧错误不能停止当前识别")
        inputs[1].listener.onPartial("和 YouTube 的区别")
        waitFor("both parts visible") { state.transcript == "解释一下 B站 和 YouTube 的区别" }
        inputs[1].listener.onRecognitionError(android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT, "Provider ended a silent segment")
        waitFor("a provider timeout preserves draft and resumes") { inputs.size == 3 && state.microphone }
        assertTrue(app.repository.data.value.runs.isEmpty())
        // Real wall-clock regression for the old 30s absolute cutoff.
        repeat(8) { inputs[2].listener.onSpeechActivity(); SystemClock.sleep(4000) }
        assertTrue("ongoing speech must survive the former 30s limit", state.microphone)
        assertTrue(app.repository.data.value.runs.isEmpty())
        inputs[2].listener.onPartial("简短回答")
        tapPet(); waitFor("user ends dictation") { inputs[2].stops == 1 }
        inputs[2].listener.onResult("简短回答")
        waitFor("one whole turn delivered", 60_000) { app.repository.data.value.runs.singleOrNull()?.status == "completed" && !PetOverlayService.taskActive() }
        assertFalse(state.microphone)
        assertEquals("解释一下 B站 和 YouTube 的区别 简短回答", app.repository.data.value.chats.single().messages.first().content)
        assertEquals(3, inputs.size)
    }
    @Test fun recognitionFailurePreservesDraftUntilUserSendsIt() = runBlocking {
        val connection = Connection(id = "pet-draft-fixture", name = "Local speech fixture", model = "local-fixture", protocol = "fixture")
        app.repository.saveConnection(connection, null)
        app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }
        doubleTap(); waitFor("ready") { inputs.size == 1 && state.microphone }
        inputs[0].listener.onPartial("解释一个 Kotlin 概念")
        inputs[0].listener.onRecognitionError(android.speech.SpeechRecognizer.ERROR_NETWORK, "Fixture network unavailable")
        waitFor("draft retained after failure") { !state.microphone && state.transcript == "解释一个 Kotlin 概念" && state.bubble.contains("单击发送") }
        assertTrue(app.repository.data.value.runs.isEmpty())
        longPressPet(); click("继续录音")
        waitFor("resume the same draft") { inputs.size == 2 && state.microphone }
        inputs[0].listener.onResult("late result from failed provider")
        inputs[1].listener.onPartial("用简单例子")
        waitFor("resumed draft contains both segments") { state.transcript == "解释一个 Kotlin 概念 用简单例子" }
        tapPet(); waitFor("manual finish resumed draft") { inputs[1].stops == 1 }
        inputs[1].listener.onResult("用简单例子")
        waitFor("retained draft sent once", 60_000) { app.repository.data.value.runs.singleOrNull()?.status == "completed" }
        assertEquals("解释一个 Kotlin 概念 用简单例子", app.repository.data.value.chats.single().messages.first().content)
    }
    @Test fun imageImportEnforcesByteBoundsAndScalesLargeStaticFormats() {
        val store = PetImageStore(app)
        val oversized = object : java.io.InputStream() {
            var remaining = PetImageStore.MAX_BYTES + 1
            override fun read(): Int = if (remaining-- > 0) 0 else -1
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                if (remaining <= 0) return -1
                val n = minOf(length, remaining); java.util.Arrays.fill(buffer, offset, offset + n, 0.toByte()); remaining -= n; return n
            }
        }
        assertTrue(runCatching { store.importImage(oversized) }.exceptionOrNull()?.message.orEmpty().contains("16MiB"))
        for (format in listOf(Bitmap.CompressFormat.PNG, Bitmap.CompressFormat.JPEG, Bitmap.CompressFormat.WEBP)) {
            val bitmap = Bitmap.createBitmap(1600, 800, Bitmap.Config.ARGB_8888).apply { eraseColor(0xff3366aa.toInt()) }
            val bytes = ByteArrayOutputStream().also { bitmap.compress(format, 90, it) }.toByteArray(); bitmap.recycle()
            val id = import(bytes); val decoded = store.load(id)!!
            assertEquals(1024, decoded.width); assertEquals(512, decoded.height); decoded.recycle()
        }
    }
    private fun restoreDisplaySize() {
        previousSizeOverride?.let { shell("wm size $it") }
    }
    @Test fun changingViewportKeepsTheCustomPetVisibleAndDraggable() {
        InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        val originalDisplay = state
        val original = android.graphics.Rect(originalDisplay.body)
        previousSizeOverride = Regex("Override size:\\s*(\\d+x\\d+)").find(shell("wm size"))?.groupValues?.get(1) ?: "reset"
        val compactWidth = maxOf(200, originalDisplay.viewportWidth * 3 / 4)
        val compactHeight = maxOf(200, originalDisplay.viewportHeight * 3 / 4)
        val x = original.exactCenterX(); val y = original.exactCenterY(); val down = SystemClock.uptimeMillis()
        finger(MotionEvent.ACTION_DOWN, x, y, down)
        for (i in 1..8) { SystemClock.sleep(35); finger(MotionEvent.ACTION_MOVE, x - i * 55, y - i * 45, down) }
        finger(MotionEvent.ACTION_UP, x - 440, y - 360, down)
        waitFor("drag moved the pet") { state.mode == PetMode.IDLE && state.body.top < original.top - 100 && app.petPreferences.value.anchorY == state.body.top }
        shell("wm size ${compactWidth}x${compactHeight}")
        waitFor("compact viewport reflow") { state.viewportWidth == compactWidth && state.viewportHeight == compactHeight &&
            android.graphics.Rect(0, 0, compactWidth, compactHeight).contains(state.body) }
        InstrumentationRegistry.getInstrumentation().waitForIdleSync(); SystemClock.sleep(400)
        doubleTap(); waitFor("compact viewport double tap") { inputs.size == 1 && state.microphone }; doubleTap()
        restoreDisplaySize()
        waitFor("full viewport reflow") { state.viewportWidth == originalDisplay.viewportWidth && state.viewportHeight == originalDisplay.viewportHeight &&
            android.graphics.Rect(0, 0, originalDisplay.viewportWidth, originalDisplay.viewportHeight).contains(state.body) }
        InstrumentationRegistry.getInstrumentation().waitForIdleSync(); SystemClock.sleep(400)
        doubleTap(); waitFor("outer viewport double tap") { inputs.size == 2 && state.microphone }; doubleTap()
    }
    @Test fun importedAlphaImageSurvivesPreferencesReloadAndBadImagesDoNotReplaceIt() {
        val store = PetImageStore(app)
        val selected = app.petPreferences.value.customImage
        assertEquals(selected, PetPreferences(app).value.customImage)
        val transparent = Bitmap.createBitmap(5, 7, Bitmap.Config.ARGB_8888).apply { eraseColor(0); setPixel(2, 3, 0xffff0000.toInt()) }
        val bytes = ByteArrayOutputStream().also { transparent.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray(); transparent.recycle()
        val id = import(bytes)
        val restored = store.load(id)!!; assertEquals(0, restored.getPixel(0, 0)); assertEquals(0xffff0000.toInt(), restored.getPixel(2, 3)); restored.recycle()
        assertTrue(runCatching { import(image(0)) }.isFailure)
        assertTrue(runCatching { import(byteArrayOf(1, 2, 3)) }.isFailure)
        assertNull(store.file("../../databases/melo.db"))
        assertEquals(selected, app.petPreferences.value.customImage)
        app.petPreferences.update { it.copy(customImage = id) }
        waitFor("new image displayed") { state.skin == "custom" && state.videoWidth == 5 && state.videoHeight == 7 }
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.stop(app) }
        waitFor("stopped") { !state.attached }
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.start(app) }
        waitFor("restored image") { state.attached && state.skin == "custom" && state.videoWidth == 5 }
        app.petPreferences.update { it.copy(customImage = "") }
        waitFor("restored builtin", 45_000) { state.skin != "custom" && state.playing }
        waitFor("unused private image removed") { store.file(id) == null }
    }
}
