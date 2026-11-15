package com.melo.android.device.background

import android.app.ActivityManager
import android.app.ActivityOptions
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.hardware.input.InputManager
import android.media.ImageReader
import android.os.*
import android.view.InputDevice
import android.view.InputEvent
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.melo.android.data.*
import com.melo.android.device.DeviceSafetyPolicy
import kotlinx.serialization.json.*
import java.io.ByteArrayOutputStream

/** One display for one task; all calls are serialized by BackgroundService. There is no fallback to display 0. */
internal class BackgroundDisplayRuntime(private val app: Context) {
    private val context = if (Process.myUid() == 2000) app.createPackageContext("com.android.shell", Context.CONTEXT_IGNORE_SECURITY) else app
    private val tree = BackgroundTree(app)
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var owner: String? = null
    private var target = ""
    private var targetUid = -1
    private var screen = ""
    private var sequence = 0L
    private val instance = java.util.UUID.randomUUID().toString()
    private var attempted = false
    private var deliveryAttempted = false

    fun execute(request: Bundle): Bundle {
        attempted = false
        val operation = request.getString("op").orEmpty()
        if (!BackgroundProtocol.validOwner(request.getString("owner"))) return failure("invalid_owner")
        if (owner != null && owner != request.getString("owner")) return failure("owner_mismatch")
        if (deliveryAttempted && operation != "release") return failure("delivery_already_attempted")
        return try {
            when (operation) {
                "release" -> release()
                "deliver" -> deliver(request)
                "launch" -> launch(request)
                "observe" -> { requireTarget(); observe(request.getBoolean("image")) }
                "tap", "text", "scroll", "back" -> act(request, operation)
                else -> failure("invalid_request")
            }
        } catch (error: Exception) {
            val code = (error as? IllegalStateException)?.message?.takeIf { it.matches(Regex("[a-z_]+")) } ?: "background_api_failed"
            failure(code).apply { putString("exceptionType", error.javaClass.simpleName) }
        }
    }

    private fun launch(request: Bundle): Bundle {
        val packageName = request.getString("package").orEmpty()
        if (!BackgroundProtocol.validPackage(packageName) || packageName == app.packageName || DeviceSafetyPolicy.protectedApp(packageName)) return failure("protected_app")
        val uid = app.packageManager.getApplicationInfo(packageName, 0).uid
        if (uid != request.getInt("targetUid", -1)) return failure("target_identity_changed")
        if (display != null && target != packageName) return failure("release_before_switch")
        val intent = app.packageManager.getLaunchIntentForPackage(packageName) ?: return failure("app_not_launchable")
        val resolved = app.packageManager.resolveActivity(intent, 0)?.activityInfo ?: return failure("app_not_launchable")
        if (resolved.packageName != packageName || resolved.applicationInfo.uid != uid) return failure("target_identity_changed")
        if (display == null) {
            val surface = ImageReader.newInstance(WIDTH, HEIGHT, PixelFormat.RGBA_8888, 2)
            try {
                val names = listOf("PUBLIC", "OWN_CONTENT_ONLY", "SUPPORTS_TOUCH", "DESTROY_CONTENT_ON_REMOVAL", "TRUSTED", "OWN_FOCUS", "STEAL_TOP_FOCUS_DISABLED")
                val flags = names.fold(0) { value, name -> value or DisplayManager::class.java.getDeclaredField("VIRTUAL_DISPLAY_FLAG_$name").getInt(null) }
                display = context.getSystemService(DisplayManager::class.java).createVirtualDisplay("melo-background", WIDTH, HEIGHT, 320, surface.surface, flags)
                    ?: error("display_creation_failed")
                reader = surface; owner = request.getString("owner")
                // No keyboard is brought up on the physical screen.
                val service = Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java).invoke(null, "window")
                val manager = Class.forName("android.view.IWindowManager\$Stub").getMethod("asInterface", IBinder::class.java).invoke(null, service)
                Class.forName("android.view.IWindowManager").getMethod("setDisplayImePolicy", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(manager, display!!.display.displayId, 2)
            } catch (error: Exception) { display?.release(); display = null; surface.close(); reader = null; owner = null; throw error }
        }
        target = packageName; targetUid = uid; screen = ""
        val id = display!!.display.displayId
        val options = ActivityOptions.makeBasic().apply { launchDisplayId = id }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
        val pending = PendingIntent.getActivity(context.createDisplayContext(display!!.display), id, intent, PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE)
        attempted = true
        pending.send(context, 0, null, null, null, null, options.toBundle())
        val until = SystemClock.uptimeMillis() + 4000
        while (!targetIsFront() && SystemClock.uptimeMillis() < until) Thread.sleep(120)
        requireTarget(); Thread.sleep(300)
        return observe(request.getBoolean("image")).apply { putBoolean("launchDispatched", true) }
    }

