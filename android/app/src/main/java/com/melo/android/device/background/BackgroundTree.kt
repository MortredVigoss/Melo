package com.melo.android.device.background

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.UiAutomation
import android.content.Context
import android.os.Binder
import android.os.IBinder
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.melo.android.device.DeviceSafetyPolicy
import com.melo.android.device.DeviceTarget
import com.melo.android.device.ScreenMask
import com.melo.android.device.NodeActions
import com.melo.android.data.*
import kotlinx.serialization.json.*
import java.lang.reflect.Proxy
import java.security.MessageDigest

/** A short UiAutomation registration per read/action. Never suppresses the user's Accessibility services. */
internal class BackgroundTree(private val context: Context) {
    private var cleanupPending = false

    class Snapshot(val windowId: Int, val rows: List<JsonObject>, val truncated: Boolean, val secret: Boolean, val masked: Boolean,
                   val titles: List<String>, val native: Map<String, AccessibilityNodeInfo>) {
        fun recycle() { native.values.forEach { @Suppress("DEPRECATION") it.recycle() } }
    }

    fun <T> read(display: Display, target: String, body: (Snapshot) -> T): T {
        check(!cleanupPending) { "tree_cleanup_pending" }
        val clientClass = Class.forName("android.accessibilityservice.IAccessibilityServiceClient")
        val managerClass = Class.forName("android.view.accessibility.IAccessibilityManager")
        val manager = Class.forName("android.view.accessibility.IAccessibilityManager\$Stub").getMethod("asInterface", IBinder::class.java)
            .invoke(null, Class.forName("android.os.ServiceManager").getMethod("getService", String::class.java).invoke(null, Context.ACCESSIBILITY_SERVICE))
        val token = Binder()
        var client: Any? = null
        fun unregister() {
            val current = client ?: return
            managerClass.getMethod("unregisterUiTestAutomationService", clientClass).invoke(manager, current)
            client = null
        }
        val connectionClass = Class.forName("android.app.IUiAutomationConnection")
        val connection = Proxy.newProxyInstance(connectionClass.classLoader, arrayOf(connectionClass)) { proxy, method, args ->
            when (method.name) {
                "asBinder" -> token
                "toString" -> "MeloBackgroundTree"
                "hashCode" -> System.identityHashCode(proxy)
                "equals" -> proxy === args?.firstOrNull()
                "connect" -> {
                    // Remember the client before registration: even a failed reply may have registered it.
                    client = args!![0]!!
                    val info = AccessibilityServiceInfo().apply {
                        packageNames = arrayOf(target); eventTypes = AccessibilityEvent.TYPES_ALL_MASK
                        feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC
                        flags = AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                    }
                    AccessibilityServiceInfo::class.java.getMethod("setCapabilities", Int::class.javaPrimitiveType)
                        .invoke(info, AccessibilityServiceInfo.CAPABILITY_CAN_RETRIEVE_WINDOW_CONTENT)
                    val user = context.applicationInfo.uid / 100000
                    managerClass.getMethod("registerUiTestAutomationService", IBinder::class.java, clientClass, AccessibilityServiceInfo::class.java,
                        Int::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(manager, token, client, info, user, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
                    null
                }
                "disconnect" -> { unregister(); null }
                else -> throw UnsupportedOperationException("tree_only")
            }
        }
        val automation = UiAutomation::class.java.getConstructor(Context::class.java, connectionClass)
            .newInstance(context.createDisplayContext(display), connection) as UiAutomation
        try {
            UiAutomation::class.java.getMethod("connectWithTimeout", Int::class.javaPrimitiveType, Long::class.javaPrimitiveType)
                .invoke(automation, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES, 3000L)
            UiAutomation::class.java.getMethod("clearCache").invoke(automation)
            @Suppress("UNCHECKED_CAST")
            var all = UiAutomation::class.java.getMethod("getWindowsOnAllDisplays").invoke(automation) as android.util.SparseArray<List<AccessibilityWindowInfo>>
            // Registration precedes the initial window delivery. Wait for that first delivery, never replay an action.
            val delivery = android.os.SystemClock.uptimeMillis() + 1200
            fun deliveredRoot(): Pair<AccessibilityWindowInfo, AccessibilityNodeInfo>? {
                val front = all[display.displayId].orEmpty().filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }.maxByOrNull { it.layer } ?: return null
                return front.root?.let { front to it }
            }
            var delivered = deliveredRoot()
            while (delivered == null && android.os.SystemClock.uptimeMillis() < delivery) {
                Thread.sleep(100)
                UiAutomation::class.java.getMethod("clearCache").invoke(automation)
                @Suppress("UNCHECKED_CAST")
                val current = UiAutomation::class.java.getMethod("getWindowsOnAllDisplays").invoke(automation) as android.util.SparseArray<List<AccessibilityWindowInfo>>
                all = current
                delivered = deliveredRoot()
            }
            val windows = all[display.displayId].orEmpty()
            if (android.os.Build.FINGERPRINT.contains("generic") || android.os.Build.MODEL.contains("sdk_gphone")) {
                android.util.Log.i("MeloBackgroundProbe", "display=${display.displayId} windows=${windows.size} counts=${(0 until all.size()).map { all.keyAt(it) to all.valueAt(it).size }} flags=${automation.serviceInfo?.flags} caps=${automation.serviceInfo?.capabilities}")
            }
            // Use the very root that proved delivery ready. Recycling it and reading it again can race a focus/window update.
            val (window, root) = delivered ?: error(if (windows.isEmpty()) "target_window_unavailable" else "target_tree_unavailable")
            if (root.packageName?.toString() != target) { @Suppress("DEPRECATION") root.recycle(); error("target_window_changed") }
            val snapshot = try { capture(window, root) } finally { @Suppress("DEPRECATION") root.recycle() }
            try { return body(snapshot) } finally { snapshot.recycle() }
        } finally {
            // Unregister even when connection/capture fails. A failure fences this tree until the service is replaced.
            var disconnectFailure: Exception? = null
            try { UiAutomation::class.java.getMethod("disconnect").invoke(automation) }
            catch (error: Exception) { disconnectFailure = error }
            try { unregister() } catch (error: Exception) { cleanupPending = true; throw IllegalStateException("tree_cleanup_pending", error) }
            if (disconnectFailure != null) { cleanupPending = true; throw IllegalStateException("tree_disconnect_failed", disconnectFailure) }
        }
    }

    private fun capture(window: AccessibilityWindowInfo, root: AccessibilityNodeInfo): Snapshot {
        val rows = mutableListOf<JsonObject>(); val native = linkedMapOf<String, AccessibilityNodeInfo>()
        val titles = mutableListOf(window.title?.toString().orEmpty())
        var visited = 0; var truncated = false; var secret = false; var masked = false
        var incomplete = false
        var wireChars = 0
        val started = android.os.SystemClock.uptimeMillis()
        fun visit(node: AccessibilityNodeInfo, depth: Int, parent: Int?, inList: Boolean) {
            if (visited++ >= 2000 || depth > 60 || rows.size >= 400 || android.os.SystemClock.uptimeMillis() - started > 2000) { truncated = true; return }
            if (!node.isVisibleToUser) return
            val rect = android.graphics.Rect().also(node::getBoundsInScreen)
            val bounds = listOf(rect.left, rect.top, rect.right, rect.bottom)
            val description = node.contentDescription?.toString().orEmpty().ifBlank { node.hintText?.toString().orEmpty() }
            val target = DeviceTarget(window.id, node.viewIdResourceName.orEmpty(), node.className?.toString().orEmpty(), node.text?.toString().orEmpty(),
                description, bounds, node.isClickable, node.isEditable, node.isEnabled, true, node.isPassword, node.inputType)
            val protected = node.isPassword || DeviceSafetyPolicy.secretField(target)
            if (protected) secret = true
            val label = if (protected || node.isEditable && node.isShowingHintText) "" else ScreenMask.mask(target.text.take(300))
            val desc = if (protected) "Secret input (user only)" else ScreenMask.mask(description.take(200))
            if (ScreenMask.masked(label) || ScreenMask.masked(desc)) masked = true
            val top = rect.centerY()
            if (!node.isEditable && titles.size < 9 && (node.isHeading && top < 480 || !inList && top < 320)) label.ifBlank { desc }.takeIf(String::isNotBlank)?.let(titles::add)
            var ancestor = parent
            if (label.isNotBlank() || desc.isNotBlank() || node.isClickable || node.isEditable || node.isScrollable || node.isCheckable) {
                val index = rows.size; val id = "n${index + 1}"
                @Suppress("DEPRECATION") val held = AccessibilityNodeInfo.obtain(node)
                native[id] = held
                // UiAutomation re-registration may assign a new numeric window id even to the same window.
                // Target package/UID/display ownership are checked separately; use the element's actual identity here.
                val identity = listOf(target.viewId, target.className, label, desc, node.isPassword, node.isChecked, node.isEditable).joinToString("|")
                val fingerprint = MessageDigest.getInstance("SHA-256").digest(identity.toByteArray()).joinToString("") { "%02x".format(it) }
                val row = buildJsonObject {
                    put("node_id", id); put("text", label); put("description", desc); put("view_id", target.viewId); put("class_name", target.className)
                    put("bounds", JsonArray(bounds.map(::JsonPrimitive))); parent?.let { put("parent", it) }; put("fingerprint", fingerprint)
                    put("clickable", node.isClickable); put("editable", node.isEditable); put("scrollable", node.isScrollable); put("enabled", node.isEnabled)
                    put("focused", node.isFocused); put("selected", node.isSelected); if (node.isCheckable) put("checked", node.isChecked)
                    val actions = NodeActions.read(node, protected)
                    put("actions", JsonArray(actions.map(::JsonPrimitive)))
                    if (node.isScrollable) {
                        val actions = node.actionList.map { it.id }.toSet()
                        val sideways = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id in actions || AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id in actions ||
                            "HorizontalScrollView" in node.className.toString() || "ViewPager" in node.className.toString()
                        put("scroll_directions", JsonArray(listOfNotNull(
                            "up".takeIf { AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id in actions || !sideways && AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD in actions },
                            "down".takeIf { AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id in actions || !sideways && AccessibilityNodeInfo.ACTION_SCROLL_FORWARD in actions },
                            "left".takeIf { AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id in actions || sideways && AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD in actions },
                            "right".takeIf { AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id in actions || sideways && AccessibilityNodeInfo.ACTION_SCROLL_FORWARD in actions }
                        ).map(::JsonPrimitive)))
                    }
                    if (protected) put("secret", true)
                    put("submit_available", "submit" in actions)
                }
                val length = row.toString().length
                // Bundle strings are UTF-16 on Binder. Leave headroom for a bounded JPEG and metadata under Binder's 1 MiB buffer.
                if (wireChars + length > 60000) { truncated = true; return }
                wireChars += length; rows += row
                ancestor = index
            }
            for (index in 0 until node.childCount.coerceAtMost(200)) {
                val child = node.getChild(index)
                if (child == null) { incomplete = true; continue }
                try { visit(child, depth + 1, ancestor, inList || node.isScrollable) } finally { @Suppress("DEPRECATION") child.recycle() }
                if (truncated) break
            }
        }
        try { visit(root, 0, null, false) } catch (error: Exception) { native.values.forEach { @Suppress("DEPRECATION") it.recycle() }; throw error }
        // Like dsh-Go's background role/label/view-id check, node identity is semantic, not an animated pixel position.
        // Include passive row text and a tappable ancestor's identity so two icon buttons in different rows are distinguishable.
        val children = rows.indices.groupBy { rows[it]["parent"]?.jsonPrimitive?.intOrNull }
        val labels = arrayOfNulls<List<String>>(rows.size)
        fun label(index: Int): List<String> {
            labels[index]?.let { return it }
            val row = rows[index]
            val own = listOf(row.text("text"), row.text("description")).filter(String::isNotBlank)
            return (own + children[index].orEmpty().filter { at ->
                rows[at]["clickable"] != JsonPrimitive(true) && rows[at]["editable"] != JsonPrimitive(true) && rows[at]["scrollable"] != JsonPrimitive(true)
            }.flatMap(::label)).distinct().take(8).also { labels[index] = it }
        }
        for (index in rows.indices) {
            val row = rows[index]
            var parent = row["parent"]?.jsonPrimitive?.intOrNull
            while (parent != null && rows[parent]["clickable"] != JsonPrimitive(true)) parent = rows[parent]["parent"]?.jsonPrimitive?.intOrNull
            val identity = listOf(row.text("view_id"), row.text("class_name"), label(index), row["checked"], row["secret"], row["editable"],
                parent?.let { listOf(rows[it].text("view_id"), rows[it].text("class_name"), label(it)) }).joinToString("|")
            val fingerprint = MessageDigest.getInstance("SHA-256").digest(identity.toByteArray()).joinToString("") { "%02x".format(it) }
            rows[index] = JsonObject(row + ("fingerprint" to JsonPrimitive(fingerprint)))
        }
        return Snapshot(window.id, rows, truncated || incomplete, secret, masked, titles, native)
    }
}
