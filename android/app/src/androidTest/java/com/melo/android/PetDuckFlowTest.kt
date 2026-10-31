package com.melo.android

import android.app.UiAutomation
import android.content.Intent
import android.os.*
import android.view.*
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.pet.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.*
import org.junit.Assert.*
import java.util.concurrent.CopyOnWriteArrayList

/** Owned Emulator: actual VP9 alpha video, real touches and ChatEngine; injected ASR, no live model. */
class PetDuckFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private lateinit var ui: UiAutomation
    private var before: AppData? = null
    private var preferences: PetSettings? = null
    private val inputs = CopyOnWriteArrayList<Speech>()
    private val state get() = PetOverlayService.state.value
    private var image = ""
    private class Speech : PetSpeechInput {
        lateinit var listener: PetSpeechListener
        var stops = 0
        override fun start(language: String, listener: PetSpeechListener) { this.listener = listener; listener.onReady() }
        override fun stop() { stops++ }
        override fun cancel() {}
        override fun destroy() {}
    }
    private fun shell(command: String) = ui.executeShellCommand(command).use { ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { it.readText().trim() } }
    private fun waitFor(message: String, check: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + 45_000
        while (!check() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(60)
        assertTrue("$message · $state", check())
    }
    @Before fun setup(): Unit = runBlocking {
        Assume.assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        ui = InstrumentationRegistry.getInstrumentation().getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        shell("appops set com.melo.android SYSTEM_ALERT_WINDOW allow"); shell("pm grant com.melo.android android.permission.RECORD_AUDIO")
        if (Build.VERSION.SDK_INT >= 33) shell("pm grant com.melo.android android.permission.POST_NOTIFICATIONS")
        app.engine.initialize().join(); withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        before = app.repository.data.value; preferences = app.petPreferences.value
        app.repository.change { AppData(settings = Settings()) }
        val fixture = Connection(id = "duck-local-model", name = "Local duck fixture", model = "local-fixture", protocol = "fixture")
        app.repository.saveConnection(fixture, null)
        app.repository.change { it.copy(settings = it.settings.copy(activeConnection = fixture.id)) }
        PetOverlayService.speechInputFactory = { Speech().also(inputs::add) }
        app.petPreferences.update { it.copy(enabled = true, skin = "duck", customImage = "", chatId = "", autoActions = false, speakReplies = false, anchorX = -1, anchorY = -1) }
        app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.start(app) }
        waitFor("duck video actually decodes") { state.skin == "duck" && state.clip == "duck.idle" && state.playing }
    }
    @After fun cleanup(): Unit = runBlocking {
        if (!::ui.isInitialized) return@runBlocking
        withContext(Dispatchers.Main) { app.engine.cancel(); PetOverlayService.stop(app) }
        waitFor("overlay removed") { !state.attached }; PetOverlayService.speechInputFactory = null
        withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty()) delay(50) }
        before?.let { saved -> app.repository.change { saved } }
        preferences?.let { saved -> app.petPreferences.update { saved } }
        if (image.isNotBlank()) PetImageStore(app).delete(image)
    }
    private fun finger(action: Int, x: Float, y: Float, down: Long) {
        val p = MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_FINGER }
        val c = MotionEvent.PointerCoords().apply { this.x = x; this.y = y; pressure = 1f; size = 1f }
        val e = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, 1, arrayOf(p), arrayOf(c), 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
        val send = UiAutomation::class.java.getMethod("injectInputEvent", android.view.InputEvent::class.java, Boolean::class.javaPrimitiveType, Boolean::class.javaPrimitiveType)
        assertTrue(send.invoke(ui, e, false, false) as Boolean); e.recycle()
    }
    private fun tap() {
        val b = state.body; val down = SystemClock.uptimeMillis()
        finger(MotionEvent.ACTION_DOWN, b.exactCenterX(), b.exactCenterY(), down); SystemClock.sleep(40)
        finger(MotionEvent.ACTION_UP, b.exactCenterX(), b.exactCenterY(), down)
    }
    private fun doubleTap() { InstrumentationRegistry.getInstrumentation().waitForIdleSync(); SystemClock.sleep(350); tap(); SystemClock.sleep(65); tap() }
    @Test fun duckDecodesReactsAndSurvivesServiceRestart() {
        assertEquals(480, state.videoWidth); assertEquals(270, state.videoHeight)
        assertTrue(state.window.contains(state.body)); assertTrue(state.body.width() < app.resources.displayMetrics.widthPixels / 2)
        val original = state.token
        tap(); waitFor("duck click animation") { state.clip == "duck.click" && state.playing }
        waitFor("click returns to own idle") { state.clip == "duck.idle" && state.token > original && state.playing }
        assertEquals("duck", PetPreferences(app).value.skin)
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.stop(app) }
        waitFor("stop") { !state.attached }
        InstrumentationRegistry.getInstrumentation().runOnMainSync { PetOverlayService.start(app) }
        waitFor("duck restored") { state.skin == "duck" && state.clip == "duck.idle" && state.playing }
        waitFor("decoded duck must also be visible in the composed screen") {
            val b = ui.takeScreenshot() ?: return@waitFor false
            val box = state.body; var yellow = 0
            for (y in box.top.coerceAtLeast(0) until box.bottom.coerceAtMost(b.height) step 3)
                for (x in box.left.coerceAtLeast(0) until box.right.coerceAtMost(b.width) step 3) {
                    val color = b.getPixel(x, y)
                    if (android.graphics.Color.red(color) > 140 && android.graphics.Color.green(color) > 90 && android.graphics.Color.blue(color) < 100) yellow++
                }
            val visible = yellow > 100
            if (visible) java.io.File(app.filesDir, "duck-emulator-preview.png").outputStream().use { b.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
            b.recycle(); visible
        }
    }
    @Test fun changingSkinsAndStaticImageDuringDictationKeepsOneVoiceTurn() = runBlocking {
        doubleTap(); waitFor("duck listens") { inputs.size == 1 && state.microphone && state.clip == "duck.listen" && state.playing }
        inputs[0].listener.onPartial("解释一下 Kotlin")
        app.petPreferences.update { it.copy(skin = "fish") }
        waitFor("fish retains listening") { state.skin == "fish" && state.mode == PetMode.LISTEN && state.microphone && state.playing }
        val bitmap = android.graphics.Bitmap.createBitmap(20, 30, android.graphics.Bitmap.Config.ARGB_8888).apply { eraseColor(0xff3366aa.toInt()) }
        val bytes = java.io.ByteArrayOutputStream().also { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }.toByteArray(); bitmap.recycle()
        image = PetImageStore(app).importImage(java.io.ByteArrayInputStream(bytes))
        app.petPreferences.update { it.copy(customImage = image) }
        waitFor("static image retains recording") { state.skin == "custom" && state.microphone }
        app.petPreferences.update { it.copy(skin = "duck", customImage = "") }
        waitFor("duck resumes listening after WebView reload") { state.skin == "duck" && state.clip == "duck.listen" && state.mode == PetMode.LISTEN && state.microphone && state.playing }
        assertEquals(1, inputs.size); assertTrue(app.repository.data.value.runs.isEmpty())
        SystemClock.sleep(350); tap(); waitFor("manual stop") { inputs[0].stops == 1 }
        inputs[0].listener.onResult("解释一下 Kotlin")
        waitFor("one fixture turn delivered") { state.reply.isNotBlank() && app.repository.data.value.runs.singleOrNull()?.status == "completed" }
        assertEquals("解释一下 Kotlin", app.repository.data.value.chats.single().messages.first().content)
        assertFalse(state.microphone); assertTrue(state.error.isBlank())
    }
}