    private fun targetIsFront(): Boolean {
        val id = display?.display?.displayId ?: return false
        @Suppress("DEPRECATION") val task = context.getSystemService(ActivityManager::class.java).getRunningTasks(100).firstOrNull {
            it.javaClass.getField("displayId").getInt(it) == id
        } ?: return false
        val info = task.javaClass.getField("topActivityInfo").get(task) as? android.content.pm.ActivityInfo ?: return false
        return task.topActivity?.packageName == target && info.applicationInfo.uid == targetUid && info.applicationInfo.uid / 100000 == app.applicationInfo.uid / 100000
    }
    /** Transfer only this lease's one target task, once. The host must obtain a native user confirmation first. */
    @android.annotation.SuppressLint("BlockedPrivateApi")
    private fun deliver(request: Bundle): Bundle {
        requireTarget()
        if (screen.isBlank() || request.getString("screen") != screen) return stale()
        val sourceId = display!!.display.displayId
        check(sourceId != 0) { "invalid_background_display" }
        @Suppress("DEPRECATION") val task = context.getSystemService(ActivityManager::class.java).getRunningTasks(100)
            .singleOrNull { it.javaClass.getField("displayId").getInt(it) == sourceId } ?: error("delivery_task_ambiguous")
        val info = task.javaClass.getField("topActivityInfo").get(task) as? android.content.pm.ActivityInfo ?: error("delivery_identity_unavailable")
        check(task.topActivity?.packageName == target && info.applicationInfo.uid == targetUid && targetUid / 100000 == app.applicationInfo.uid / 100000) { "target_identity_changed" }
        val manager = Class.forName("android.app.ActivityTaskManager").getDeclaredMethod("getService").invoke(null)
        val api = Class.forName("android.app.IActivityTaskManager")
        val query = api.getMethod("getAllRootTaskInfosOnDisplay", Int::class.javaPrimitiveType)
        val roots = query.invoke(manager, sourceId) as? List<*> ?: error("delivery_roots_unavailable")
        val root = roots.singleOrNull() ?: error("delivery_roots_ambiguous")
        val rootId = root.javaClass.getField("taskId").getInt(root)
        val children = root.javaClass.getField("childTaskIds").get(root) as? IntArray ?: error("delivery_children_unavailable")
        check((rootId == task.id || task.id in children) && children.all { it == task.id }) { "delivery_root_mismatch" }
        val packageName = target; val uid = targetUid; val taskId = task.id; val component = task.topActivity
        // After this line, an exception may mean the task moved. Never replay or remove the task on display0.
        deliveryAttempted = true; attempted = true
        api.getMethod("moveRootTaskToDisplay", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(manager, rootId, 0)
        api.getMethod("setFocusedTask", Int::class.javaPrimitiveType).invoke(manager, taskId)
        val until = SystemClock.uptimeMillis() + 4000
        while (true) {
            @Suppress("DEPRECATION") val current = context.getSystemService(ActivityManager::class.java).getRunningTasks(100).singleOrNull { it.id == taskId }
            val currentInfo = current?.javaClass?.getField("topActivityInfo")?.get(current) as? android.content.pm.ActivityInfo
            val focus = api.getMethod("getFocusedRootTaskInfo").invoke(manager)
            if (current != null && current.javaClass.getField("displayId").getInt(current) == 0 && current.topActivity == component &&
                currentInfo?.applicationInfo?.uid == uid && focus != null && focus.javaClass.getField("displayId").getInt(focus) == 0 &&
                (focus.javaClass.getField("taskId").getInt(focus) == rootId || taskId in (focus.javaClass.getField("childTaskIds").get(focus) as IntArray))) {
                return receipt().apply { putBoolean("transferred", true); putInt("taskId", taskId); putInt("displayId", 0); putString("package", packageName); putString("effectState", "applied") }
            }
            if (SystemClock.uptimeMillis() >= until) return failure("foreground_transfer_unconfirmed")
            Thread.sleep(100)
        }
    }
    private fun requireTarget() {
        check(display != null) { "no_background_display" }
        check(app.packageManager.getApplicationInfo(target, 0).uid == targetUid && targetIsFront()) { "target_identity_changed" }
    }

    private fun observe(image: Boolean): Bundle {
        requireTarget()
        return tree.read(display!!.display, target) { current ->
            screen = "b:${owner}:${instance}:${++sequence}"
            val json = buildJsonObject {
                put("screen_id", screen); put("package_name", target); put("display_id", display!!.display.displayId)
                put("window_id", current.windowId); put("image_width", WIDTH); put("image_height", HEIGHT)
                put("nodes", JsonArray(current.rows)); put("stable", !current.truncated); put("truncated", current.truncated)
                put("read_only", DeviceSafetyPolicy.readOnly(target, current.titles)); put("observation_mode", "background_ui_tree")
            }
            receipt().apply {
                putString("data", json.toString())
                if (image && !current.truncated && !current.secret && !current.masked) {
                    val shot = capture()
                    if (shot == null) putString("imageOmitted", "frame_unavailable_or_black") else putByteArray("image", shot)
                } else if (image) putString("imageOmitted", "incomplete_or_private_tree")
            }
        }
    }

    private fun act(request: Bundle, operation: String): Bundle {
        requireTarget()
        if (screen.isBlank() || request.getString("screen") != screen) return stale()
        if (operation == "back") {
            attempted = true
            key(KeyEvent.KEYCODE_BACK); Thread.sleep(300)
            return observe(false)
        }
        val result = tree.read(display!!.display, target) { current ->
            if (DeviceSafetyPolicy.readOnly(target, current.titles)) return@read "protected_surface"
            val id = request.getString("node").orEmpty()
            val row = current.rows.firstOrNull { it.text("node_id") == id } ?: return@read "stale_target"
            if (!BackgroundProtocol.sameTarget(request.getString("fingerprint"), row.text("fingerprint"))) return@read "stale_target"
            if (current.rows.count { it.text("fingerprint") == row.text("fingerprint") } != 1) return@read "stale_target"
            if (row["secret"] == JsonPrimitive(true)) return@read "secret_field"
            val node = current.native.getValue(id)
            if (!node.isEnabled) return@read "disabled_target"
            requireTarget()
            when (operation) {
                "tap" -> {
                    attempted = true
                    val long = request.getBoolean("long")
                    val action = if (long) AccessibilityNodeInfo.ACTION_LONG_CLICK else AccessibilityNodeInfo.ACTION_CLICK
                    val accepts = if (long) node.isLongClickable else node.isClickable
                    if (accepts) { if (!node.performAction(action)) return@read "input_not_confirmed" }
                    else {
                        val box = android.graphics.Rect().also(node::getBoundsInScreen)
                        touch(box.exactCenterX(), box.exactCenterY(), long)
                    }
                }
                "text" -> {
                    if (request.getBoolean("submitOnly")) {
                        if (Build.VERSION.SDK_INT < 30 || !node.isEditable || !node.isFocused) return@read "submission_unavailable"
                        val enter = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id
                        attempted = true
                        if (node.actionList.any { it.id == enter }) { if (!node.performAction(enter)) return@read "input_not_confirmed" }
                        else key(KeyEvent.KEYCODE_ENTER) // Background IME is hidden; dsh-Go submits by a display-scoped Enter.
                        return@read null
                    }
                    val text = request.getString("text") ?: return@read "invalid_text"
                    if (text.length > 4000 || '\u0000' in text || !node.isEditable) return@read "invalid_text"
                    if ("set_text" !in com.melo.android.device.NodeActions.read(node)) return@read "text_input_unavailable"
                    attempted = true
                    if (!node.isFocused && !node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)) return@read "input_focus_missing"
                    requireTarget()
                    if (!node.refresh()) return@read "stale_target"
                    if ("set_text" !in com.melo.android.device.NodeActions.read(node)) return@read "text_input_unavailable"
                    if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) })) return@read "input_not_confirmed"
                    val until = SystemClock.uptimeMillis() + 1500
                    while (node.refresh() && node.text?.toString().orEmpty() != text && SystemClock.uptimeMillis() < until) Thread.sleep(100)
                    if (!node.refresh() || node.text?.toString().orEmpty() != text) return@read "text_readback_mismatch"
                    requireTarget()
                    val field = com.melo.android.device.DeviceTarget(current.windowId, node.viewIdResourceName.orEmpty(), node.className?.toString().orEmpty(), "",
                        node.contentDescription?.toString().orEmpty().ifBlank { node.hintText?.toString().orEmpty() }, emptyList(), node.isClickable, node.isEditable, node.isEnabled, node.isVisibleToUser, node.isPassword, node.inputType)
                    if (field.password || DeviceSafetyPolicy.secretField(field)) return@read "secret_field"
                    if (request.getBoolean("submit")) {
                        if (Build.VERSION.SDK_INT < 30) return@read "submission_unavailable"
                        val enter = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id
                        if (node.actionList.any { it.id == enter }) { if (!node.performAction(enter)) return@read "input_not_confirmed" }
                        else key(KeyEvent.KEYCODE_ENTER)
                    }
                }
                "scroll" -> {
                    if (!node.isScrollable) return@read "not_a_list"
                    val direction = request.getString("direction")
                    val exact = when (direction) {
                        "down" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id
                        "up" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id
                        "left" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id
                        "right" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id
                        else -> return@read "invalid_direction"
                    }
                    val offered = node.actionList.map { it.id }.toSet()
                    val horizontal = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id in offered ||
                        AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id in offered || "HorizontalScrollView" in node.className.toString() || "ViewPager" in node.className.toString()
                    val generic = if (direction == "down" || direction == "right") AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                    val action = if (exact in offered) exact else if (generic in offered && (horizontal == (direction == "left" || direction == "right"))) generic else return@read "scroll_direction_unavailable"
                    attempted = true
                    if (!node.performAction(action)) return@read "scroll_not_confirmed"
                }
            }
            null
        }
        if (result == "stale_target") return stale()
        Thread.sleep(350)
        val after = observe(false)
        if (result != null) { after.putBoolean("ok", false); after.putString("code", result) }
        after.putString("effectState", if (attempted) "unknown" else "not_started")
        if (result == null) after.putString("effectState", "applied")
        return after
    }
    private fun stale() = observe(false).apply { putBoolean("ok", false); putString("code", "stale_target"); putBoolean("freshScreen", true); putString("effectState", "not_started") }

    // This code is reached only inside the shell/root UserService after BackgroundService's UID gate.
    // Lint's target-SDK restriction describes app-UID callers; actual reflection errors still fail this step.
    @android.annotation.SuppressLint("BlockedPrivateApi")
    private fun inject(event: InputEvent) {
        val id = display!!.display.displayId
        check(id != 0) { "invalid_background_display" }
        InputEvent::class.java.getDeclaredMethod("setDisplayId", Int::class.javaPrimitiveType).apply { isAccessible = true }.invoke(event, id)
        val accepted = InputManager::class.java.getMethod("injectInputEvent", InputEvent::class.java, Int::class.javaPrimitiveType)
            .invoke(context.getSystemService(InputManager::class.java), event, 2)
        check(accepted == true) { "input_not_confirmed" }
    }
    private fun touch(x: Float, y: Float, long: Boolean) {
        check(x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT) { "coordinate_outside_display" }
        val start = SystemClock.uptimeMillis()
        fun send(action: Int) { val event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, x, y, 0).apply { source = InputDevice.SOURCE_TOUCHSCREEN }; try { inject(event) } finally { event.recycle() } }
        try { send(MotionEvent.ACTION_DOWN); Thread.sleep(if (long) 650 else 60) }
        finally { send(MotionEvent.ACTION_UP) }
    }
    private fun key(code: Int) {
        val now = SystemClock.uptimeMillis()
        try { inject(KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0, 0, -1, 0, 0, InputDevice.SOURCE_KEYBOARD)) }
        finally { inject(KeyEvent(now, SystemClock.uptimeMillis(), KeyEvent.ACTION_UP, code, 0, 0, -1, 0, 0, InputDevice.SOURCE_KEYBOARD)) }
    }

    private fun capture(): ByteArray? {
        // A new surface gives a fresh frame, not one queued before the action.
        val next = ImageReader.newInstance(WIDTH, HEIGHT, PixelFormat.RGBA_8888, 2)
        display!!.surface = next.surface; reader?.close(); reader = next
        val until = SystemClock.uptimeMillis() + 2500
        while (SystemClock.uptimeMillis() < until) {
            val frame = next.acquireLatestImage()
            if (frame == null) { Thread.sleep(40); continue }
            try {
                val plane = frame.planes[0]; val paddedWidth = plane.rowStride / plane.pixelStride
                val padded = Bitmap.createBitmap(paddedWidth, HEIGHT, Bitmap.Config.ARGB_8888)
                try {
                    padded.copyPixelsFromBuffer(plane.buffer)
                    val bitmap = Bitmap.createBitmap(padded, 0, 0, WIDTH, HEIGHT)
                    try {
                        var dark = 0
                        for (y in 0 until HEIGHT step 50) for (x in 0 until WIDTH step 24) {
                            val pixel = bitmap.getPixel(x, y)
                            if (android.graphics.Color.red(pixel) < 12 && android.graphics.Color.green(pixel) < 12 && android.graphics.Color.blue(pixel) < 12) dark++
                        }
                        if (dark > 940) return null
                        val output = ByteArrayOutputStream(); bitmap.compress(Bitmap.CompressFormat.JPEG, 70, output)
                        return output.toByteArray().takeIf { it.size <= 400_000 }
                    } finally { if (bitmap !== padded) bitmap.recycle() }
                } finally { padded.recycle() }
            } finally { frame.close() }
        }
        return null
    }

    @android.annotation.SuppressLint("BlockedPrivateApi") // Task cleanup query runs under the same checked shell/root UID.
    fun release(): Bundle {
        // Both resources are attempted even if the first release throws. No result may claim success until both finish.
        val releasedId = display?.display?.displayId
        val releasedOwner = owner
        var failed = false
        try { display?.release() } catch (_: Exception) { failed = true }
        finally { try { reader?.close() } catch (_: Exception) { failed = true } }
        display = null; reader = null; owner = null; screen = ""; target = ""; targetUid = -1
        if (releasedId != null && !failed) {
            try {
                val manager = Class.forName("android.app.ActivityTaskManager").getDeclaredMethod("getService").invoke(null)
                val query = Class.forName("android.app.IActivityTaskManager").getMethod("getAllRootTaskInfosOnDisplay", Int::class.javaPrimitiveType)
                val until = SystemClock.uptimeMillis() + 1000
                while (true) {
                    val tasks = try { query.invoke(manager, releasedId) as? List<*> }
                        catch (error: java.lang.reflect.InvocationTargetException) { if (error.targetException is IllegalArgumentException) emptyList<Any>() else throw error }
                    if (tasks != null && tasks.isEmpty()) break
                    if (SystemClock.uptimeMillis() >= until) { failed = true; break }
                    Thread.sleep(50)
                }
            } catch (_: Exception) { failed = true }
        }
        return (if (failed) failure("cleanup_failed") else receipt().apply { putBoolean("released", true) })
            .apply { releasedOwner?.let { putString("owner", it) } }
    }
    private fun receipt() = Bundle().apply {
        putBoolean("ok", true); putString("revision", BackgroundProtocol.REVISION); putInt("uid", Process.myUid())
        owner?.let { putString("owner", it) }
    }
    private fun failure(code: String) = receipt().apply { putBoolean("ok", false); putString("code", code); putString("effectState", if (attempted) "unknown" else "not_started") }
    companion object { const val WIDTH = 720; const val HEIGHT = 1600 }
}
