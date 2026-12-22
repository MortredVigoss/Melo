package com.melo.android

import android.app.UiAutomation
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.pet.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.*
import org.junit.Assert.*

/**
 * Real overlay windows on the emulator: VP9+alpha clips decode in the WebView,
 * injected touches drive the chain, a fixture recognizer feeds the local
 * Fixture model, and the stop action removes everything. No personal device.
 */
class PetOverlayFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private lateinit var automation: UiAutomation
    private var before: AppData? = null
    private var settingsBefore: PetSettings? = null
    private val state get() = PetOverlayService.state.value
    private fun shell(command: String) = automation.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { r -> r.readText().trim() } }
    // Generous budgets: a fresh WebView renderer plus VP9 software decode can take over a minute on a loaded CI emulator.
    private fun waitFor(timeout: Long = 60_000, message: String = "Condition not reached", check: () -> Boolean) = waitUntil(timeout, { "$message · $state" }, check)
    /** A finger-shaped touch event, like the ones `adb shell input` produces. */
    private fun inject(action: Int, x: Float, y: Float, downTime: Long) {
        val properties = MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_FINGER }
        val coords = MotionEvent.PointerCoords()
        coords.x = x; coords.y = y; coords.pressure = 1f; coords.size = 1f
        val event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), action, 1, arrayOf(properties), arrayOf(coords), 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
        assertEquals(x, event.rawX, 0.01f); assertEquals(y, event.rawY, 0.01f)
        // Test-only platform overload: do not wait for window animations between
        // DOWN and UP. The public overload inserts a transition barrier that
        // can stretch a 40ms finger tap into a long press on this Emulator.
        val send = UiAutomation::class.java.getMethod("injectInputEvent", android.view.InputEvent::class.java, Boolean::class.javaPrimitiveType, Boolean::class.javaPrimitiveType)
        assertTrue(send.invoke(automation, event, false, false) as Boolean); event.recycle()
    }
    /** A stalled main thread would turn a synthetic tap into a long press (the UP is injected only after the DOWN is handled), so settle first. */
    private fun settle() { InstrumentationRegistry.getInstrumentation().waitForIdleSync() }
    private fun rawTap(x: Float, y: Float) { val down = SystemClock.uptimeMillis(); inject(MotionEvent.ACTION_DOWN, x, y, down); SystemClock.sleep(40); inject(MotionEvent.ACTION_UP, x, y, down) }
    private fun tap(x: Float, y: Float) { settle(); rawTap(x, y) }
    private fun doubleTap(x: Float, y: Float) { settle(); rawTap(x, y); SystemClock.sleep(60); rawTap(x, y) }
    /** Holds the finger still for `holdMs`, emitting the periodic MOVE samples a real touch stream carries. */
    private fun longPress(x: Float, y: Float, holdMs: Long = 900) {
        settle()
        val down = SystemClock.uptimeMillis()
        inject(MotionEvent.ACTION_DOWN, x, y, down)
        val end = down + holdMs
        while (SystemClock.uptimeMillis() < end) { SystemClock.sleep(60); inject(MotionEvent.ACTION_MOVE, x, y, down) }
        inject(MotionEvent.ACTION_UP, x, y, down)
    }
    private fun bodyCenter(): Pair<Float, Float> {
        settle(); SystemClock.sleep(400)
        return state.body.let { it.exactCenterX() to it.exactCenterY() }
    }

    private object FixtureSpeech : PetSpeechInput {
        var text = "你好，桌宠"
        @Volatile var started = 0
        private var listener: PetSpeechListener? = null
        override fun start(language: String, listener: PetSpeechListener) {
            this.listener = listener; started++; listener.onReady()
        }
        fun finish() { Handler(Looper.getMainLooper()).post { listener?.let { it.onPartial("你好"); it.onResult(text) } } }
        override fun stop() {}
        override fun cancel() { listener = null }
        override fun destroy() { listener = null }
    }

    @Before fun setup() {
        Assume.assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        shell("appops set ${app.packageName} SYSTEM_ALERT_WINDOW allow")
        shell("pm grant ${app.packageName} android.permission.RECORD_AUDIO")
        if (Build.VERSION.SDK_INT >= 33) shell("pm grant ${app.packageName} android.permission.POST_NOTIFICATIONS")
        assertTrue("overlay permission granted through appops", PetOverlayService.canDraw(app))
        runBlocking {
            app.engine.initialize().join()
            withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
            withContext(Dispatchers.Main) { app.engine.dismissError() }
            before = app.repository.data.value
            val fixture = Connection(id = "pet-fixture", name = "本地 Fixture", model = "local-fixture", protocol = "fixture")
            app.repository.saveConnection(fixture, null)
            app.repository.change { it.copy(settings = it.settings.copy(activeConnection = fixture.id)) }
        }
        settingsBefore = app.petPreferences.value
        app.petPreferences.update { it.copy(enabled = true, skin = "winter", customImage = "", sizeDp = 220, chatId = "", anchorX = -1, anchorY = -1, autoActions = false, speakReplies = true, speechLanguage = "") }
        FixtureSpeech.started = 0
        PetOverlayService.speechInputFactory = { FixtureSpeech }
        app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        waitFor(message = "fixture foreground before overlay input") { automation.rootInActiveWindow?.packageName?.toString() == app.packageName }
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.start(app) }
        waitFor(timeout = 150_000, message = "pet window attached and first clip decoding") { state.attached && state.playing }
    }

    @After fun teardown() {
        if (!::automation.isInitialized) return
        PetOverlayService.speechInputFactory = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.stop(app) }
        waitFor(message = "pet window removed") { !state.attached }
        settingsBefore?.let { saved -> app.petPreferences.update { saved } }
        runBlocking {
            withContext(Dispatchers.Main) { app.engine.cancel(); app.engine.dismissError() }
            withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty()) delay(40) }
            before?.let { snapshot -> app.repository.change { snapshot } }
        }
    }

    @Test fun clipsDecodeAndTouchesDriveTheOverlay() {
        val catalog = PetCatalog.load(app)
        assertEquals("winter", state.skin)
        assertEquals(catalog.animations.idle.first(), state.clip)
        assertEquals("VP9 clip decoded at the packaged stage width", 480, state.videoWidth); assertEquals(270, state.videoHeight)
        assertFalse("window covers only the body, not the whole stage", state.window.isEmpty)
        assertTrue("body inside the window ${state.body} ${state.window}", state.window.contains(state.body))
        assertTrue("window narrower than the full stage", state.window.width() < 220 * app.resources.displayMetrics.density * 0.8f)

        // Single tap → a click reaction clip.
        val (x, y) = bodyCenter()
        tap(x, y)
        waitFor(message = "tap plays a click reaction") { state.mode == PetMode.CLICK && state.clip in catalog.animations.clicks }
        waitFor(message = "click clip decodes") { state.playing }

        // Let the click reaction finish before sampling the next gesture target; each clip has its own body bounds.
        waitFor(message = "click reaction returns to idle") { state.mode == PetMode.IDLE && state.playing }
        settle(); SystemClock.sleep(400)

        // Drag → the window moves, the position is remembered and snapped to an edge.
        val windowBefore = android.graphics.Rect(state.window)
        val (dragX, dragY) = bodyCenter()
        settle()
        val down = SystemClock.uptimeMillis()
        inject(MotionEvent.ACTION_DOWN, dragX, dragY, down)
        try {
            for (step in 1..8) { SystemClock.sleep(30); inject(MotionEvent.ACTION_MOVE, dragX - step * 40f, dragY - step * 25f, down) }
            waitFor(message = "drag clip while moving") { state.mode == PetMode.DRAG }
        } finally { inject(MotionEvent.ACTION_UP, dragX - 320f, dragY - 200f, down) }
        waitFor(message = "drag ends in idle") { state.mode == PetMode.IDLE }
        assertNotEquals(windowBefore.top, state.window.top)
        waitFor(message = "body snapped to an edge after the UP handler finishes") { state.body.left <= 2 || state.body.right >= app.resources.displayMetrics.widthPixels - 2 }
        val saved = app.petPreferences.value
        assertTrue("anchor persisted", saved.anchorX >= -1000 && saved.anchorY >= 0)
        assertTrue(saved.edge == "left" || saved.edge == "right")
        assertTrue("body snapped to an edge", state.body.left <= 2 || state.body.right >= app.resources.displayMetrics.widthPixels - 2)

        // Long press → menu window; a touch outside closes it.
        val (mx, my) = bodyCenter()
        longPress(mx, my)
        waitFor(message = "long press opens the menu") { state.menu }
        tap(if (mx > app.resources.displayMetrics.widthPixels / 2) 20f else app.resources.displayMetrics.widthPixels - 20f, my + 500f)
        waitFor(message = "outside touch closes the menu") { !state.menu }

        // Double tap → listening → fixture transcript → Fixture model reply → bubble + dedicated chat.
        val (dx, dy) = bodyCenter()
        doubleTap(dx, dy)
        waitFor(message = "double tap starts listening") { state.mode == PetMode.LISTEN && state.bubble == "我在听…" }
        assertEquals("我在听…", state.bubble)
        bodyCenter().let { (x, y) -> tap(x, y) }
        waitFor(message = "manual finish before final result") { state.bubble == "正在识别…" }
        FixtureSpeech.finish()
        waitFor(message = "transcript handed to Melo") { state.transcript == FixtureSpeech.text }
        waitFor(message = "reply delivered") { state.reply.contains("这是本地 Fixture 回复") }
        waitFor(message = "bubble shows the beginning of the reply") { state.bubble.startsWith("这是本地 Fixture 回复") }
        waitFor(message = "reading or celebration after the reply") { state.mode == PetMode.SPEAK || state.mode == PetMode.DONE || state.mode == PetMode.IDLE }
        assertEquals(1, FixtureSpeech.started)
        val chatId = app.petPreferences.value.chatId
        val chat = app.repository.data.value.chats.first { it.id == chatId }
        assertEquals(PetChat.TITLE, chat.title)
        assertEquals(listOf("user", "assistant"), chat.messages.map { it.role })
        assertEquals(FixtureSpeech.text, chat.messages.first().content)
        assertTrue(chat.messages.last().content.contains(FixtureSpeech.text))
        assertEquals("completed", app.repository.data.value.runs.last { it.chatId == chatId }.status)

        // A second question reuses the same conversation.
        waitFor(message = "chain back in an interactive mode") { state.mode != PetMode.LISTEN && state.mode != PetMode.THINK }
        if (state.mode == PetMode.SPEAK) { val (sx, sy) = bodyCenter(); tap(sx, sy); waitFor(message = "tap stops reading") { state.mode == PetMode.IDLE } }
        waitFor(message = "idle clip before the next voice gesture") { state.mode == PetMode.IDLE && state.playing }
        settle(); SystemClock.sleep(400)
        FixtureSpeech.text = "第二个问题"
        val (ex, ey) = bodyCenter()
        doubleTap(ex, ey)
        waitFor(message = "second recognizer listening") { FixtureSpeech.started == 2 && state.microphone }
        bodyCenter().let { (x, y) -> tap(x, y) }
        waitFor(message = "manual finish before final result") { state.bubble == "正在识别…" }
        FixtureSpeech.finish()
        waitFor(message = "second reply") { state.reply.contains("第二个问题") }
        assertEquals(chatId, app.petPreferences.value.chatId)
        assertEquals(4, app.repository.data.value.chats.first { it.id == chatId }.messages.size)
        FixtureSpeech.text = "你好，桌宠"
    }

    @Test fun skinSwitchAndStopActionRemoveAndRebuildTheWindows() {
        val catalog = PetCatalog.load(app)
        // The state names the new skin a moment before the old clip stops: only a later clip is the new skin's.
        val previous = state.token
        app.petPreferences.update { it.copy(skin = "fish") }
        waitFor(message = "fish skin plays") { state.let { it.skin == "fish" && it.token != previous && it.playing && it.clip == catalog.animations.idle.first() } }
        assertEquals(480, state.videoWidth)
        app.startService(Intent(app, PetOverlayService::class.java).setAction(PetOverlayService.ACTION_STOP))
        waitFor(message = "stop action removes the overlay") { !state.attached }
        assertFalse(app.petPreferences.value.enabled)
        assertTrue(state.menu.not() && state.bubble.isEmpty())
        // Re-enable from the "app" side as the settings page does.
        app.petPreferences.update { it.copy(enabled = true, skin = "winter") }
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.start(app) }
        waitFor(timeout = 150_000, message = "overlay rebuilt") { state.attached && state.playing && state.skin == "winter" }
    }
}
