package com.melo.android

import android.app.ActivityManager
import android.content.Context
import android.os.*
import com.melo.android.data.*
import com.melo.android.device.background.BackgroundDisplayRuntime
import com.melo.android.device.background.BackgroundTree
import kotlinx.serialization.json.*
import java.util.UUID

/** Fixed fixture probe, DEBUG APK + emulator only. Not a production tool or an ADB backend. */
object BackgroundRuntimeProbeMain {
    @JvmStatic fun main(arguments: Array<String>) {
        check(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone")) { "emulator_only" }
        check(Process.myUid() == 2000) { "shell_uid_required" }
        Looper.prepareMainLooper()
        val activityThread = Class.forName("android.app.ActivityThread").getMethod("systemMain").invoke(null)
        val system = activityThread.javaClass.getMethod("getSystemContext").invoke(activityThread) as Context
        val context = system.createPackageContext("com.melo.android", Context.CONTEXT_IGNORE_SECURITY)
        Thread({
            val runtime = BackgroundDisplayRuntime(context)
            val owner = UUID.randomUUID().toString()
            fun request(op: String, fields: Bundle.() -> Unit = {}): Bundle = runtime.execute(Bundle().apply { putString("op", op); putString("owner", owner); fields() })
            fun mainTasks(): List<String> {
                @Suppress("DEPRECATION") val tasks = system.getSystemService(ActivityManager::class.java).getRunningTasks(100)
                return tasks.filter { it.javaClass.getField("displayId").getInt(it) == 0 }.map { "${it.id}:${it.topActivity}" }
            }
            @android.annotation.SuppressLint("BlockedPrivateApi") // Emulator-only shell-UID diagnostic, checked before any system access.
            fun globalFocus(): String {
                val manager = Class.forName("android.app.ActivityTaskManager").getDeclaredMethod("getService").invoke(null)
                val info = Class.forName("android.app.IActivityTaskManager").getMethod("getFocusedRootTaskInfo").invoke(manager) ?: error("focus_unavailable")
                return "${info.javaClass.getField("displayId").getInt(info)}:${info.javaClass.getField("taskId").getInt(info)}"
            }
            fun data(receipt: Bundle): JsonObject {
                if (!receipt.getBoolean("ok")) println("fixture failure observation: " + receipt.getString("data"))
                check(receipt.getBoolean("ok")) { "${receipt.getString("code")}:${receipt.getString("exceptionType")}" }
                return MeloJson.parseToJsonElement(receipt.getString("data")!!).jsonObject
            }
            fun rows(value: JsonObject) = value.getValue("nodes").jsonArray.map { it.jsonObject }
            fun act(op: String, before: JsonObject, row: JsonObject, extra: Bundle.() -> Unit = {}) = data(request(op) {
                putString("screen", before.text("screen_id")); putString("node", row.text("node_id")); putString("fingerprint", row.text("fingerprint")); extra()
            })
            var exit = 1
            try {
                val primary = mainTasks()
                val focus = globalFocus()
                var screen = data(request("launch") {
                    putString("package", "com.melo.test.background"); putInt("targetUid", context.packageManager.getApplicationInfo("com.melo.test.background", 0).uid)
                })
                check(rows(screen).any { it.text("text") == "Counter 0" }); check(primary == mainTasks()) { "main_changed_after_launch" }
                check(focus == globalFocus()) { "focus_changed_after_launch" }
                println("launch/tree/main continuity: PASS")
                println("fixture labels: " + rows(screen).map { it.text("text").ifBlank { it.text("description") } })
                val field = rows(screen).first { it["editable"] == JsonPrimitive(true) }
                check(field.getValue("actions").jsonArray.contains(JsonPrimitive("set_text"))) { "input_capability_not_exported" }
                val inspectable = rows(screen).first { it.text("description") == "Inspectable field" }
                check(inspectable["editable"] == JsonPrimitive(true) && !inspectable.getValue("actions").jsonArray.contains(JsonPrimitive("set_text"))) { "editable_must_not_imply_set_text" }
                val rejected = request("text") {
                    putString("screen", screen.text("screen_id")); putString("node", inspectable.text("node_id")); putString("fingerprint", inspectable.text("fingerprint"))
                    putString("text", "must not appear"); putBoolean("submit", true)
                }
                check(!rejected.getBoolean("ok") && rejected.getString("code") == "text_input_unavailable" && rejected.getString("effectState") == "not_started")
                screen = MeloJson.parseToJsonElement(rejected.getString("data")!!).jsonObject
                check(rows(screen).any { it.text("text") == "Unsupported input attempts 0" }) { "unsupported_input_dispatched" }
                check(rows(screen).any { it.text("description") == "Inspectable field" && it.text("text") == "Original field value" })
                check(rows(screen).none { it.text("text").contains("must not appear") })
                println("offered input capabilities / unsupported input zero focus-write-submit: PASS")
                screen = act("tap", screen, rows(screen).first { it.text("text") == "Increment" })
                check(rows(screen).any { it.text("text") == "Counter 1" })
                println("native node click: PASS")
                for (text in listOf("Melo ascii 42", "后台输入验证")) {
                    screen = act("text", screen, rows(screen).first { it["editable"] == JsonPrimitive(true) }) { putString("text", text) }
                    check(rows(screen).any { it.text("text") == text })
                }
                println("ASCII/Chinese input readback: PASS")
                screen = act("tap", screen, rows(screen).first { it.text("description") == "Gesture target" })
                check(rows(screen).any { it.text("text") == "Counter 2" }); check(primary == mainTasks()) { "main_changed_after_input" }
                check(focus == globalFocus()) { "focus_changed_after_input" }
                println("display-specific injected touch/main continuity: PASS")
                val beforeRows = rows(screen).map { it.text("text") }.filter { it.startsWith("List row ") }
                screen = act("scroll", screen, rows(screen).first { it["scrollable"] == JsonPrimitive(true) }) { putString("direction", "down") }
                check(beforeRows != rows(screen).map { it.text("text") }.filter { it.startsWith("List row ") }) { "scroll_did_not_change_rows" }
                println("directional list scroll: PASS")
                screen = act("text", screen, rows(screen).first { it["editable"] == JsonPrimitive(true) }) { putString("text", "x".repeat(1200)) }
                screen = act("text", screen, rows(screen).first { it["editable"] == JsonPrimitive(true) }) { putBoolean("submitOnly", true) }
                check(rows(screen).any { it.text("text") == "Submitted 1200" }) { "submit_replaced_or_truncated_input" }
                println("submit-only preserves long input: PASS")
                val image = request("observe") { putBoolean("image", true) }
                screen = data(image); check(image.getByteArray("image")?.isNotEmpty() == true) { "image_missing:${image.getString("imageOmitted")}" }
                println("fresh virtual-display screenshot: PASS")
                screen = data(request("back") { putString("screen", screen.text("screen_id")) })
                check(rows(screen).any { it.text("text") == "Back observed" }); check(primary == mainTasks()) { "main_changed_after_back" }
                println("display-specific Back: PASS")
                val released = request("release")
                check(released.getBoolean("released") && released.getBoolean("ok")) { "release_unconfirmed" }
                check(primary == mainTasks()) { "main_changed_after_release" }
                check(focus == globalFocus()) { "focus_changed_after_release" }
                println("display/task cleanup/main continuity: PASS")
                screen = data(request("launch") {
                    putString("package", "com.melo.test.background"); putInt("targetUid", context.packageManager.getApplicationInfo("com.melo.test.background", 0).uid)
                })
                screen = act("tap", screen, rows(screen).first { it.text("text") == "Increment" })
                screen = act("text", screen, rows(screen).first { it["editable"] == JsonPrimitive(true) }) { putString("text", "Preserved whole input") }
                val rejectedOwner = runtime.execute(Bundle().apply { putString("op", "deliver"); putString("owner", UUID.randomUUID().toString()); putString("screen", screen.text("screen_id")) })
                check(!rejectedOwner.getBoolean("ok") && rejectedOwner.getString("code") == "owner_mismatch")
                check(primary == mainTasks() && focus == globalFocus()) { "unowned_delivery_changed_main" }
                val delivered = request("deliver") { putString("screen", screen.text("screen_id")) }
                check(delivered.getBoolean("ok") && delivered.getBoolean("transferred")) { "delivery_failed:${delivered.getString("code")}:${delivered.getString("exceptionType")}" }
                val taskId = delivered.getInt("taskId")
                check(request("deliver") { putString("screen", screen.text("screen_id")) }.getString("code") == "delivery_already_attempted")
                check(request("release").getBoolean("released")) { "delivered_display_cleanup_failed" }
                @Suppress("DEPRECATION") val same = system.getSystemService(ActivityManager::class.java).getRunningTasks(100).single { it.id == taskId }
                check(same.javaClass.getField("displayId").getInt(same) == 0 && same.topActivity?.packageName == "com.melo.test.background")
                val physical = system.getSystemService(android.hardware.display.DisplayManager::class.java).getDisplay(0)
                val deliveredRows = BackgroundTree(context).read(physical, "com.melo.test.background") { it.rows }
                check(deliveredRows.any { it.text("text") == "Counter 1" }) { "delivery_lost_counter" }
                check(deliveredRows.any { it.text("text") == "Preserved whole input" }) { "delivery_lost_input" }
                println("same-task delivery / primary state after release / no transfer replay: PASS")
                exit = 0
            } catch (error: Exception) { error.printStackTrace(System.err) }
            finally { runtime.release(); System.out.flush(); System.err.flush(); kotlin.system.exitProcess(exit) }
        }, "melo-background-probe").start()
        Looper.loop()
    }
}
