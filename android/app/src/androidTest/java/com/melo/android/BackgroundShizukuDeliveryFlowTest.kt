package com.melo.android

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.device.background.BackgroundLink
import com.melo.android.device.*
import com.melo.android.device.background.RoutedDeviceExecutor
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.UUID

/** Real UserService on a prepared owned emulator. Consent fencing is tested separately in BackgroundRoutingFlowTest. */
class BackgroundShizukuDeliveryFlowTest {
    @Test fun realRoutingObservesTheDeliveredTaskWithTheProductionAccessibilityService() = runBlocking(Dispatchers.Main) {
        assumeTrue(InstrumentationRegistry.getArguments().getString("shizukuFixture") == "true")
        check(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone")) { "emulator_only" }
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val app = ApplicationProvider.getApplicationContext<MeloApplication>()
        val setup = instrumentation.getUiAutomation(android.app.UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        fun shell(ui: android.app.UiAutomation, command: String) = ui.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { it.readText().trim() } }
        val services = shell(setup, "settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        val enabled = shell(setup, "settings get secure accessibility_enabled")
        shell(setup, "settings delete secure enabled_accessibility_services")
        shell(setup, "settings put secure enabled_accessibility_services " + (services.split(':').filter(String::isNotBlank) + "com.melo.android/com.melo.android.device.MeloAccessibilityService").distinct().joinToString(":"))
        shell(setup, "settings put secure accessibility_enabled 1")
        android.app.UiAutomation::class.java.getMethod("destroy").invoke(setup)
        val prefs = app.getSharedPreferences("melo.background", android.content.Context.MODE_PRIVATE)
        val had = prefs.contains("enabled"); val before = prefs.getBoolean("enabled", false)
        var driver: RoutedDeviceExecutor? = null
        try {
            app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            prefs.edit().putBoolean("enabled", true).commit()
            val service = withTimeout(10_000) { while (DeviceAccess.service == null) delay(100); DeviceAccess.service!! }
            val routed = RoutedDeviceExecutor(app, service, deliveryApproval = { true }).also { driver = it }
            delay(1000); routed.begin(0, false)
            var screen = routed.execute(buildJsonObject { put("action", "open_app"); put("package_name", "com.melo.test.background"); put("background", true) })
            assertTrue(screen.data.toString(), screen.ok)
            val button = screen.data.getValue("nodes").jsonArray.map { it.jsonObject }.single { it.text("text") == "Increment" }
            screen = routed.execute(buildJsonObject { put("action", "tap"); put("node_id", button.text("node_id")); put("screen_id", screen.data.text("screen_id")) })
            assertTrue(screen.data.toString(), screen.ok)
            val delivered = routed.execute(buildJsonObject { put("action", "open_app"); put("package_name", "com.melo.test.background"); put("background", false) })
            assertTrue(delivered.data.toString(), delivered.ok)
            assertEquals("foreground_transferred", delivered.data.text("delivery_state"))
            assertTrue(delivered.data.getValue("nodes").jsonArray.any { it.jsonObject.text("text") == "Counter 1" })
        } finally {
            withContext(NonCancellable) { driver?.close() }
            val edit = prefs.edit(); if (had) edit.putBoolean("enabled", before) else edit.remove("enabled"); edit.commit()
            val cleanup = instrumentation.getUiAutomation(android.app.UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
            if (services.isBlank()) shell(cleanup, "settings delete secure enabled_accessibility_services") else shell(cleanup, "settings put secure enabled_accessibility_services $services")
            shell(cleanup, "settings put secure accessibility_enabled $enabled")
            android.app.UiAutomation::class.java.getMethod("destroy").invoke(cleanup)
        }
    }
    @Test fun realShizukuTransfersTheSameApplicationStateAndCleanupDoesNotRemoveIt() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("shizukuFixture") == "true")
        check(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone")) { "emulator_only" }
        val app = ApplicationProvider.getApplicationContext<MeloApplication>()
        app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val peer = BackgroundLink(app)
        val owner = UUID.randomUUID().toString()
        suspend fun request(op: String, fields: Bundle.() -> Unit = {}) = peer.request(Bundle().apply { putString("op", op); putString("owner", owner); fields() })
        fun data(reply: Bundle): JsonObject {
            assertTrue("${reply.getString("code")}:${reply.getString("exceptionType")}", reply.getBoolean("ok"))
            return MeloJson.parseToJsonElement(reply.getString("data")!!).jsonObject
        }
        try {
            peer.connect()
            var screen = data(request("launch") { putString("package", "com.melo.test.background"); putInt("targetUid", app.packageManager.getApplicationInfo("com.melo.test.background", 0).uid) })
            fun node(label: String) = screen.getValue("nodes").jsonArray.map { it.jsonObject }.single { it.text("text") == label || it.text("description") == label }
            val button = node("Increment")
            screen = data(request("tap") { putString("screen", screen.text("screen_id")); putString("node", button.text("node_id")); putString("fingerprint", button.text("fingerprint")) })
            val field = node("Probe input")
            screen = data(request("text") {
                putString("screen", screen.text("screen_id")); putString("node", field.text("node_id")); putString("fingerprint", field.text("fingerprint")); putString("text", "Shizuku state survives delivery")
            })
            val delivered = request("deliver") { putString("screen", screen.text("screen_id")) }
            assertTrue(delivered.getString("code"), delivered.getBoolean("ok")); assertTrue(delivered.getBoolean("transferred"))
            assertEquals(0, delivered.getInt("displayId", -1)); assertTrue(delivered.getInt("taskId", -1) > 0)
            assertEquals("delivery_already_attempted", request("deliver").getString("code"))
            assertTrue(request("release").getBoolean("released")); peer.close()
            // Connect the test observer only AFTER the UserService's temporary tree has retired.
            // Do not replace the native routing tests with a fabricated main-screen result.
            val ui = InstrumentationRegistry.getInstrumentation().getUiAutomation(android.app.UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
            val texts = mutableSetOf<String>()
            fun visit(node: AccessibilityNodeInfo, depth: Int) {
                if (depth > 30) return
                node.text?.toString()?.let(texts::add)
                for (i in 0 until node.childCount.coerceAtMost(100)) {
                    val child = node.getChild(i) ?: continue
                    try { visit(child, depth + 1) } finally { @Suppress("DEPRECATION") child.recycle() }
                }
            }
            val until = android.os.SystemClock.uptimeMillis() + 5_000
            var packageName = ""
            do {
                texts.clear()
                val root = ui.rootInActiveWindow
                if (root != null) try { packageName = root.packageName?.toString().orEmpty(); visit(root, 0) } finally { @Suppress("DEPRECATION") root.recycle() }
                if (packageName == "com.melo.test.background" && "Shizuku state survives delivery" in texts) break
                delay(100)
            } while (android.os.SystemClock.uptimeMillis() < until)
            assertEquals("com.melo.test.background", packageName)
            assertTrue(texts.toString(), "Counter 1" in texts); assertTrue(texts.toString(), "Shizuku state survives delivery" in texts)
        } finally { withContext(NonCancellable) { peer.close() } }
    }
}
