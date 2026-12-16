package com.melo.android.device

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.Intent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import android.graphics.*
import android.hardware.display.DisplayManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.*
import android.util.Base64
import android.view.*
import android.view.accessibility.*
import android.widget.Button
import com.melo.android.MeloApplication
import com.melo.android.core.SharedCoreRuntime
import com.melo.android.core.LoopTrace
import com.melo.android.core.value
import com.melo.android.data.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.*
import java.io.ByteArrayOutputStream
import kotlin.coroutines.resume

object DeviceAccess {
    val connected = MutableStateFlow(false)
    var service: MeloAccessibilityService? = null; internal set
}

interface DeviceExecutor {
    fun cacheEnvironment(displayId: Int, packages: Set<String>): CacheEnvironment? = null
    suspend fun begin(displayId: Int, screenshots: Boolean)
    suspend fun execute(arguments: JsonObject): DeviceToolResult
    fun configureScreenshots(enabled: Boolean) { }
    fun end()
    suspend fun close() { end() }
}

// An Intent may move through more than one focused application. The new
// window can exist before Android publishes its Accessibility root. Only
// retry a missing reading. Any denial, cancellation or other error escapes.
internal suspend fun <T : Any> awaitIntentRoot(
    monotonicMillis: () -> Long = { System.nanoTime() / 1_000_000 },
    pause: suspend (Long) -> Unit = { delay(it) },
    read: () -> T?,
): T? {
    val started = monotonicMillis()
    for (attempt in 0..20) {
        currentCoroutineContext().ensureActive()
        if (attempt > 0 && monotonicMillis() - started > 3_000L) break
        read()?.let { return it }
        val remaining = 3_000L - (monotonicMillis() - started)
        if (remaining <= 0 || attempt == 20) break
        pause(minOf(150L, remaining))
    }
    return null
}

/** User-enabled Android service. No screen collection occurs outside an explicit session. */
class MeloAccessibilityService : AccessibilityService(), DeviceExecutor {
    private var authorized = false
    private var selectedDisplay = 0
    private var screenshots = true
    private var generation = 0L

    /** When the newest counted UI event arrived (elapsedRealtime ms), or MIN_VALUE when none has. */
    private var lastEventAt = Long.MIN_VALUE

    private val settleRule = DeviceSettleRule()

