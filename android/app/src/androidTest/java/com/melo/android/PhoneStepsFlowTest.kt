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
import org.junit.Assume.assumeTrue

/** The phone steps of 2026-11-14 on the real Accessibility service: what the model reads, and what each new step does. */
class PhoneStepsFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private lateinit var automation: UiAutomation
    private var enabledBefore = ""
    private val serviceName = "com.melo.android/com.melo.android.device.MeloAccessibilityService"
    private fun shell(command: String): String = automation.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { reader -> reader.readText().trim() } }
    private fun waitFor(check: () -> Boolean) { val end = SystemClock.elapsedRealtime() + 12_000; while (!check() && SystemClock.elapsedRealtime() < end) SystemClock.sleep(100); assertTrue("Condition not reached", check()) }
    @Before fun connectRealServiceOnEmulatorOnly() {
        assumeTrue("Device fixture tests only run on Emulator", Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        automation = instrumentation.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        shell("am force-stop com.android.settings")
        enabledBefore = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        shell("settings put secure enabled_accessibility_services " + (enabledBefore.split(':').filter { it.isNotBlank() } + serviceName).distinct().joinToString(":"))
        shell("settings put secure accessibility_enabled 1")
        waitFor { DeviceAccess.service != null }
        runBlocking { withTimeout(10_000) { app.engine.runtime.first { it.initialized } } }
        app.startActivity(Intent(app, PhoneStepsFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        waitFor {
            var shown = false
            instrumentation.runOnMainSync { shown = androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(androidx.test.runner.lifecycle.Stage.RESUMED).any { it is PhoneStepsFixtureActivity && it.hasWindowFocus() } }
            shown
        }
        automation.waitForIdle(500, 10_000)
    }
    @After fun restoreServiceSettings() {
        if (!::automation.isInitialized) return
        runBlocking { withContext(Dispatchers.Main) { app.deviceAgent.cancel(); DeviceAccess.service?.end() } }
        if (enabledBefore.isBlank()) shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $enabledBefore")
        if (serviceName !in enabledBefore.split(':')) waitFor { DeviceAccess.service == null }
    }
    private fun args(action: String, vararg fields: Pair<String, Any>) = buildJsonObject { put("action", action); fields.forEach { (key, value) -> when (value) { is Int -> put(key, value); is Boolean -> put(key, value); else -> put(key, value.toString()) } } }
    // The screen as a model reads it: only the text that is sent, never the native node list.
    private fun read(result: DeviceToolResult): JsonObject = ModelScreen.parse(DeviceModelText.render(result.data))
    private fun outline(result: DeviceToolResult): List<String> = DeviceModelText.render(result.data).substringAfter("\nScreen:\n").lines()
    private fun line(result: DeviceToolResult, text: String): String = outline(result).firstOrNull { it.contains("\"$text\"") } ?: error("No line with \"$text\" in\n" + outline(result).joinToString("\n"))
    private fun id(result: DeviceToolResult, text: String): String = "n" + Regex("\\[(\\d+)]").find(line(result, text))!!.groupValues[1]
    private fun listId(result: DeviceToolResult): String = "n" + Regex("list \\[(\\d+)] scrolls").find(outline(result).first { it.trimStart().startsWith("list [") })!!.groupValues[1]
    private fun rows(result: DeviceToolResult): List<Int> = Regex("\"Row (\\d+)\"").findAll(outline(result).joinToString("\n")).map { it.groupValues[1].toInt() }.toList()
    private suspend fun step(service: DeviceExecutor, previous: DeviceToolResult, action: String, vararg fields: Pair<String, Any>) =
        service.execute(args(action, "screen_id" to previous.data.text("screen_id"), *fields))

    @Test fun theModelIsSentAReceiptAndOneLinePerElementAndNothingOfTheNodeList() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val screen = service.execute(args("observe"))
        assertTrue(screen.data.toString(), screen.ok)
        val text = DeviceModelText.render(screen.data)
        val receipt = DeviceModelText.receipt(text)!!
        assertEquals(screen.data.text("screen_id"), receipt.text("screen_id")); assertEquals("com.melo.android", receipt.text("package_name"))
        assertFalse(text.contains("node_id")); assertFalse(text.contains("class_name")); assertFalse(text.contains("\"bounds\""))
        assertTrue(line(screen, "Status idle").trim().matches(Regex("\\[\\d+] \"Status idle\"")))
        assertTrue(line(screen, "Search rows").contains(" input \"Search rows\" empty"))
        assertTrue(line(screen, "Hold me").contains(" button \"Hold me\""))
        // The row and the switch inside it read as one control with its state.
        assertTrue(line(screen, "Night mode"), line(screen, "Night mode").trim().matches(Regex("\\[\\d+] item \"Night mode\" unchecked actions=click")))
        // A list says which ways it can still move: at the top of its rows only down.
        assertTrue(outline(screen).joinToString("\n"), outline(screen).any { it.matches(Regex("list \\[\\d+] scrolls down")) })
        assertTrue(outline(screen).joinToString("\n"), line(screen, "Row 1").startsWith("  [")); assertFalse(rows(screen).contains(60))
        // Every element number the model can name is a node the host holds for this screen.
        val known = screen.data.getValue("nodes").jsonArray.map { it.jsonObject.text("node_id") }.toSet()
        assertTrue(read(screen).getValue("nodes").jsonArray.all { it.jsonObject.text("node_id") in known })
        // The model text is a fraction of the node list it replaces.
        assertTrue("${text.length} vs ${screen.data.toString().length}", text.length * 3 < screen.data.getValue("nodes").toString().length)
        val placed = service.execute(args("observe", "detail" to true))
        assertTrue(line(placed, "Hold me").matches(Regex(".*\"Hold me\" box=\\d+,\\d+,\\d+,\\d+ actions=click,long_click")))
        service.end()
    }
    @Test fun scrollingBringsRowsIntoViewMarksThemAndSaysWhenTheListEnds() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val first = service.execute(args("observe"))
        val last = rows(first).max()
        val down = step(service, first, "scroll", "direction" to "down")
        assertTrue(down.data.toString(), down.ok); assertEquals("applied", down.data.text("effect_state")); assertEquals(listId(first), down.data.text("scrolled_node_id"))
        assertTrue(rows(down).max() > last)
        // Only rows that were not there before may be singled out as new; a page that is mostly new marks none (dsh-Go's 60 % rule).
        val before = rows(first).toSet()
        assertTrue(outline(down).joinToString("\n"), outline(down).filter { it.trimStart().startsWith("+") }.all { line -> Regex("\"Row (\\d+)\"").find(line)?.groupValues?.get(1)?.toInt()?.let { it !in before } == true })
        val up = step(service, down, "scroll", "direction" to "up", "node_id" to listId(down))
        assertTrue(up.ok); assertTrue(rows(up).contains(1))
        val top = step(service, up, "scroll", "direction" to "up", "node_id" to listId(up))
        assertTrue(top.data.toString(), top.ok); assertEquals("read", top.data.text("effect_state")); assertEquals(false, top.data.getValue("scrolled").jsonPrimitive.boolean)
        // A name that is not a list is refused, not scrolled around.
        val wrong = step(service, top, "scroll", "direction" to "down", "node_id" to id(top, "Hold me"))
        assertFalse(wrong.ok)
        service.end()
    }
    @Test fun aLongListIsReadInOneStepWithoutRepeatsAndCanStopAtAText() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val first = service.execute(args("observe"))
        val part = step(service, first, "collect", "node_id" to listId(first), "until" to "Row 25", "max_pages" to 20)
        assertTrue(part.data.toString(), part.ok)
        val seen = part.data.getValue("items").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(seen.distinct(), seen); assertEquals("Row 1", seen.first()); assertTrue(seen.contains("Row 25")); assertFalse(seen.contains("Row 60"))
        assertTrue(part.data.getValue("until_found").jsonPrimitive.boolean)
        assertTrue(DeviceModelText.render(part.data).contains("Row 25"))
        // The list rests where reading stopped, and the returned screen shows that place.
        val rest = step(service, part, "collect", "node_id" to listId(part), "max_pages" to 20)
        assertTrue(rest.data.toString(), rest.ok)
        val tail = rest.data.getValue("items").jsonArray.map { it.jsonPrimitive.content }
        assertEquals("Row 60", tail.last()); assertTrue(rest.data.getValue("reached_end").jsonPrimitive.boolean); assertTrue(rows(rest).contains(60))
        val capped = step(service, rest, "collect", "node_id" to listId(rest), "max_pages" to 1)
        assertEquals(1, capped.data.getValue("pages").jsonPrimitive.int); assertEquals("read", capped.data.text("effect_state"))
        service.end()
    }
    @Test fun typingFocusesSubmitsAndReportsItInOneStepAndACodeFieldIsLeftToTheUser() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val first = service.execute(args("observe"))
        val searched = step(service, first, "type_text", "node_id" to id(first, "Search rows"), "text" to "咖啡", "submit" to true)
        assertTrue(searched.data.toString(), searched.ok); assertEquals(true, searched.data.getValue("submitted").jsonPrimitive.boolean)
        line(searched, "Searched 咖啡"); assertNull(app.deviceAgent.runtime.value.approval)
        val refused = step(service, searched, "type_text", "node_id" to id(searched, "Secret input (user only)"), "text" to "123456")
        assertFalse(refused.ok); assertEquals("secret_field", refused.data.text("code"))
        assertFalse(service.execute(args("observe")).data.toString().contains("123456"))
        service.end()
    }
    @Test fun wholeInputIsAdvertisedAndWrittenOnceWithoutImplicitSubmission() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        var screen = service.execute(args("observe"))
        assertTrue(line(screen, "Inspectable field").contains("set_text"))
        for (value in listOf("alpha beta 42", "完整输入内容", "path/to/item?mode=fast")) {
            screen = step(service, screen, "type_text", "node_id" to id(screen, "Inspectable field"), "text" to value)
            assertTrue(screen.data.toString(), screen.ok); assertEquals("matches", screen.data.text("readback"))
            assertTrue(line(screen, "Inspectable field").contains("value=\"$value\""))
            assertNull(screen.data["submitted"]); line(screen, "Status idle")
        }
        instrumentation.runOnMainSync {
            val fixture = androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(androidx.test.runner.lifecycle.Stage.RESUMED).filterIsInstance<PhoneStepsFixtureActivity>().single()
            assertEquals(3, fixture.writeActions)
        }
        service.end()
    }
    @Test fun aRemovedInputCapabilityIsRefusedBeforeFocusWriteOrSubmitAndReturnsANewScreen() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val first = service.execute(args("observe"))
        assertTrue(line(first, "Inspectable field").contains("set_text"))
        instrumentation.runOnMainSync {
            androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(androidx.test.runner.lifecycle.Stage.RESUMED).filterIsInstance<PhoneStepsFixtureActivity>().single().offersTextInput = false
        }
        val refused = step(service, first, "type_text", "node_id" to id(first, "Inspectable field"), "text" to "must not appear", "submit" to true)
        assertFalse(refused.ok); assertEquals("text_input_unavailable", refused.data.text("code")); assertEquals("not_started", refused.data.text("effect_state"))
        assertNotEquals(first.data.text("screen_id"), refused.data.text("screen_id"))
        assertFalse(line(refused, "Inspectable field").contains("set_text")); assertTrue(line(refused, "Inspectable field").contains("Original field value"))
        assertFalse(refused.data.toString().contains("must not appear")); line(refused, "Status idle")
        instrumentation.runOnMainSync {
            val fixture = androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(androidx.test.runner.lifecycle.Stage.RESUMED).filterIsInstance<PhoneStepsFixtureActivity>().single()
            assertEquals(0, fixture.writeActions); assertEquals(0, fixture.focusActions)
        }
        service.end()
    }
    @Test fun aLongPressIsNotATapAndARowsSwitchStateFollowsIt() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val first = service.execute(args("observe"))
        val held = step(service, first, "tap", "node_id" to id(first, "Hold me"), "long" to true)
        assertTrue(held.data.toString(), held.ok)
        // The one line that changed is marked as new; the rest of the screen is not.
        assertTrue(outline(held).joinToString("\n"), line(held, "Held").startsWith("+") && outline(held).count { it.trimStart().startsWith("+") } == 1)
        val tapped = step(service, held, "tap", "node_id" to id(held, "Hold me"))
        line(tapped, "Tapped")
        val on = step(service, tapped, "tap", "node_id" to id(tapped, "Night mode"))
        assertTrue(line(on, "Night mode"), line(on, "Night mode").trim().endsWith("\"Night mode\" checked actions=click"))
        service.end()
    }
    /** 2026-11-15, after dsh-Go: what a step reports about itself and the screen it leaves. */
    @Test fun aStepSaysWhenNothingChangedARefusalBringsTheNewScreenAndTypingIsReadBack() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val screen = service.execute(args("observe"))
        // A card number never reaches the model, and a screen that shows one goes without pixels.
        assertTrue(outline(screen).joinToString("\n"), outline(screen).any { "«银行卡 ****1111»" in it }); assertFalse(screen.data.toString().contains("4111 1111"))
        // A button that does nothing: the step says so.
        val idle = step(service, screen, "tap", "node_id" to id(screen, "Does nothing"))
        assertTrue(idle.data.toString(), idle.ok); assertEquals(true, idle.data["unchanged"]?.jsonPrimitive?.booleanOrNull)
        assertTrue(idle.data.text("hint").contains("Nothing visible changed"))
        // A step on a screen that is no longer the latest is refused, and the refusal brings the screen as it is now.
        val tapped = step(service, idle, "tap", "node_id" to id(idle, "Hold me"))
        assertTrue(tapped.ok); assertNull(tapped.data["unchanged"]); line(tapped, "Tapped")
        val refused = step(service, idle, "tap", "node_id" to id(idle, "Hold me"))
        assertFalse(refused.ok); assertEquals("stale_screen", refused.data.text("code")); assertEquals("not_started", refused.data.text("effect_state"))
        assertEquals(true, refused.data["fresh_screen"]?.jsonPrimitive?.booleanOrNull); assertNotEquals(tapped.data.text("screen_id"), refused.data.text("screen_id"))
        assertTrue(DeviceModelText.render(refused.data).contains("\nScreen:\n")); line(refused, "Tapped")
        // The new screen can be acted on at once.
        val again = step(service, refused, "tap", "node_id" to id(refused, "Hold me"))
        assertTrue(again.data.toString(), again.ok)
        // What was typed is read back from the field.
        val typed = step(service, again, "type_text", "node_id" to id(again, "Search rows"), "text" to "Row 7")
        assertTrue(typed.data.toString(), typed.ok); assertEquals("matches", typed.data.text("readback"))
        service.end()
    }
    @Test fun aScreenshotCarriesTheElementNumbersAndAScreenWithACardNumberHasNone() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, true)
        val shot = service.execute(args("observe", "include_screenshot" to true))
        assertTrue(shot.data.toString(), shot.ok)
        // The fixture shows a card number, so no pixels are attached and the receipt says why.
        assertNull(shot.jpeg); assertEquals(false, shot.data["screenshot_available"]?.jsonPrimitive?.booleanOrNull)
        assertTrue(shot.data.text("screenshot_error").contains("银行卡"))
        // Settings has none: its screenshot comes with the note that the numbers are drawn on it.
        val settings = service.execute(args("intent", "kind" to "settings", "page" to "home"))
        val pixels = service.execute(args("observe", "include_screenshot" to true))
        assertTrue(pixels.data.toString(), pixels.ok && pixels.jpeg != null); assertEquals("com.android.settings", pixels.data.text("package_name"))
        assertTrue(pixels.data.text("image_marks").contains("number"))
        val bitmap = android.util.Base64.decode(pixels.jpeg, android.util.Base64.NO_WRAP).let { android.graphics.BitmapFactory.decodeByteArray(it, 0, it.size) }
        assertEquals(pixels.data.getValue("image_width").jsonPrimitive.int, bitmap.width)
        // The frame colour of the marks is in the image.
        var framed = 0
        for (x in 0 until bitmap.width step 2) for (y in 0 until bitmap.height step 2) { val c = bitmap.getPixel(x, y); if (android.graphics.Color.blue(c) > 180 && android.graphics.Color.red(c) < 80 && android.graphics.Color.green(c) in 70..150) framed++ }
        assertTrue("framed pixels: $framed", framed > 50)
        assertTrue(settings.ok); service.execute(args("home")); service.end()
    }
    @Test fun aNotificationAndTheClipboardWorkBesideTheScreenAndACalendarEntryOpensFilledIn() = runBlocking {
        shell("pm grant com.melo.android android.permission.POST_NOTIFICATIONS")
        val service = DeviceAccess.service!!; service.begin(0, false)
        val manager = app.getSystemService(android.app.NotificationManager::class.java)
        val posted = service.execute(args("notify", "title" to "记得带伞", "text" to "明天有雨"))
        assertTrue(posted.data.toString(), posted.ok); assertNull("no screen of its own", posted.data["screen_id"])
        // The system lists a notification a moment after notify() has returned.
        waitFor { manager.activeNotifications.any { it.tag == "phone-notify" } }
        val shown = manager.activeNotifications.single { it.tag == "phone-notify" }
        assertEquals("记得带伞", shown.notification.extras.getString(android.app.Notification.EXTRA_TITLE))
        // The fixture is Melo's own screen, so the clipboard can be read back.
        assertTrue(service.execute(args("clipboard", "text" to "Melo 20261115")).ok)
        assertEquals("Melo 20261115", service.execute(args("clipboard", "get" to true)).data.text("clipboard"))
        // A calendar entry opens the calendar app's new-event page; nothing is saved by Melo.
        val entry = service.execute(buildJsonObject { put("action", "intent"); put("kind", "calendar"); put("title", "牙医 20261115"); put("begin", "2026-11-20T15:00") })
        assertTrue(entry.data.toString(), entry.ok); assertEquals("applied", entry.data.text("effect_state"))
        // On this Emulator the calendar app first asks for a Google account (Play services in front); the result says that the
        // app that takes the request is not the one showing, and sends nothing again.
        val front = entry.data.text("package_name")
        assertTrue(entry.data.toString(), front.contains("calendar") || entry.data.text("hint").contains("com.google.android.calendar"))
        assertNotEquals("com.melo.android", front)
        manager.cancelAll(); service.execute(args("home")); service.end()
    }
    @Test fun aSettingsPageOpensByRequestAndHomeNeedsNoScreen() = runBlocking {
        val service = DeviceAccess.service!!; service.begin(0, false)
        val wifi = service.execute(args("intent", "kind" to "settings", "page" to "wifi"))
        assertTrue(wifi.data.toString(), wifi.ok); assertEquals("applied", wifi.data.text("effect_state")); assertEquals("settings", wifi.data.text("intent_kind"))
        assertEquals(outline(wifi).joinToString("\n"), "com.android.settings", wifi.data.text("package_name"))
        val home = service.execute(args("home"))
        assertTrue(home.data.toString(), home.ok); assertNotEquals("com.android.settings", home.data.text("package_name"))
        // back leaves one particular page, so it still names the screen it leaves.
        assertFalse(service.execute(args("back")).ok)
        assertFalse(service.execute(args("intent", "kind" to "settings", "page" to "app_details", "app_name" to "No Such App 20261114")).ok)
        service.end()
    }

    @CoreFlow @Test fun aDeviceTaskIsDrivenThroughThePhoneToolsIncludingAStepHandedToTheUser() = runBlocking {
        for (answer in listOf(true, false)) MockWebServer().use { server ->
            app.startActivity(Intent(app, PhoneStepsFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)); delay(1200)
            val offered = mutableSetOf<String>(); val seen = mutableListOf<String>()
            val shellEnabled = app.getSharedPreferences("melo.shell", android.content.Context.MODE_PRIVATE).getBoolean("enabled", false)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val body = MeloJson.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                    if (PhoneLoopFixture.isReview(body)) return PhoneLoopFixture.review(answer, "c2")
                    offered += body.getValue("tools").jsonArray.map { it.jsonObject.getValue("function").jsonObject.text("name") }
                    val results = body.getValue("messages").jsonArray.map { it.jsonObject }.filter { it.text("role") == "tool" }
                    val content = results.lastOrNull()?.text("content") ?: return PhoneLoopFixture.call("c1", args("observe"))
                    seen += content
                    val screen = ModelScreen.parse(content)
                    fun id(text: String) = screen.getValue("nodes").jsonArray.map { it.jsonObject }.first { it.text("text") == text }.text("node_id")
                    return when (results.size) {
                        1 -> PhoneLoopFixture.call("c2", args("type_text", "screen_id" to screen.text("screen_id"), "node_id" to id("Search rows"), "text" to "咖啡", "submit" to true))
                        2 -> PhoneLoopFixture.call("c3", args("handoff", "reason" to "请输入验证码"))
                        3 -> if (screen["ok"] == JsonPrimitive(true)) PhoneLoopFixture.call("c4", args("finish", "outcome" to "achieved", "summary" to "已搜索", "screen_id" to screen.text("screen_id"), "visible_text" to "Searched 咖啡"))
                            else PhoneLoopFixture.answer("用户未继续。")
                        else -> PhoneLoopFixture.answer("已搜索。")
                    }
                }
            }; server.start()
            val connection = Connection(name = "Phone tools fixture", endpoint = server.url("/v1/chat/completions").toString(), model = "device-fixture")
            app.repository.saveConnection(connection, "device-fixture-key")
            app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }
            val goal = "在手机上操作当前页面，搜索咖啡，验证码交给我。${newId().take(8)}"
            withContext(Dispatchers.Main) { assertTrue(app.deviceAgent.start(goal, 0, false, forceProbe = true)) }
            val pending = withTimeout(20_000) { app.deviceAgent.runtime.first { it.approval != null }.approval!! }
            assertEquals("handoff", pending.kind); assertEquals("请输入验证码", pending.action)
            withContext(Dispatchers.Main) { app.deviceAgent.confirmApproval(pending.id, answer) }
            val run = withTimeout(20_000) { var found: DeviceRun? = null; while (found == null) { found = app.repository.data.value.deviceRuns.firstOrNull { it.goal == goal && it.status != "running" }; delay(100) }; found }
            assertEquals("answer=$answer; error=${run.error}; steps=${run.steps}", if (answer) "achieved" else "needs_user", run.status)
            // The unified loop also offers non-device tools. Check the entire
            // public phone catalog, with shell exposure bound to its own grant.
            val phoneNames = offered.filter { it.startsWith("phone_") || it == "android_shell" }.toSet()
            assertEquals(if (shellEnabled) PhoneTools.names else PhoneTools.names - "android_shell", phoneNames)
            assertFalse("phone_action" in offered)
            assertFalse("phone_use" in offered)
            assertTrue("todo_list" in offered)
            assertTrue(seen.any { it.contains("Searched 咖啡") })
            if (answer) assertEquals("finish", run.steps.last().action)
            // The model worked from the outline: receipt first, elements below, no node list.
            assertTrue(seen.first().lines().first().startsWith("{")); assertTrue(seen.first().contains("\nScreen:\n")); assertFalse(seen.first().contains("node_id"))
            assertEquals(listOf("observe", "type_text", "handoff"), run.steps.map { it.action }.take(3))
            assertEquals(answer, run.steps[2].ok)
        }
    }
}