    /** Tells a page that animates for ever from one that is still loading; fed by onAccessibilityEvent. */
    private val animation = DeviceAnimationWatch()
    private var screenId = ""
    private var observedGeneration = -1L
    private var observedAt = 0L
    private var observedJpeg: String? = null
    private var lastScreenshotStarted = 0L
    private var windowId = -1
    private var bounds = Rect()
    private var imageWidth = 0
    private var imageHeight = 0
    private val nodes = mutableMapOf<String, AccessibilityNodeInfo>()
    private val targets = mutableMapOf<String, DeviceTarget>()
    // What the user sees while Melo works another app: status, pause, stop, and the cards that ask.
    private var board: PhoneOverlay? = null
    private var sessionApps: AppCatalog? = null
    private var lastLaunchTarget = ""
    private var lastMediaUrl = ""
    private var observedPackage = ""
    // The page in front is a permission, security or install surface: read it, never act on it.
    private var observedReadOnly = false
    private var keyboardShown = false
    // The elements of the previous screen of the same app, so that the next outline can mark what is new.
    private var outlinePackage = ""
    private var outlineKeys: Set<String>? = null
    private val mediaState by lazy { DeviceMediaState(this) }
    private var posture = "unavailable"
    private var observedLayout: String? = null
    private val hingeListener = object : SensorEventListener {
        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}
        override fun onSensorChanged(event: SensorEvent) {
            val next = hingePosture(event.values.firstOrNull())
            if (posture != next) { posture = next; invalidateObservation() }
        }
    }
    private val screenOff = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (authorized && intent?.action == Intent.ACTION_SCREEN_OFF) { (application as MeloApplication).deviceAgent.cancel(); end() }
        }
    }

    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF), Context.RECEIVER_NOT_EXPORTED)
        else registerReceiver(screenOff, IntentFilter(Intent.ACTION_SCREEN_OFF))
    }
    override fun onServiceConnected() {
        serviceInfo = serviceInfo.apply {
            eventTypes = eventTypes or AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED
            if (Build.VERSION.SDK_INT >= 33) flags = flags or android.accessibilityservice.AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR
        }
        DeviceAccess.service = this; DeviceAccess.connected.value = true
        // Read the app labels now, off the main thread, so that the first task does not wait for them.
        Thread({ runCatching { launchableApps() } }, "melo-app-labels").apply { isDaemon = true; priority = Thread.MIN_PRIORITY }.start()
        if (Build.VERSION.SDK_INT >= 30) {
            val manager = getSystemService(SensorManager::class.java)
            manager.getDefaultSensor(Sensor.TYPE_HINGE_ANGLE)?.let { sensor ->
                posture = "hinge-pending"
                manager.registerListener(hingeListener, sensor, SensorManager.SENSOR_DELAY_NORMAL)
            }
        }
    }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (authorized && event?.eventType == AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED) { mediaState.notification(event); return }
        // Background windows / our stop overlay must not invalidate the observed app.
        // Window identity and bounds are independently checked immediately before acting.
        if (event?.windowId == windowId && event.eventType in setOf(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED, AccessibilityEvent.TYPE_VIEW_SCROLLED, AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED)) {
            generation++
            val now = SystemClock.elapsedRealtime()
            // A source that has been firing without a break is animating (a map camera, a player's clock, a
            // rotating banner), not loading. Its events must not hold the settle wait open for ever, so they
            // do not count as activity. `generation` still counts them, so stale-screen detection is unchanged.
            if (!animation.onEvent(event.windowId, event.className?.toString(), event.eventType, now)) lastEventAt = now
        }
    }
    override fun onInterrupt() { (application as MeloApplication).deviceAgent.cancel(); end() }
    override fun onDestroy() {
        getSystemService(SensorManager::class.java).unregisterListener(hingeListener)
        (application as MeloApplication).deviceAgent.cancel(); end()
        if (DeviceAccess.service === this) { DeviceAccess.service = null; DeviceAccess.connected.value = false }
        unregisterReceiver(screenOff)
        super.onDestroy()
    }
    private var notifications = 4100
    /** A notification the model posts (dsh-Go's notify): its own channel, title up to 100 and text up to 2000 characters; tapping it opens Melo. */
    private fun notify(arguments: JsonObject): DeviceToolResult {
        val manager = getSystemService(android.app.NotificationManager::class.java)
        manager.createNotificationChannel(android.app.NotificationChannel("phone-notify", "手机任务通知", android.app.NotificationManager.IMPORTANCE_DEFAULT).apply { description = "Melo 操作手机时给你发的提醒" })
        if (!androidx.core.app.NotificationManagerCompat.from(this).areNotificationsEnabled() || manager.getNotificationChannel("phone-notify")?.importance == android.app.NotificationManager.IMPORTANCE_NONE)
            return DeviceToolResult.error("Melo 的通知被关掉了，发不出通知；请用户在系统设置里打开 Melo 的通知。", "notifications_off")
        val title = arguments.text("title").take(100); val body = arguments.text("text").take(2000)
        val open = android.app.PendingIntent.getActivity(this, 0, Intent(this, com.melo.android.MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT)
        manager.notify("phone-notify", notifications++, android.app.Notification.Builder(this, "phone-notify").setSmallIcon(com.melo.android.R.drawable.ic_melo)
            .setContentTitle(title).setContentText(body.take(500)).setStyle(android.app.Notification.BigTextStyle().bigText(body)).setContentIntent(open).setAutoCancel(true).build())
        return DeviceToolResult(buildJsonObject { put("ok", true); put("action", "notify"); put("effect_state", "applied"); put("notified", title.take(30)) })
    }
    /** Writes the clipboard (up to what a call may carry), or reads it (up to 20 000 characters); Android lets only the app in front read it. */
    private fun clipboard(arguments: JsonObject): DeviceToolResult {
        val clipboard = getSystemService(android.content.ClipboardManager::class.java)
        if (arguments["get"]?.jsonPrimitive?.booleanOrNull == true) {
            val held = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty()
            if (held.isEmpty()) return if ((application as MeloApplication).visible) DeviceToolResult(buildJsonObject { put("ok", true); put("action", "clipboard"); put("effect_state", "read"); put("clipboard", ""); put("hint", "The clipboard is empty.") })
                else DeviceToolResult.error("读不到剪贴板：系统只允许前台的 App 读取，Melo 现在不在前台。", "clipboard_unreadable")
            val cut = if (held.length > 20_000) (if (held[19_999].isHighSurrogate()) 19_999 else 20_000) else held.length
            return DeviceToolResult(buildJsonObject {
                put("ok", true); put("action", "clipboard"); put("effect_state", "read"); put("clipboard", ScreenMask.mask(held.take(cut)))
                if (cut < held.length) put("hint", "Only the first $cut of ${held.length} characters are shown.")
            })
        }
        clipboard.setPrimaryClip(android.content.ClipData.newPlainText("Melo", arguments.text("text")))
        return DeviceToolResult(buildJsonObject { put("ok", true); put("action", "clipboard"); put("effect_state", "applied"); put("clipboard_set", arguments.text("text").length) })
    }
    /** A short notice over the app in front after a reply ended there; tapping it opens [chatId] in Melo. */
    fun notice(title: String, body: String, chatId: String) {
        val display = getSystemService(DisplayManager::class.java).getDisplay(android.view.Display.DEFAULT_DISPLAY) ?: return
        val context = createDisplayContext(display)
        PhoneOverlay.notice(context, context.getSystemService(WindowManager::class.java), title, body) {
            runCatching { startActivity(Intent(this, com.melo.android.MainActivity::class.java).putExtra("melo_chat_id", chatId).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)) }
        }
    }
    fun displays(): List<Pair<Int, String>> = getSystemService(DisplayManager::class.java).displays.map { it.displayId to "Display ${it.displayId} · ${it.name}" }
    private fun layoutKey(displayId: Int): String? {
        val display = getSystemService(DisplayManager::class.java).getDisplay(displayId) ?: return null
        val metrics = android.util.DisplayMetrics()
        @Suppress("DEPRECATION")
        display.getRealMetrics(metrics)
        val config = createDisplayContext(display).resources.configuration
        return "$displayId|${metrics.widthPixels}x${metrics.heightPixels}|${display.rotation}|${metrics.densityDpi}|${config.fontScale}|${config.screenLayout}|$posture"
    }
    override fun cacheEnvironment(displayId: Int, packages: Set<String>): CacheEnvironment? {
        val layout = layoutKey(displayId) ?: return null
        return CacheEnvironment(layout, packages.mapNotNull { pkg ->
            runCatching {
                @Suppress("DEPRECATION")
                val info = packageManager.getPackageInfo(pkg, 0)
                pkg to info.longVersionCode
            }.getOrNull()
        }.toMap())
    }

    override suspend fun begin(displayId: Int, screenshots: Boolean) = withContext(Dispatchers.Main.immediate) {
        check(!authorized) { "已有手机助手在运行。" }
        val display = getSystemService(DisplayManager::class.java).getDisplay(displayId) ?: error("所选 Display 已断开。")
        selectedDisplay = displayId; this@MeloAccessibilityService.screenshots = screenshots
        val displayContext = createDisplayContext(display)
        board = PhoneOverlay(displayContext, displayContext.getSystemService(WindowManager::class.java)) { (application as MeloApplication).deviceAgent.cancel() }.also { it.show() }
        sessionApps = null; lastLaunchTarget = ""; lastMediaUrl = ""; outlinePackage = ""; outlineKeys = null; authorized = true; mediaState.clear(); runCatching { mediaState.select(identity(activeWindow()).packageName) }; invalidateObservation(); animation.reset(); lastEventAt = Long.MIN_VALUE
    }
    override fun end() {
        authorized = false; mediaState.clear(); sessionApps = null; lastLaunchTarget = ""; lastMediaUrl = ""; outlinePackage = ""; outlineKeys = null; invalidateObservation(); animation.reset(); lastEventAt = Long.MIN_VALUE
        board?.close(); board = null
    }
    override fun configureScreenshots(enabled: Boolean) { checkSession(); screenshots = enabled; invalidateObservation() }
    private fun invalidateObservation() {
        screenId = ""; observedJpeg = null; observedLayout = null; nodes.values.forEach { @Suppress("DEPRECATION") it.recycle() }; nodes.clear(); targets.clear()
    }
    private suspend fun checkStepAuthority() {
        if (!deviceStepAllowed()) throw DeviceExecutionException("device_scope_changed", "此步骤的任务、脚本版本或手机授权已改变，未继续。")
    }
    private fun checkSession() {
        check(authorized) { "手机助手尚未开始，或已停止。" }
        check(!getSystemService(KeyguardManager::class.java).isKeyguardLocked) { "手机已锁屏，请解锁后重新开始。" }
        check(getSystemService(DisplayManager::class.java).getDisplay(selectedDisplay) != null) { "所选 Display 已断开。" }
    }
    private fun readableWindows(): List<AccessibilityWindowInfo> {
        val windows = if (Build.VERSION.SDK_INT >= 30) windowsOnAllDisplays[selectedDisplay].orEmpty() else windows
        val states = windows.map { window ->
            val root = window.root
            val visible = try { root?.isVisibleToUser == true } finally { @Suppress("DEPRECATION") root?.recycle() }
            DeviceWindowState(window.id, window.isFocused, window.isActive, window.layer, visible,
                window.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY || window.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD)
        }
        val byId = windows.associateBy { it.id }
        return DeviceWindowPolicy.observationOrder(states).mapNotNull(byId::get)
    }
    private fun activeWindow(): AccessibilityWindowInfo = readableWindows().firstOrNull()
            ?: error("无法读取此 Display 的窗口，请让目标 App 保持可见。")
    private fun identity(window: AccessibilityWindowInfo): DeviceWindowIdentity {
        val rect = Rect().also(window::getBoundsInScreen)
        return DeviceWindowIdentity(window.id, window.root?.packageName?.toString().orEmpty(), listOf(rect.left, rect.top, rect.right, rect.bottom))
    }
    private fun selectedWindow(id: Int?): AccessibilityWindowInfo {
        val windows = readableWindows()
        val active = windows.firstOrNull() ?: error("无法读取此 Display 的窗口，请让目标 App 保持可见。")
        if (id == null || id == active.id) return active
        return windows.firstOrNull { it.id == id && it.type == AccessibilityWindowInfo.TYPE_APPLICATION && DeviceWindowPolicy.sameApp(identity(active), identity(it)) }
            ?: throw DeviceExecutionException("stale_screen", "所选窗口已不可见或不属于前台 App，请重新 observe。")
    }
    private fun requireFresh(arguments: JsonObject, contentSensitive: Boolean = true) {
        if (observedLayout != layoutKey(selectedDisplay)) throw DeviceExecutionException("stale_screen", "显示布局或折叠姿态已改变，请重新 observe。")
        if (arguments.text("screen_id") != screenId || screenId.isBlank()) throw DeviceExecutionException("stale_screen", "screen_id 不对应最近的 observation，请重新 observe。")
        if (SystemClock.elapsedRealtime() - observedAt >= 90_000) throw DeviceExecutionException("stale_screen", "observation 已超过 90 秒，请重新 observe。")
        if (contentSensitive && observedGeneration != generation) throw DeviceExecutionException("stale_screen", "窗口内容已变化，请重新观察目标。")
        val current = selectedWindow(windowId); val currentBounds = Rect().also(current::getBoundsInScreen)
        if (current.id != windowId || currentBounds != bounds) throw DeviceExecutionException("stale_screen", "窗口或尺寸已改变，请重新 observe。")
    }
    private suspend fun requireCoordinateFresh(arguments: JsonObject) {
        checkSession(); requireFresh(arguments, false); point(arguments, "x", "y")
        if (observedGeneration == generation) return
        // Tree-backed coordinates use the same identity checks as node taps.
        val (nativeX, nativeY) = point(arguments, "x", "y")
        val treeTarget = targets.entries.filter { (_, target) ->
            val b = target.bounds
            target.clickable && listOf(target.text, target.description, target.viewId).any(String::isNotBlank) &&
                nativeX >= b[0] && nativeX < b[2] && nativeY >= b[1] && nativeY < b[3]
        }.minByOrNull { (_, target) -> val b = target.bounds; (b[2] - b[0]).toLong() * (b[3] - b[1]) }
        if (treeTarget != null && runCatching { freshNode(JsonObject(arguments + ("node_id" to JsonPrimitive(treeTarget.key)))) }.isSuccess) return
        val original = observedJpeg ?: throw DeviceExecutionException("stale_screen", "窗口持续变化且缺少截图，无法核对坐标目标。")
        val current = try { screenshot(windowId).first } catch (e: CancellationException) { throw e } catch (_: Exception) { throw DeviceExecutionException("stale_screen", "无法取得当前目标区域截图，请重新观察。") }
        checkSession(); requireFresh(arguments, false)
        val same = withContext(Dispatchers.Default) {
            fun patch(encoded: String): IntArray? {
                val bytes = Base64.decode(encoded, Base64.NO_WRAP)
                val bitmap = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return null
                try {
                    if (bitmap.width != imageWidth || bitmap.height != imageHeight) return null
                    val x = number(arguments, "x", -1); val y = number(arguments, "y", -1)
                    val radius = (minOf(imageWidth, imageHeight) / 40).coerceIn(16, 32)
                    val left = (x - radius).coerceAtLeast(0); val top = (y - radius).coerceAtLeast(0)
                    val right = (x + radius).coerceAtMost(bitmap.width); val bottom = (y + radius).coerceAtMost(bitmap.height)
                    if (right - left < 16 || bottom - top < 16) return null
                    val crop = Bitmap.createBitmap(bitmap, left, top, right-left, bottom-top)
                    val sample = Bitmap.createScaledBitmap(crop, CoordinateAnchor.SIDE, CoordinateAnchor.SIDE, true)
                    try { return IntArray(CoordinateAnchor.SIDE * CoordinateAnchor.SIDE).also { sample.getPixels(it, 0, CoordinateAnchor.SIDE, 0, 0, CoordinateAnchor.SIDE, CoordinateAnchor.SIDE) } }
                    finally { if (sample !== crop) sample.recycle(); if (crop !== bitmap) crop.recycle() }
                } finally { bitmap.recycle() }
            }
            val before = patch(original); val after = patch(current)
            before != null && after != null && CoordinateAnchor.matches(before, after)
        }
        // Comparing image patches above suspends twice. Keep an expired
        // lease from dispatching a gesture after that work completes.
        checkStepAuthority()
        checkSession(); requireFresh(arguments, false)
        if (!same) throw DeviceExecutionException("stale_screen", "点击目标区域已变化或缺少稳定视觉特征，未执行点击，请重新定位。")
    }
    private fun accessibleDescription(node: AccessibilityNodeInfo): String {
        node.contentDescription?.toString()?.takeIf(String::isNotBlank)?.let { return it }
        val label = node.labeledBy
        val labelText = try { label?.text?.toString() } finally { @Suppress("DEPRECATION") label?.recycle() }
        return labelText?.takeIf(String::isNotBlank) ?: node.hintText?.toString().orEmpty()
    }
    private fun target(node: AccessibilityNodeInfo): DeviceTarget {
        val rect = Rect().also(node::getBoundsInScreen)
        return DeviceTarget(node.windowId, node.viewIdResourceName.orEmpty(), node.className?.toString().orEmpty(), node.text?.toString().orEmpty(), accessibleDescription(node),
            listOf(rect.left, rect.top, rect.right, rect.bottom), node.isClickable, node.isEditable, node.isEnabled, node.isVisibleToUser, node.isPassword, node.inputType)
    }
    private fun freshNode(arguments: JsonObject): AccessibilityNodeInfo {
        val id = arguments.text("node_id")
        val node = nodes[id] ?: throw DeviceExecutionException("stale_target", "节点不存在，请重新 observe。")
        if (!node.refresh() || !DeviceTargetPolicy.unchanged(targets[id], target(node))) throw DeviceExecutionException("stale_target", "目标节点已改变，请重新观察并定位；不会点击替代节点。")
        return node
    }
    private fun focusedImeAction(node: AccessibilityNodeInfo): Int? {
        if (!authorized || Build.VERSION.SDK_INT < 33 || !node.isFocused || !node.isEditable || node.isPassword) return null
        if (readableWindows().none { it.id == node.windowId && it.isFocused }) return null
        val editor = inputMethod?.currentInputEditorInfo ?: return null
        if (editor.packageName != node.packageName?.toString()) return null
        return editor.imeOptions and android.view.inputmethod.EditorInfo.IME_MASK_ACTION
    }
    private fun browserPackages() = packageManager.queryIntentActivities(
        Intent(Intent.ACTION_VIEW, android.net.Uri.parse("https://example.com")).addCategory(Intent.CATEGORY_BROWSABLE), 0,
    ).map { it.activityInfo.packageName }.toSet()
    private fun browserAddress(node: AccessibilityNodeInfo): Boolean {
        val owner = node.packageName?.toString().orEmpty()
        val viewId = node.viewIdResourceName.orEmpty()
        if (viewId.substringAfterLast('/') !in setOf("url_bar", "urlbar_edit_text", "mozac_browser_toolbar_url_view")) return false
        return DeviceTargetPolicy.browserAddress(viewId, owner, browserPackages())
    }
    private suspend fun confirm(arguments: JsonObject, node: AccessibilityNodeInfo?, force: Boolean = false): Boolean {
        if (!force && !DeviceTargetPolicy.needsConfirmation(arguments.text("action"), node?.let(::target))) return true
        val label = node?.let { it.text?.toString()?.takeIf(String::isNotBlank) ?: it.contentDescription?.toString()?.takeIf(String::isNotBlank) ?: it.viewIdResourceName.orEmpty() }
            ?.filterNot(Char::isISOControl)?.take(60)
        val actionDescription = if (node == null) "点击坐标 (${arguments.text("x")}, ${arguments.text("y")}) / ${imageWidth}×${imageHeight}"
            else "点击「${label.orEmpty()}」"
        return confirmStep(actionDescription)
    }
    /** Background steps use the same user-only card as foreground steps; permission never lives in screen text. */
    internal suspend fun confirmStep(actionDescription: String): Boolean {
        val agent = (application as MeloApplication).deviceAgent
        return coroutineScope {
            val reply = async(start = CoroutineStart.UNDISPATCHED) { agent.requestApproval(actionDescription) }
            val pending = agent.runtime.value.approval ?: error("确认请求无法创建。")
            // Answered on the card over the app in front, or in Melo; 30 s without an answer is a no.
            val card = launch {
                when (board?.ask("Melo 需要你确认", "$actionDescription？\n30 秒内不选就算拒绝。", listOf("停止", "拒绝", "允许"), 30_000)) {
                    2 -> agent.confirmApproval(pending.id, true)
                    0 -> { agent.confirmApproval(pending.id, false); agent.cancel() }
                    else -> agent.confirmApproval(pending.id, false)
                }
            }
            try { reply.await() } finally { card.cancel(); reply.cancel() }
        }
    }
    internal suspend fun prepareBackgroundStep(description: String): Boolean {
        checkSession()
        board?.awaitTypingIdle()
        if (board?.awaitRunning() == false) return false
        board?.status(description)
        return true
    }
    internal fun isPhonePaused() = board?.isPaused() == true
    internal fun noteBackgroundStep(description: String) { board?.step(description) }
    internal fun hasPhoneMessage() = board?.hasSaid() == true
    internal fun foregroundPackage(): String { checkSession(); return identity(activeWindow()).packageName }
    internal fun foregroundWindow(): DeviceForegroundWindow {
        checkSession()
        val current = readableWindows().firstOrNull()
        return DeviceForegroundWindow(
            current?.root?.packageName?.toString().orEmpty(),
            blockingSystem = current?.isFocused == true && current.type == AccessibilityWindowInfo.TYPE_SYSTEM,
            focusedApplication = current?.isFocused == true && current.type == AccessibilityWindowInfo.TYPE_APPLICATION
        )
    }
    internal fun backgroundFeedback(data: JsonObject): JsonObject {
        val said = board?.drainSaid().orEmpty()
        return if (said.isEmpty()) data else JsonObject(data + ("user_said" to JsonArray(said.map(::JsonPrimitive))))
    }
    private fun coordinateCommitTarget(arguments: JsonObject): AccessibilityNodeInfo? {
        val (x, y) = point(arguments, "x", "y")
        val candidate = targets.entries.filter { (_, target) ->
            val box = target.bounds
            x >= box[0] && x < box[2] && y >= box[1] && y < box[3] && DeviceTargetPolicy.needsConfirmation("tap", target)
        }.minByOrNull { (_, target) -> val b = target.bounds; (b[2] - b[0]).toLong() * (b[3] - b[1]) } ?: return null
        return freshNode(JsonObject(arguments + ("node_id" to JsonPrimitive(candidate.key))))
    }
    /** The editor's own Enter / Search / Send. Null when it was pressed, otherwise the receipt that says why not. */
    private suspend fun submit(arguments: JsonObject, start: AccessibilityNodeInfo, observedTarget: Boolean): DeviceToolResult? {
        if (Build.VERSION.SDK_INT < 30) return DeviceToolResult.error("此系统不支持输入框提交；请使用页面上可见的搜索按钮。", "submission_unavailable")
        var node = start
        fun submission(current: AccessibilityNodeInfo): AccessibilityNodeInfo.AccessibilityAction? = current.actionList.firstOrNull { it.id == AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id }
        val submit = submission(node)
        if (!node.isEditable || !node.isFocused || submit == null) return DeviceToolResult.error("当前节点未暴露输入框提交；请点击输入框后重新观察，或使用可见搜索按钮。", "submission_unavailable")
        val label = submit.label?.toString().orEmpty()
        val imeAction = focusedImeAction(node)
        if (DeviceTargetPolicy.submitNeedsConfirmation(label, node.inputType, browserAddress(node), imeAction) && !confirm(arguments, node, force = true)) return DeviceToolResult.error("本步提交未获允许，已停止。", "user_declined")
        checkStepAuthority()
        checkSession(); requireFresh(arguments, false)
        // A field this same call has just filled no longer equals its observed target; it is still the same node.
        if (observedTarget) node = freshNode(arguments) else if (!node.refresh()) return DeviceToolResult.error("输入框已改变，未提交。", "stale_target")
        val fresh = submission(node)
        if (!node.isEditable || !node.isFocused || fresh == null || fresh.label?.toString().orEmpty() != label || focusedImeAction(node) != imeAction) return DeviceToolResult.error("输入框提交动作已改变，请重新 observe。", "stale_target")
        if (!node.performAction(fresh.id)) return DeviceToolResult.error("App 拒绝输入框提交；请使用可见搜索按钮，勿重复相同提交。", "submission_failed")
        return null
    }
    /**
     * The node action that moves a list so that content further [direction] comes into view, or null
     * when the node offers none that is certain to go that way.
     */
    private fun scrollAction(node: AccessibilityNodeInfo, direction: String): Int? {
        val offered = node.actionList.map { it.id }.toSet()
        val exact = when (direction) {
            "down" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id
            "up" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id
            "right" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id
            else -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id
        }
        if (exact in offered) return exact
        // Forward and backward follow the list's own axis. Without a directional action the axis is
        // unknown, so they stand in only for the common vertical case.
        val sideways = setOf(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id, AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id).any { it in offered }
        if (sideways || direction !in setOf("down", "up")) return null
        return (if (direction == "down") AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD).takeIf { it in offered }
    }
    /** Which ways a list says it can move now, as dsh-Go reads its scroll actions: "down", "up/down", "left/right"… */
    private fun scrollWays(node: AccessibilityNodeInfo): String {
        val offered = node.actionList.map { it.id }.toSet()
        fun has(action: AccessibilityNodeInfo.AccessibilityAction) = action.id in offered
        val sideways = has(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT) || has(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT) ||
            node.className?.toString().orEmpty().let { "HorizontalScrollView" in it || "ViewPager" in it }
        val forward = AccessibilityNodeInfo.ACTION_SCROLL_FORWARD in offered; val backward = AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD in offered
        val ways = listOfNotNull(
            "up".takeIf { has(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP) || backward && !sideways },
            "down".takeIf { has(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN) || forward && !sideways },
            "left".takeIf { has(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT) || backward && sideways },
            "right".takeIf { has(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT) || forward && sideways })
        return ways.joinToString("/")
    }
    /**
     * One screen sample for [DeviceSettle]: the stability hash of what is on screen and whether the page still
     * shows a loading indicator, from a fresh read of the node tree.
     *
     * Every failure becomes `truncated = true` rather than an exception. A settle is only a wait; if the tree
     * cannot be read it must fall back to waiting, never turn the action into a failure. `truncated` samples
     * are not trusted by [DeviceSettle], so the wait then runs to the cap exactly as it did before.
     */
    private fun scanScreen(deadline: Long): DeviceScreenSample {
        var hash = 0
        var busy = false
        var truncated = false
        try {
            val window = selectedWindow(null)
            val root = window.root ?: return DeviceScreenSample(0, busy = false, truncated = true)
            val frame = Rect().also(window::getBoundsInScreen)
            hash = DeviceScreenHash.start(root.packageName?.toString(), keyboardShown)
            var visited = 0
            fun visit(node: AccessibilityNodeInfo, depth: Int) {
                if (SystemClock.elapsedRealtime() >= deadline) { truncated = true; return }
                if (++visited > MAX_VISITED || depth > MAX_DEPTH || !node.isVisibleToUser) return
                val rect = Rect().also(node::getBoundsInScreen)
                if (!Rect.intersects(frame, rect)) return
                val text = node.text?.toString()
                val description = node.contentDescription?.toString()
                val cls = node.className?.toString()
                if (!busy && DeviceScreenBusy.looksLoading(cls, text, description, node.rangeInfo != null)) busy = true
                val actionable = node.isClickable || node.isEditable || node.isScrollable || node.isCheckable
                hash = DeviceScreenHash.mix(
                    hash, cls, text?.ifBlank { null } ?: description,
                    DeviceScreenHash.flags(
                        clickable = node.isClickable, editable = node.isEditable, scrollable = node.isScrollable,
                        checked = node.isChecked, enabled = node.isEnabled, focused = node.isFocused,
                        selected = node.isSelected,
                    ),
                    actionable,
                )
                for (i in 0 until minOf(node.childCount, 200)) {
                    if (visited >= MAX_VISITED || truncated) break
                    val child = node.getChild(i) ?: continue
                    try { visit(child, depth + 1) } finally { @Suppress("DEPRECATION") child.recycle() }
                }
            }
            visit(root, 0)
        } catch (_: Throwable) {
            // A node recycled under us, a window that went away, a dead system service: all mean "no evidence".
            truncated = true
        }
        return DeviceScreenSample(hash, busy, truncated)
    }

    /**
     * The wait after an action. Until 2026-11 this was an unconditional `delay(650)`: too long for a screen
     * that is already done, and no help at all for one still fetching content. It now ends as soon as the UI
     * says it has settled, and never later than the 650 ms it replaces (see [DeviceSettleRule]).
     *
     * `baseline` is deliberately not passed. It would let [DeviceSettle] refuse an early STABLE on a screen
     * that still looks exactly like the one the action was aimed at, but computing it is not cheap here:
     * `observe()`'s own walk applies `MAX_EXPORTED`, [ScreenMask] and the secret-field blanking, so its hash
     * would not be comparable with [scanScreen]'s, and reproducing those rules in both places is a drift
     * waiting to happen. Walking the tree again before every action costs about 140 ms (11-14 measurement:
     * "only reading one screen, about 0.14 s native"), which is a fifth of the whole budget.
     *
     * What covers the gap meanwhile: [DeviceSettle] only samples once a UI event has arrived, so a screen
     * that has not changed at all takes the NO_CHANGE path instead, and content that is still arriving makes
     * consecutive samples differ, which is exactly what stops STABLE. Add a baseline when a device benchmark
     * shows the remaining case is real.
     */
    private suspend fun settleAfterAction(): DeviceSettleOutcome = DeviceSettle.settle(
        rule = settleRule,
        clock = SystemClock::elapsedRealtime,
        lastEvent = { lastEventAt.takeIf { it != Long.MIN_VALUE } },
        waitForChange = true,
        animatedSince = animation::animatingSince,
        sample = { deadline -> scanScreen(deadline) },
        pause = { delay(it) },
    )

    /** Until the observed window has had no content event for [quietMs], waiting at most [firstMs] for the first one and [maxMs] in all. */
    private suspend fun settle(firstMs: Long = 1200, quietMs: Long = 350, maxMs: Long = 3000) {
        val start = SystemClock.elapsedRealtime(); val first = generation
        while (generation == first && SystemClock.elapsedRealtime() - start < firstMs) delay(50)
        var seen = generation; var quiet = SystemClock.elapsedRealtime()
        while (SystemClock.elapsedRealtime() - start < maxMs) {
            delay(50)
            if (generation != seen) { seen = generation; quiet = SystemClock.elapsedRealtime() } else if (SystemClock.elapsedRealtime() - quiet >= quietMs) return
        }
    }
    /** Whether a list tells the system which ways it can scroll. One that does and offers no action for a direction is at its end there. */
    private fun reportsScrolling(node: AccessibilityNodeInfo): Boolean = node.actionList.any { it.id in setOf(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD, AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD,
        AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id, AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id,
        AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id, AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id) }
    /** One line per row of a list: the visible texts inside each child, never a password field's. */
    private fun rows(list: AccessibilityNodeInfo): List<String> {
        fun texts(node: AccessibilityNodeInfo, depth: Int, into: MutableList<String>) {
            if (depth > 12 || into.size >= 24 || !node.isVisibleToUser || node.isPassword) return
            for (value in listOf(node.text?.toString().orEmpty(), node.contentDescription?.toString().orEmpty())) {
                val flat = value.replace(Regex("\\s+"), " ").trim()
                if (flat.isNotEmpty() && into.none { it == flat || flat.length >= 3 && flat in it }) into += flat.take(160)
            }
            for (i in 0 until minOf(node.childCount, 60)) { val child = node.getChild(i) ?: continue; try { texts(child, depth + 1, into) } finally { @Suppress("DEPRECATION") child.recycle() } }
        }
        val found = mutableListOf<String>()
        fun children(parent: AccessibilityNodeInfo, descend: Boolean) {
            for (i in 0 until minOf(parent.childCount, 200)) {
                val child = parent.getChild(i) ?: continue
                try {
                    // Some lists keep all their rows in one inner box.
                    if (descend && parent.childCount == 1 && child.childCount > 1) { children(child, false); return }
                    val parts = mutableListOf<String>(); texts(child, 0, parts)
                    if (parts.isNotEmpty()) found += parts.joinToString(" · ").take(400)
                } finally { @Suppress("DEPRECATION") child.recycle() }
            }
        }
        children(list, true)
        return found
    }
    /** The user does one step himself. True to go on, false to stop, null when nobody answered in time. */
    private suspend fun handoff(reason: String): Boolean? {
        val agent = (application as MeloApplication).deviceAgent
        val clean = reason.filterNot(Char::isISOControl).take(120)
        return coroutineScope {
            val reply = async(start = CoroutineStart.UNDISPATCHED) { agent.requestHandoff(clean, HANDOFF_MS) }
            val pending = agent.runtime.value.approval ?: error("交接请求无法创建。")
            val card = launch {
                when (board?.ask("交给你操作", "$clean\n做完后点「继续」，Melo 接着做。", listOf("停止", "继续"), HANDOFF_MS)) {
                    1 -> agent.confirmApproval(pending.id, true)
                    0 -> agent.confirmApproval(pending.id, false)
                    else -> Unit
                }
            }
            try { reply.await() } finally { card.cancel(); reply.cancel() }
        }
    }
    override suspend fun execute(arguments: JsonObject): DeviceToolResult = withContext(Dispatchers.Main.immediate) {
        val action = arguments.text("action")
        val label = targets[arguments.text("node_id")]?.let { it.text.ifBlank { it.description } }
        val shown = board
        if (shown != null) {
            shown.awaitTypingIdle()
            if (!shown.awaitRunning()) return@withContext DeviceToolResult.error("任务被暂停，10 分钟内没有继续；这一步没有执行。", "paused")
            shown.status(PhoneOverlay.describe(action, arguments, label))
        }
        val result = perform(arguments)
        if (shown != null && action !in setOf("observe", "wait")) shown.step(PhoneOverlay.describe(action, arguments, label) + if (result.ok) "" else " · 没有成功")
        // What the user typed on the card reaches the model with this result, once.
        val said = shown?.drainSaid().orEmpty()
        if (said.isEmpty()) result else DeviceToolResult(JsonObject(result.data + ("user_said" to JsonArray(said.map(::JsonPrimitive)))), result.jpeg)
    }
    private suspend fun perform(arguments: JsonObject): DeviceToolResult = withContext(Dispatchers.Main.immediate) {
        var applied = false
        try {
            checkStepAuthority()
            checkSession(); DeviceTools.validate(arguments)
            val action = arguments.text("action")
            var launchTarget: String? = null
            var launchDispatched = false
            var intentFrom = ""; var intentHandler: String? = null; var intentAt = 0L
            var openedLink: JsonObject? = null
            // What this action adds to the receipt beside the fresh screen.
            val notes = mutableMapOf<String, JsonElement>()
            val keysBefore = outlineKeys
            val packageBefore = observedPackage; val keyboardBefore = keyboardShown
            require(action != "finish") { "finish 由任务循环校验，不能直接操作设备。" }
            if (action == "list_apps") return@withContext DeviceToolResult(catalog().page(arguments.text("query"), number(arguments, "offset", 0), number(arguments, "limit", AppCatalog.DEFAULT_PAGE_SIZE)))
            if (action == "notify") return@withContext notify(arguments)
            if (action == "clipboard") return@withContext clipboard(arguments)
            // Home never targets content. Melo's own progress updates must not
            // prevent leaving its window; keep screen identity/age/window checks.
            val contentSensitive = action == "swipe"
            // A system key pressed without a screen names no target on it.
            val untargeted = action in setOf("home", "recents", "notifications") && arguments.text("screen_id").isBlank()
            if (action == "tap" && arguments.text("node_id").isBlank()) requireCoordinateFresh(arguments)
            else if (!untargeted && action !in setOf("observe", "open_app", "open_link", "wait", "intent", "handoff")) requireFresh(arguments, contentSensitive)
            if (action in setOf("tap", "type_text", "submit_input", "swipe", "scroll", "collect") && observedReadOnly)
                return@withContext DeviceToolResult.error(DeviceSafetyPolicy.READ_ONLY, "protected_surface")
            val launchOrigin = if (action == "open_app" || action == "open_link") foregroundWindow().packageName else ""
            when (action) {
                "open_link" -> {
                    val link = SharedCoreRuntime.open(this@MeloAccessibilityService).use { runtime ->
                        runtime.value("mediaLink", buildJsonObject { put("url", arguments.text("url")) }).jsonObject
                    }
                    if (link["ok"]?.jsonPrimitive?.booleanOrNull != true) return@withContext DeviceToolResult(link)
                    launchTarget = link.text("packageName"); mediaState.select(launchTarget)
                    if (arguments.text("package_name").isNotBlank() && arguments.text("package_name") != launchTarget)
                        return@withContext DeviceToolResult.error("视频来源与目标 App 不一致，未打开。", "media_package_mismatch")
                    if (lastLaunchTarget != launchTarget || lastMediaUrl != link.text("url") || identity(activeWindow()).packageName != launchTarget) {
                        val intent = Intent(Intent.ACTION_VIEW, android.net.Uri.parse(link.text("url")))
                            .addCategory(Intent.CATEGORY_BROWSABLE).setPackage(launchTarget).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        val options = android.app.ActivityOptions.makeBasic().apply { launchDisplayId = selectedDisplay }
                        checkStepAuthority()
                        checkSession()
                        try { startActivity(intent, options.toBundle()) }
                        catch (_: android.content.ActivityNotFoundException) {
                            return@withContext DeviceToolResult.error("指定媒体 App 未安装或不支持该视频链接；未打开浏览器或替代 App。", "media_app_unavailable")
                        }
                        launchDispatched = true
                    }
                    lastMediaUrl = link.text("url"); lastLaunchTarget = launchTarget; openedLink = link
                }
                "open_app" -> {
                    lastMediaUrl = ""
                    val requestedPackage = arguments.text("package_name")
                    // An exact cached package needs only a scoped launcher query.
                    // Never store this subset as the session's full app catalog.
                    val apps = if (sessionApps == null && requestedPackage.matches(Regex("[A-Za-z0-9_.]+"))) {
                        val scoped = AppCatalog(packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(requestedPackage), 0)
                            .map { LaunchableApp(it.activityInfo.packageName, it.loadLabel(packageManager).toString(), listOf(it.activityInfo.applicationInfo.loadLabel(packageManager).toString())) })
                        if (scoped.exactPackage(requestedPackage).isNotEmpty()) scoped else catalog()
                    } else catalog()
                    // "Booking.com" reads like a package and is an app's name.
                    val candidates = if (requestedPackage.isNotBlank()) apps.exactPackage(requestedPackage).ifEmpty { if (arguments.text("app_name").isBlank()) apps.exactName(requestedPackage) else emptyList() }
                        else apps.exactName(arguments.text("app_name")).ifEmpty { apps.exactPackage(arguments.text("app_name")) }
                    if (candidates.size != 1) return@withContext apps.openFailure(arguments.text("package_name"), arguments.text("app_name"), candidates.size > 1)
                    launchTarget = candidates.single().packageName; mediaState.select(launchTarget)
                    if (DeviceSafetyPolicy.protectedApp(launchTarget)) return@withContext DeviceToolResult.error(DeviceSafetyPolicy.PROTECTED_APP, "protected_app")
                    // A first launch may intentionally return from a detail page to the app entry.
                    // A repeated launch without navigation must not restart an already visible app.
                    if (lastLaunchTarget != launchTarget || identity(activeWindow()).packageName != launchTarget) {
                        val intent = packageManager.getLaunchIntentForPackage(launchTarget) ?: error("该 App 没有可启动入口。")
                        val options = android.app.ActivityOptions.makeBasic().apply { launchDisplayId = selectedDisplay }
                        startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), options.toBundle())
                        launchDispatched = true
                    }
                    lastLaunchTarget = launchTarget
                }
                "intent" -> {
                    var request = arguments
                    val named = arguments.text("app_name")
                    if (arguments.text("package_name").isBlank() && named.isNotBlank()) {
                        val matches = catalog().exactName(named).ifEmpty { catalog().exactPackage(named) }
                        if (matches.size != 1) return@withContext catalog().openFailure("", named, matches.size > 1)
                        request = JsonObject(arguments + ("package_name" to JsonPrimitive(matches.single().packageName)))
                    }
                    val options = android.app.ActivityOptions.makeBasic().apply { launchDisplayId = selectedDisplay }
                    intentFrom = runCatching { identity(activeWindow()).packageName }.getOrDefault("")
                    val started = DeviceIntents.build(request).any { intent ->
                        try {
                            // The app the system routes it to; none when the system asks the user to choose.
                            intentHandler = packageManager.resolveActivity(intent, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName?.takeUnless { it == "android" }
                            if (request.text("kind") == "browser") {
                                val handler = intentHandler ?: return@any false
                                if (handler !in browserPackages()) return@any false
                                intent.setPackage(handler)
                            }
                            intentHandler?.let { if (DeviceSafetyPolicy.protectedApp(it)) throw DeviceExecutionException("protected_app", DeviceSafetyPolicy.PROTECTED_APP) }
                            checkSession()
                            startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), options.toBundle()); intentAt = SystemClock.elapsedRealtime(); true
                        }
                        catch (_: android.content.ActivityNotFoundException) { false }
                        catch (_: SecurityException) { false }
                    }
                    if (!started) return@withContext DeviceToolResult.error("这台手机上没有 App 能接这个请求；未执行。可以改用界面操作。", "intent_unavailable")
                    launchDispatched = true; lastLaunchTarget = ""; lastMediaUrl = ""
                    notes["intent_kind"] = JsonPrimitive(arguments.text("kind"))
                    notes["hint"] = JsonPrimitive("The request was handed to the app that handles it. That app decides what happens next: read the returned screen before claiming anything is done.")
                }
                "handoff" -> when (handoff(arguments.text("reason"))) {
                    true -> notes["hint"] = JsonPrimitive("The user says the step is done. Check the returned screen before going on.")
                    false -> return@withContext DeviceToolResult.error("用户没有继续，已停止。", "user_declined")
                    null -> return@withContext DeviceToolResult.error("等待用户操作超时，未继续。", "handoff_timeout")
                }
                "tap" -> {
                    val nodeId = arguments.text("node_id")
                    val long = arguments["long"]?.jsonPrimitive?.booleanOrNull == true
                    val press = if (long) ViewConfiguration.getLongPressTimeout() + 250L else 60L
                    if (nodeId.isNotBlank()) {
                        var node = freshNode(arguments)
                        if (!confirm(arguments, node)) return@withContext DeviceToolResult.error("本步操作未获允许，已停止。", "user_declined")
                        checkStepAuthority()
                        checkSession(); requireFresh(arguments, false); node = freshNode(arguments)
                        // As dsh-Go's Actuator does: a node that takes the click gets it, and a refusal is reported,
                        // not followed by a second tap by gesture; a text inside a tappable row gives the click to
                        // that row; only what neither offers is tapped by a gesture at its centre.
                        val click = if (long) AccessibilityNodeInfo.ACTION_LONG_CLICK else AccessibilityNodeInfo.ACTION_CLICK
                        fun takes(candidate: AccessibilityNodeInfo) = candidate.isEnabled && if (long) candidate.isLongClickable else candidate.isClickable
                        val rect = Rect().also(node::getBoundsInScreen)
                        val row = if (takes(node)) node else generateSequence(node.parent) { it.parent }.take(4)
                            .firstOrNull { takes(it) && Rect().also(it::getBoundsInScreen).contains(rect.centerX(), rect.centerY()) }
                        if (row != null) { InjectGuard.mark(0); if (!row.performAction(click)) notes["confirmed"] = JsonPrimitive(false) }
                        else { require(rect.intersect(bounds)) { "节点不在当前窗口内。" }; gesture(rect.exactCenterX(), rect.exactCenterY(), duration = press, verify = { checkSession(); requireFresh(arguments, false); freshNode(arguments) }) }
                    } else {
                        // Validate coordinates before asking; approval never bypasses freshness.
                        point(arguments, "x", "y")
                        if (!confirm(arguments, coordinateCommitTarget(arguments))) return@withContext DeviceToolResult.error("本步操作未获允许，已停止。", "user_declined")
                        checkStepAuthority()
                        checkSession(); requireFresh(arguments, false)
                        val (x, y) = point(arguments, "x", "y"); gesture(x, y, duration = press, verify = { requireCoordinateFresh(arguments) })
                    }
                }
                "type_text" -> {
                    val requestedId = arguments.text("node_id")
                    val resolvedId = if (requestedId.isNotBlank()) requestedId else {
                        nodes.entries.singleOrNull { (_, n) -> n.isEditable && n.isEnabled && n.isFocused }?.key
                            ?: throw DeviceExecutionException("stale_target", "没有唯一已聚焦的输入框，请重新观察并提供具体元素编号。")
                    }
                    val resolvedArgs = if (requestedId == resolvedId) arguments else JsonObject(arguments + ("node_id" to JsonPrimitive(resolvedId)))
                    var node = freshNode(resolvedArgs)
                    require(node.isEditable) { "该节点不可编辑。" }
                    val targetMeta = targets.getValue(resolvedId)
                    if (DeviceSafetyPolicy.secretField(targetMeta)) return@withContext DeviceToolResult.error(DeviceSafetyPolicy.SECRET_FIELD, "secret_field")
                    if ("set_text" !in NodeActions.read(node)) throw DeviceExecutionException("text_input_unavailable", "当前控件未提供整段文字写入，未修改内容。请根据返回的新观察选择可用控件，不要重复输入。")
                    // Only an explicitly named input can request focus. A click
                    // has its own permission, observation and effect receipt.
                    if (!node.isFocused && requestedId.isNotBlank() && node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)) delay(150)
                    checkStepAuthority()
                    checkSession()
                    requireFresh(resolvedArgs, false)
                    node = freshNode(resolvedArgs)
                    if (!node.isFocused || readableWindows().none { it.id == node.windowId && it.isFocused }) {
                        return@withContext DeviceToolResult.error("输入框没有 Focus，未修改文字。请先 tap 此输入框并使用返回的新 screen_id 和 node_id。", "input_not_focused")
                    }
                    if ("set_text" !in NodeActions.read(node)) throw DeviceExecutionException("text_input_unavailable", "输入框能力已改变，未写入或提交。请根据新观察选择可用操作。")
                    require(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, arguments.text("text")) })) { "此 App 不支持节点输入。" }
                    applied = true
                    val wanted = arguments.text("text")
                    var held = ""
                    for (attempt in 0 until 15) {
                        if (node.refresh()) held = if (node.isShowingHintText) "" else node.text?.toString().orEmpty()
                        if (held == wanted) break
                        delay(100)
                    }
                    val readBack = held == wanted
                    notes["readback"] = JsonPrimitive(if (readBack) "matches" else ScreenMask.mask(held).take(40))
                    if (!readBack) { applied = true; notes["hint"] = JsonPrimitive("The field does not read back what was typed; it holds the readback text now. Nothing was retried or submitted: look at the screen before going on.") }
                    if (readBack && arguments["submit"]?.jsonPrimitive?.booleanOrNull == true) {
                        // The text is in from here on: whatever follows must not read as "nothing happened".
                        applied = true
                        delay(200)
                        val refused = if (node.refresh()) submit(resolvedArgs, node, observedTarget = false) else DeviceToolResult.error("输入后输入框已改变，未提交。", "stale_target")
                        if (refused?.data?.text("code") == "user_declined") return@withContext refused
                        notes["submitted"] = JsonPrimitive(refused == null)
                        if (refused != null) notes["hint"] = JsonPrimitive("The text is filled but was not submitted (${refused.data.text("code")}). Tap the visible search or send control on the returned screen; do not type again.")
                    }
                }
                "submit_input" -> submit(arguments, freshNode(arguments), observedTarget = true)?.let { return@withContext it }
                "swipe" -> {
                    val start = point(arguments, "x", "y"); val end = point(arguments, "end_x", "end_y")
                    gesture(start.first, start.second, end.first, end.second, number(arguments, "duration_ms", 400).coerceIn(100, 1500).toLong(), verify = { checkSession(); requireFresh(arguments) })
                }
                "scroll" -> {
                    val direction = arguments.text("direction")
                    val named = arguments.text("node_id")
                    // Without a named list the largest scrolling area of the screen is the one meant.
                    val id = named.ifBlank { nodes.filterValues { it.isScrollable }.keys.maxByOrNull { key -> targets[key]?.bounds?.let { (it[2] - it[0]).toLong() * (it[3] - it[1]) } ?: 0L }.orEmpty() }
                    val node = if (id.isBlank()) null else freshNode(JsonObject(arguments + ("node_id" to JsonPrimitive(id))))
                    if (named.isNotBlank()) require(node?.isScrollable == true) { "该节点不可滚动。" }
                    val move = node?.let { scrollAction(it, direction) }
                    if (node != null && move != null) {
                        // A refusal from a list that offers the action means it is at its end that way.
                        if (!node.performAction(move)) notes["scrolled"] = JsonPrimitive(false)
                    } else if (node != null && reportsScrolling(node)) {
                        notes["scrolled"] = JsonPrimitive(false)
                    } else {
                        val area = Rect(bounds)
                        if (node != null) { val rect = Rect().also(node::getBoundsInScreen); require(area.intersect(rect)) { "滚动区域不在当前窗口内。" } }
                        val cx = area.exactCenterX(); val cy = area.exactCenterY(); val dx = area.width() * 0.2f; val dy = area.height() * 0.2f
                        // To see what is further down, the finger moves up.
                        val path = when (direction) { "down" -> listOf(cx, cy + dy, cx, cy - dy); "up" -> listOf(cx, cy - dy, cx, cy + dy); "right" -> listOf(cx + dx, cy, cx - dx, cy); else -> listOf(cx - dx, cy, cx + dx, cy) }
                        gesture(path[0], path[1], path[2], path[3], 350, verify = { checkSession(); requireFresh(arguments, false); if (node != null) freshNode(JsonObject(arguments + ("node_id" to JsonPrimitive(id)))) })
                    }
                    if (id.isNotBlank()) notes["scrolled_node_id"] = JsonPrimitive(id)
                    notes["scroll_direction"] = JsonPrimitive(direction)
                }
                "collect" -> {
                    val list = freshNode(arguments)
                    require(list.isScrollable) { "该节点不是可滚动列表。" }
                    val limit = number(arguments, "max_pages", 10).coerceIn(1, 30)
                    val until = arguments.text("until")
                    val horizontal = scrollWays(list).let { "left" in it || "right" in it } && !scrollWays(list).let { "down" in it || "up" in it }
                    val items = mutableListOf<String>()
                    var pages = 0; var chars = 0; var empty = 0; var stopped = ""
                    val deadline = SystemClock.elapsedRealtime() + 100_000
                    while (true) {
                        checkStepAuthority()
                        checkSession()
                        pages++
                        var added = 0
                        // A row cut at the edge of the list reads as some of its parts; on the next page it comes back whole and
                        // replaces the cut one in place. Parts, not substrings: "Row 1" is not a cut "Row 10".
                        for (row in rows(list).map(ScreenMask::mask)) {
                            if (chars >= 12_000 || items.size >= 300) break
                            val parts = row.split(" · ").toSet()
                            fun cutOf(longer: String, shorter: Set<String>) = longer.split(" · ").toSet().let { whole -> whole.size > shorter.size && whole.containsAll(shorter) }
                            if (row in items || items.any { cutOf(it, parts) }) continue
                            val cut = items.indexOfFirst { cutOf(row, it.split(" · ").toSet()) }
                            if (cut >= 0) { chars += row.length - items[cut].length; items[cut] = row } else { items += row; chars += row.length; added++ }
                        }
                        empty = if (added == 0) empty + 1 else 0
                        when {
                            until.isNotBlank() && items.any { it.contains(until, ignoreCase = true) } -> stopped = "found"
                            chars >= 12_000 || items.size >= 300 -> stopped = "too_much"
                            empty >= 2 -> stopped = "no_more"
                            pages >= limit -> stopped = "page_limit"
                            SystemClock.elapsedRealtime() > deadline -> stopped = "timeout"
                        }
                        if (stopped.isNotEmpty()) break
                        val forward = scrollAction(list, if (horizontal) "right" else "down")
                        if (forward == null) { stopped = if (reportsScrolling(list)) "no_more" else "scroll_refused"; break }
                        if (!list.performAction(forward)) { stopped = "no_more"; break }
                        applied = true
                        // A list that loads its rows as they come gets longer to answer after a page that brought none.
                        settle(); if (empty > 0) delay(800)
                        if (!list.refresh()) { stopped = "list_gone"; break }
                    }
                    notes["items"] = JsonArray(items.map(::JsonPrimitive)); notes["pages"] = JsonPrimitive(pages); notes["stopped"] = JsonPrimitive(stopped)
                    notes["reached_end"] = JsonPrimitive(stopped == "no_more")
                    if (until.isNotBlank()) notes["until_found"] = JsonPrimitive(stopped == "found")
                    notes["hint"] = JsonPrimitive("items are the rows read while scrolling, in order, without repeats. The list now rests where reading stopped; the returned screen shows that position.")
                }
                "back", "home", "recents", "notifications" -> {
                    require(selectedDisplay == android.view.Display.DEFAULT_DISPLAY) { "系统按键仅支持主 Display；虚拟 Display 请使用页面节点。" }
                    require(performGlobalAction(when (action) { "back" -> GLOBAL_ACTION_BACK; "home" -> GLOBAL_ACTION_HOME; "recents" -> GLOBAL_ACTION_RECENTS; else -> GLOBAL_ACTION_NOTIFICATIONS })) { "系统拒绝了全局操作。" }
                }
                "wait" -> delay(number(arguments, "duration_ms", 600).coerceIn(100, 3000).toLong())
            }
            applied = when (action) {
                "open_link", "intent" -> launchDispatched
                "scroll" -> notes["scrolled"] != JsonPrimitive(false)
                "type_text" -> true
                "collect" -> applied
                else -> action in setOf("open_app", "tap", "submit_input", "swipe", "back", "home", "recents", "notifications")
            }
            if (action in setOf("tap", "type_text", "submit_input", "swipe", "scroll", "collect", "back", "home", "recents", "notifications")) lastLaunchTarget = ""
            if (action != "observe") {
                invalidateObservation()
                // The only instrument for the settle work: which branch ended the wait, how long it took, and
                // what the sampling saw. A CAP ending means three different things (a loading page, an
                // unreadable tree, or a screen that really kept changing) and they must be told apart.
                val rest = settleAfterAction()
                LoopTrace.emit("device.settle", buildJsonObject {
                    put("action", action); put("how", rest.how.name.lowercase()); put("ms", rest.ms)
                    put("samples", rest.samples); put("sawBusy", rest.sawBusy); put("sawTruncated", rest.sawTruncated)
                    put("capMs", settleRule.capMs)
                })
                checkSession()
            }
            // A request goes to the app the system picked, or to a chooser. Wait for that app, or for any other
            // app than the one in front before, and let it settle as dsh-Go does (1.2 s after the launch). Read at
            // once, the screen was the status bar, or the app that sent the request (Melo itself).
            if (action == "intent") {
                for (attempt in 0 until 20) {
                    val front = readableWindows().firstOrNull()
                    val name = front?.root?.packageName?.toString().orEmpty()
                    if (front?.type == AccessibilityWindowInfo.TYPE_APPLICATION && name.isNotBlank() && (intentHandler?.let { name == it } ?: (name != intentFrom))) break
                    delay(150); checkSession()
                }
                (1200 - (SystemClock.elapsedRealtime() - intentAt)).takeIf { it > 0 }?.let { delay(it) }
                checkSession()
            }
            if (launchTarget != null) {
                var foreground = DeviceForegroundWindow("")
                val ready = DeviceWindowPolicy.settleLaunch(launchTarget, current = {
                    foreground = foregroundWindow()
                    foreground
                }, originPackage = launchOrigin)
                if (!ready) return@withContext effectFailure(
                    "已请求打开 $launchTarget，但 Accessibility 未提供目标前台窗口；当前窗口为 ${foreground.packageName.ifBlank { "未知" }}。目标可能已经显示，不能据此认定未安装。已停止，不会操作替代窗口。", "foreground_window_unavailable", applied)
            }
            val observation = observe(if (action == "observe") arguments["window_id"]?.jsonPrimitive?.intOrNull else null,
                action == "observe" && arguments["include_screenshot"]?.jsonPrimitive?.booleanOrNull == true,
                action == "observe" && arguments["detail"]?.jsonPrimitive?.booleanOrNull == true,
                afterIntent = action == "intent" && launchDispatched)
            if (launchTarget != null && observation.data.text("package_name") != launchTarget) return@withContext effectFailure(
                "启动后窗口发生变化，当前为 ${observation.data.text("package_name")}，未取得目标 $launchTarget 的窗口。已停止，不会操作替代窗口。", "foreground_window_unavailable", applied)
            if (action == "scroll" && (notes["scrolled"] == JsonPrimitive(false) || keysBefore != null && keysBefore == outlineKeys)) notes["hint"] = JsonPrimitive("Nothing new came into view: this is the end of the list in that direction.")
            if (action == "intent" && intentHandler != null && observation.data.text("package_name") != intentHandler)
                notes["hint"] = JsonPrimitive("The read after the request does not show $intentHandler in front. The request is not sent again: look at the screen.")
            // After a step, what changed (dsh-Go ScreenVerdict): the same app showing the same elements means nothing visible happened.
            if (action in setOf("tap", "type_text", "submit_input", "swipe", "back", "home", "recents", "notifications")) {
                if (keyboardBefore != keyboardShown) notes["keyboard_change"] = JsonPrimitive(if (keyboardShown) "opened" else "closed")
                else if (observation.data.text("package_name") == packageBefore && keysBefore != null && keysBefore == outlineKeys) {
                    notes["unchanged"] = JsonPrimitive(true)
                    if ("hint" !in notes) notes["hint"] = JsonPrimitive(if (notes["confirmed"] == JsonPrimitive(false))
                        "The system did not confirm this step and nothing visible changed. Look at the screen; do not repeat the step automatically."
                        else "Nothing visible changed after this step. Look at the screen before going on; do not repeat the step blindly.")
                }
            }
            DeviceToolResult(buildJsonObject {
                observation.data.forEach { (key, value) -> put(key, value) }; put("ok", true); put("action", action)
                put("effect_state", if (applied) "applied" else "read")
                notes.forEach { (key, value) -> put(key, value) }
                openedLink?.let { put("opened_url", it.text("url")); put("media_provider", it.text("provider")); put("content_id", it.text("contentId")); put("hint", "Intent dispatched; verify the actual video title. This is not proof of playback or background playback.") }
                launchTarget?.let {
                    put("target_package", it); put("launch_dispatched", launchDispatched)
                    if (!launchDispatched) { put("code", "already_foreground"); put("hint", "The app is already visible. Inspect the current pane and related_windows. Finish if the requested visible goal is satisfied; otherwise navigate. Do not relaunch again.") }
                }
            }, observation.jpeg)
        } catch (e: CancellationException) { throw e }
        catch (e: DeviceExecutionException) {
            if (e.code !in setOf("stale_screen", "stale_target", "text_input_unavailable") || applied) return@withContext effectFailure(e.message.orEmpty(), e.code, applied)
            // Nothing was done. The screen as it is now comes with the refusal, so the model chooses again
            // on it instead of spending a round on reading it.
            val now = try { observe() } catch (inner: CancellationException) { throw inner } catch (_: Exception) { null }
                ?: return@withContext effectFailure(e.message.orEmpty(), e.code, false)
            DeviceToolResult(buildJsonObject {
                now.data.forEach { (key, value) -> put(key, value) }
                put("ok", false); put("action", arguments.text("action")); put("code", e.code); put("error", e.message.orEmpty().take(500)); put("effect_state", "not_started")
                put("fresh_screen", true); put("hint", if (e.code == "text_input_unavailable") "This field does not offer whole-text input. Nothing was written or submitted. Use the supported controls on the returned screen; do not repeat the input." else "The screen changed before the step, so nothing was done. The screen as it is now is below: choose again on it.")
            }, now.jpeg)
        }
        catch (e: Exception) { effectFailure(e.message ?: "设备操作失败。", "execution_error", applied) }
    }
    private fun effectFailure(message: String, code: String, applied: Boolean) = DeviceToolResult(buildJsonObject {
        // A protected app is a reason of its own: reading again would be refused the same way.
        val guarded = code == "protected_app"
        put("ok", false); put("code", if (applied && !guarded) "post_action_observation_failed" else code); put("error", message.take(500))
        put("effect_state", if (applied) "applied" else if (code in setOf("stale_screen", "stale_target", "invalid_arguments", "text_input_unavailable", "device_scope_changed")) "not_started" else "unknown")
        if (guarded) put("hint", "Leave this app with the home key. Its content is never read; ask the user for anything needed from it.")
        else if (applied) put("hint", "The action was applied but its post-action observation failed. Observe current state; never repeat the action blindly.")
    })
    private fun catalog(): AppCatalog = sessionApps ?: launchableApps().also { sessionApps = it }
    internal fun appCatalog(): AppCatalog = launchableApps()
    @Volatile private var knownApps: Triple<AppCatalog, Int, String>? = null
    private val appsLock = Any()
    /**
     * Every launchable app with its label. Loading the labels takes seconds on a phone with hundreds of
     * apps (about 7 s for 289 on the Fold6, 2026-11-14), and each phone task paid it again for the first
     * app it opened by name. It is kept until an app is installed, removed or updated, or the language
     * changes; the system's change counter says which.
     */
    private fun launchableApps(): AppCatalog = synchronized(appsLock) {
        val locales = resources.configuration.locales.toLanguageTags()
        knownApps?.let { (apps, sequence, language) -> if (language == locales && packageManager.getChangedPackages(sequence) == null) return apps }
        val sequence = packageManager.getChangedPackages(0)?.sequenceNumber ?: 0
        AppCatalog(packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
            .map { LaunchableApp(it.activityInfo.packageName, it.loadLabel(packageManager).toString(), listOf(it.activityInfo.applicationInfo.loadLabel(packageManager).toString())) })
            .also { knownApps = Triple(it, sequence, locales) }
    }
    private fun number(arguments: JsonObject, name: String, default: Int? = null): Int = arguments[name]?.jsonPrimitive?.intOrNull ?: default ?: error("缺少整数参数 $name。")
    private fun point(arguments: JsonObject, x: String, y: String): Pair<Float, Float> {
        val px = number(arguments, x); val py = number(arguments, y)
        require(px in 0 until imageWidth && py in 0 until imageHeight) { "坐标超出最近 screenshot 的范围。" }
        return (bounds.left + px.toFloat() * bounds.width() / imageWidth) to (bounds.top + py.toFloat() * bounds.height() / imageHeight)
    }
    private suspend fun gesture(x: Float, y: Float, endX: Float = x, endY: Float = y, duration: Long = 60, verify: suspend () -> Unit) {
        val path = Path().apply { moveTo(x, y); lineTo(endX, endY) }
        val builder = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, duration))
        if (Build.VERSION.SDK_INT >= 30) builder.setDisplayId(selectedDisplay)
        // Injected coordinates reach the app even under Melo's own capsule or card, and those refuse touches meanwhile.
        board?.passThrough(true, duration)
        val success = try { delay(80); checkStepAuthority(); verify(); suspendCancellableCoroutine { continuation ->
            val accepted = dispatchGesture(builder.build(), object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) { if (continuation.isActive) continuation.resume(true) }
                override fun onCancelled(gestureDescription: GestureDescription?) { if (continuation.isActive) continuation.resume(false) }
            }, null)
            if (!accepted && continuation.isActive) continuation.resume(false)
        } } finally { board?.passThrough(false) }
        check(success) { "手势被取消或系统拒绝。" }
    }
    private suspend fun observe(requestedWindowId: Int? = null, requestedScreenshot: Boolean = false, places: Boolean = false,
                                afterIntent: Boolean = false): DeviceObservation {
        checkSession()
        // Bounded quiet wait: animated pages remain usable through node validation. A window the system
        // is still sliding into place (the end of an app launch) is not at rest either.
        DeviceWindowPolicy.awaitRest({ generation }, { runCatching { Rect().also(selectedWindow(requestedWindowId)::getBoundsInScreen) }.getOrNull() })
        checkSession(); invalidateObservation()
        val layoutAtStart = layoutKey(selectedDisplay)
        val (window, root) = if (afterIntent && requestedWindowId == null) {
            awaitIntentRoot {
                checkSession()
                // Always reselect the foreground window on this display. A
                // blocked or unreadable dialog must never expose a lower pane.
                val front = readableWindows().firstOrNull() ?: return@awaitIntentRoot null
                val node = front.root ?: return@awaitIntentRoot null
                if (DeviceSafetyPolicy.protectedApp(node.packageName?.toString().orEmpty())) {
                    throw DeviceExecutionException("protected_app", DeviceSafetyPolicy.PROTECTED_APP)
                }
                if (!node.isVisibleToUser || node.packageName.isNullOrBlank()) {
                    @Suppress("DEPRECATION") node.recycle()
                    return@awaitIntentRoot null
                }
                front to node
            } ?: error("窗口内容不可读。")
        } else {
            val selected = selectedWindow(requestedWindowId)
            selected to (selected.root ?: error("窗口内容不可读。"))
        }
        if (DeviceSafetyPolicy.protectedApp(root.packageName?.toString().orEmpty())) throw DeviceExecutionException("protected_app", DeviceSafetyPolicy.PROTECTED_APP)
        mediaState.select(root.packageName?.toString().orEmpty())
        windowId = window.id; bounds = Rect().also(window::getBoundsInScreen)
        require(bounds.width() > 0 && bounds.height() > 0) { "窗口没有可见内容。" }
        val scale = minOf(1f, 1280f / maxOf(bounds.width(), bounds.height()))
        imageWidth = (bounds.width() * scale).toInt().coerceAtLeast(1); imageHeight = (bounds.height() * scale).toInt().coerceAtLeast(1)
        var visited = 0
        val before = generation
        val outline = mutableListOf<OutlineNode>()
        var passwordFields = 0
        // Where the page names itself (dsh-Go ProtectedPages.titleTexts): headings in the top 30 %, and texts
        // in the top 20 % outside a list, whose rows can scroll up under the toolbar.
        val titles = mutableListOf(window.title?.toString().orEmpty())
        var labelled = 0; var masked = false
        val secretBoxes = mutableListOf<List<Int>>()
        fun imageBox(rect: Rect) = listOf(((rect.left - bounds.left) * scale).toInt(), ((rect.top - bounds.top) * scale).toInt(), ((rect.right - bounds.left) * scale).toInt(), ((rect.bottom - bounds.top) * scale).toInt())
        val entries = buildJsonArray {
            fun visit(node: AccessibilityNodeInfo, depth: Int, parent: Int?, inList: Boolean) {
                if (++visited > MAX_VISITED || nodes.size >= MAX_EXPORTED || depth > MAX_DEPTH || !node.isVisibleToUser) return
                // A password field is never exported; the outline only says that one is there.
                if (node.isPassword) { passwordFields++; secretBoxes += imageBox(Rect().also(node::getBoundsInScreen)); return }
                val rect = Rect().also(node::getBoundsInScreen)
                if (!Rect.intersects(bounds, rect)) return
                var label = ScreenMask.mask(node.text?.toString().orEmpty().take(300))
                var description = ScreenMask.mask(accessibleDescription(node).take(200))
                if (ScreenMask.masked(label) || ScreenMask.masked(description)) masked = true
                if (label.isNotBlank() || description.isNotBlank()) labelled++
                val named = label.ifBlank { description }
                val top = rect.centerY() - bounds.top
                if (named.isNotBlank() && !node.isEditable && titles.size < 9 && (Build.VERSION.SDK_INT >= 28 && node.isHeading && top < bounds.height() * 0.3 || !inList && top < bounds.height() * 0.2)) titles += named
                var exported = parent
                if (label.isNotBlank() || description.isNotBlank() || node.isClickable || node.isEditable || node.isScrollable || node.isCheckable) {
                    val id = "n${nodes.size + 1}"; nodes[id] = AccessibilityNodeInfo.obtain(node); targets[id] = target(node)
                    val box = imageBox(rect)
                    if (node.isEditable && DeviceSafetyPolicy.secretField(targets.getValue(id))) {
                        secretBoxes += box
                        label = ""; description = "Secret input (user only)"
                    }
                    val actions = NodeActions.read(node, DeviceSafetyPolicy.secretField(targets.getValue(id)))
                    val submit = if (Build.VERSION.SDK_INT >= 30 && "submit" in actions) node.actionList.firstOrNull { it.id == AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id } else null
                    add(buildJsonObject {
                        put("node_id", id); put("text", label); put("description", description); put("view_id", node.viewIdResourceName.orEmpty().take(200)); put("class_name", node.className?.toString().orEmpty().take(200))
                        put("clickable", node.isClickable); put("editable", node.isEditable); put("scrollable", node.isScrollable); put("enabled", node.isEnabled)
                        put("actions", JsonArray(actions.map(::JsonPrimitive)))
                        if (node.isCheckable) put("checked", node.isChecked)
                        if (node.isEditable) {
                            put("focused", node.isFocused); put("submit_available", submit != null)
                            focusedImeAction(node)?.let { put("ime_action", it) }
                            put("input_type", node.inputType); put("input_purpose", if (node.inputType and 0xff == 0x11 || browserAddress(node)) "uri" else "text")
                            submit?.let { put("submit_label", it.label?.toString().orEmpty().take(100)) }
                        }
                        put("bounds", JsonArray(box.map(::JsonPrimitive)))
                    })
                    exported = outline.size
                    // An empty field reports its hint as its text. The hint is the field's name, not what is in it.
                    outline += OutlineNode(nodes.size, parent, if (node.isEditable && node.isShowingHintText) "" else label, description, node.viewIdResourceName.orEmpty(), node.className?.toString().orEmpty(), box,
                        node.isClickable, node.isEditable, node.isScrollable, node.isEnabled, node.isEditable && node.isFocused, node.isCheckable, node.isChecked, node.isSelected,
                        DeviceTargetPolicy.needsConfirmation("tap", targets[id]), submit != null, if (node.isScrollable) scrollWays(node) else "", actions)
                }
                for (i in 0 until minOf(node.childCount, 200)) {
                    if (visited >= MAX_VISITED || nodes.size >= MAX_EXPORTED) break
                    val child = node.getChild(i) ?: continue; try { visit(child, depth + 1, exported, inList || node.isScrollable) } finally { @Suppress("DEPRECATION") child.recycle() }
                }
            }
            visit(root, 0, null, false)
        }
        val packageName = root.packageName?.toString().orEmpty()
        val rendered = ScreenOutline.render(outline, outlineKeys.takeIf { outlinePackage == packageName }, places = places)
        outlinePackage = packageName; outlineKeys = rendered.keys
        val readOnly = DeviceSafetyPolicy.readOnly(packageName, titles)
        val keyboard = (if (Build.VERSION.SDK_INT >= 30) windowsOnAllDisplays[selectedDisplay].orEmpty() else windows).any { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
        val outlineText = rendered.text +
            (if (passwordFields > 0) "\n($passwordFields password field(s) on this screen: not readable and never filled by Melo. Use handoff so the user enters it.)" else "") +
            (if (readOnly) "\n(A system permission, security or install page: Melo reads it and does not act on it. If something must be done here, use phone_handoff.)" else "") +
            (if (labelled < 5 && entries.isNotEmpty()) "\n(Very little text on this screen, as in games and pages drawn without accessibility data. Ask for a screenshot with phone_screen image=true, or hand the step to the user.)" else "")
        var screenshotError: String? = null
        // Passive capture is restricted to ordinary surfaces. Explicit
        // visual inspection still masks every known secret input, while
        // a card / ID anywhere in the tree suppresses all pixels.
        val needsImage = screenshots && ObservationPolicy.needsScreenshot(entries, requestedScreenshot, packageName)
        val shot = when {
            !needsImage -> null
            masked -> { screenshotError = "本屏有银行卡号或身份证号，没有附截图。"; null }
            readOnly -> { screenshotError = DeviceSafetyPolicy.READ_ONLY; null }
            !requestedScreenshot && secretBoxes.isNotEmpty() -> { screenshotError = "本屏有敏感输入框，未自动附截图。"; null }
            else -> try { screenshot(windowId, rendered.marks, secretBoxes) }
                catch (e: CancellationException) { throw e }
                catch (e: Exception) { screenshotError = e.message ?: "截图不可用。"; null }
        }
        val jpeg = shot?.second
        if (layoutAtStart != layoutKey(selectedDisplay)) throw DeviceExecutionException("stale_screen", "观察期间显示布局已改变，请重新 observe。")
        // Coordinates are checked against the pixels as they were, not the copy with numbers drawn on it.
        observedJpeg = shot?.first
        observedReadOnly = readOnly; keyboardShown = keyboard
        screenId = newId(); observedGeneration = before; observedAt = SystemClock.elapsedRealtime(); observedLayout = layoutAtStart; observedPackage = packageName
        return DeviceObservation(buildJsonObject {
            put("screen_id", screenId); put("display_id", selectedDisplay); put("window_id", windowId); put("package_name", root.packageName?.toString().orEmpty())
            put("window_title", window.title?.toString().orEmpty().take(160))
            put("window_width", bounds.width()); put("window_height", bounds.height())
            put("screenshot_scope", "selected_window_only")
            put("related_windows", buildJsonArray {
                for (related in readableWindows().filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION && DeviceWindowPolicy.sameApp(identity(window), identity(it)) }) add(buildJsonObject {
                    put("window_id", related.id); put("title", related.title?.toString().orEmpty().take(160)); put("selected", related.id == windowId)
                })
            })
            put("image_width", imageWidth); put("image_height", imageHeight); put("nodes", entries); put("outline", outlineText)
            put("media_playback", mediaState.snapshot(packageName, entries))
            put("screenshot_available", jpeg != null); screenshotError?.let { put("screenshot_error", it) }
            if (jpeg != null) put("image_marks", "Each listed element has its number drawn on the image in a blue box.")
            if (keyboard) put("keyboard", "shown")
            if (readOnly) put("read_only", true)
            put("observation_mode", if (jpeg == null) "ui_tree" else "ui_tree_and_screenshot")
            if (screenshots && !readOnly && !masked && !needsImage) put("screenshot_hint", "UI tree provided first. If the target is not represented, request observe(include_screenshot=true); do not guess coordinates.")
            put("stable", generation == before)
            put("coordinate_space", "window screenshot pixels; top-left=(0,0)")
        }, jpeg)
    }
    /** The window's pixels as they are, and a copy with each element's number drawn on it and secret fields covered. */
    private suspend fun screenshot(id: Int, marks: List<Pair<Int, List<Int>>> = emptyList(), secrets: List<List<Int>> = emptyList()): Pair<String, String> {
        if (Build.VERSION.SDK_INT < 30) throw IllegalStateException("此 Android 版本只支持 UI tree，截图需要 Android 11 或更新。")
        val pause = 350 - (SystemClock.elapsedRealtime() - lastScreenshotStarted)
        if (pause > 0) delay(pause)
        checkSession(); lastScreenshotStarted = SystemClock.elapsedRealtime()
        val bitmap = withTimeout(5000) { suspendCancellableCoroutine<Bitmap> { continuation ->
            val callback = object : TakeScreenshotCallback {
                override fun onSuccess(result: ScreenshotResult) {
                    val hardware = result.hardwareBuffer
                    try {
                        val wrapped = Bitmap.wrapHardwareBuffer(hardware, result.colorSpace) ?: error("无法读取截图。")
                        val copy = wrapped.copy(Bitmap.Config.ARGB_8888, false); wrapped.recycle()
                        if (continuation.isActive) continuation.resume(copy) else copy.recycle()
                    } catch (_: Exception) { if (continuation.isActive) continuation.resumeWith(Result.failure(IllegalStateException("截图转换失败。"))) }
                    finally { hardware.close() }
                }
                override fun onFailure(errorCode: Int) {
                    if (continuation.isActive) continuation.resumeWith(Result.failure(IllegalStateException(if (errorCode == 6) "此窗口包含受保护内容，系统禁止截图。" else "系统暂时无法截图（$errorCode）；请使用 UI tree 或稍后重试。")))
                }
            }
            if (Build.VERSION.SDK_INT >= 34) takeScreenshotOfWindow(id, mainExecutor, callback)
            else { board?.hidden(true); takeScreenshot(selectedDisplay, mainExecutor, object : TakeScreenshotCallback {
                override fun onSuccess(result: ScreenshotResult) { board?.hidden(false); callback.onSuccess(result) }
                override fun onFailure(errorCode: Int) { board?.hidden(false); callback.onFailure(errorCode) }
            }) }
        } }
        return try { withContext(Dispatchers.Default) {
                val cropped = if (Build.VERSION.SDK_INT < 34) Bitmap.createBitmap(bitmap, bounds.left.coerceAtLeast(0), bounds.top.coerceAtLeast(0), bounds.width().coerceAtMost(bitmap.width - bounds.left.coerceAtLeast(0)), bounds.height().coerceAtMost(bitmap.height - bounds.top.coerceAtLeast(0))) else bitmap
                val scaled = Bitmap.createScaledBitmap(cropped, imageWidth, imageHeight, true)
                fun encode(image: Bitmap) = ByteArrayOutputStream().also { image.compress(Bitmap.CompressFormat.JPEG, 75, it) }.toByteArray().let { Base64.encodeToString(it, Base64.NO_WRAP) }
                val raw = encode(scaled)
                val numbered = scaled.copy(Bitmap.Config.ARGB_8888, true)
                ScreenMarks.draw(numbered, marks, secrets, resources.displayMetrics.density.coerceAtMost(2f))
                val sent = encode(numbered); numbered.recycle()
                if (scaled !== cropped) scaled.recycle(); if (cropped !== bitmap) cropped.recycle()
                raw to sent
        } } finally { bitmap.recycle() }
    }
}

private class DeviceExecutionException(val code: String, message: String) : IllegalStateException(message)

// How much of a window is read (dsh-Go reads up to 2000 nodes at depth 80; the outline keeps its own text budget).
private const val MAX_VISITED = 2000
private const val MAX_EXPORTED = 400
private const val MAX_DEPTH = 60
private const val HANDOFF_MS = 600_000L
