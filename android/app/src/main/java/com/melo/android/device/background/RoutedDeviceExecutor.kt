package com.melo.android.device.background

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Base64
import com.melo.android.MeloApplication
import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import java.util.UUID

/** Keeps the existing foreground executor and routes only explicitly requested background work to Shizuku. */
internal class RoutedDeviceExecutor(private val context: Context, private val foreground: DeviceExecutor,
                                    private val allowed: () -> Boolean = { true },
                                    private val peerFactory: () -> BackgroundPeer = { BackgroundLink(context) }) : DeviceExecutor {
    private val owner = UUID.randomUUID().toString()
    private var link: BackgroundPeer? = null
    private var latest: JsonObject? = null
    private var background = false
    private var begun = false
    override fun cacheEnvironment(displayId: Int, packages: Set<String>): CacheEnvironment? = if (background) null else foreground.cacheEnvironment(displayId, packages)
    override suspend fun begin(displayId: Int, screenshots: Boolean) { foreground.begin(displayId, screenshots); begun = true }
    override fun configureScreenshots(enabled: Boolean) { foreground.configureScreenshots(enabled) }
    private var closed = false

    override suspend fun execute(arguments: JsonObject): DeviceToolResult {
        val action = arguments.text("action")
        val show = (background || action == "open_app" && arguments["background"] == JsonPrimitive(true)) &&
            arguments["background"] != JsonPrimitive(false) && action !in DeviceTools.offScreen
        val description = describe(arguments)
        val result = perform(arguments)
        if (show && action !in setOf("observe", "wait"))
            (foreground as? MeloAccessibilityService)?.noteBackgroundStep(BackgroundStepText.receipt(description, result.data))
        return result
    }
    private fun describe(arguments: JsonObject): String {
        val target = latest?.get("nodes")?.jsonArray.orEmpty().map { it.jsonObject }.firstOrNull { it.text("node_id") == arguments.text("node_id") }
        return BackgroundStepText.describe(arguments, target)
    }
    private suspend fun perform(arguments: JsonObject): DeviceToolResult {
        if (closed) return DeviceToolResult.error("后台路由已关闭。", "background_screen_closed")
        if (!allowed()) return DeviceToolResult.error("所属任务或手机授权已改变，这一步未执行。", "device_scope_changed")
        DeviceTools.validate(arguments)
        val action = arguments.text("action")
        if (action == "shell") return com.melo.android.device.shell.ShellController(context, foreground, allowed).execute(arguments)
        if (background || action == "open_app" && arguments["background"] == JsonPrimitive(true)) {
            if (!context.getSharedPreferences("melo.background", Context.MODE_PRIVATE).getBoolean("enabled", false)) {
                release(); return DeviceToolResult.error("用户已关闭后台操作。", "background_not_enabled")
            }
            if ((foreground as? MeloAccessibilityService)?.prepareBackgroundStep(describe(arguments)) == false)
                return DeviceToolResult.error("后台任务已暂停，这一步未执行。", "paused")
        }
        if (action == "handoff") {
            release()
            // Nothing is moved automatically to the primary screen; the user opens the app there.
            return foreground.execute(arguments).withHint("后台屏已释放。请在主屏操作；继续前核对新的主屏内容。")
        }
        if (action == "open_app" && arguments["background"] == JsonPrimitive(true)) return open(arguments)
        if (background && action in setOf("open_app", "open_link", "intent") && arguments["background"] != JsonPrimitive(false))
            return DeviceToolResult.error("当前选择的是后台屏；这类主屏请求未执行。需要主屏时先明确调用 phone_screen(background=false)。", "background_main_action_requires_selection")
        if (action in setOf("open_app", "open_link", "intent") || action in DeviceTools.offScreen ||
            arguments["background"] == JsonPrimitive(false)) {
            if (action !in DeviceTools.offScreen) release()
            return foreground.execute(JsonObject(arguments - "background"))
        }
        val sid = arguments.text("screen_id")
        if (!background && (sid.startsWith("b:") || arguments["background"] == JsonPrimitive(true))) return DeviceToolResult.error("后台屏未打开或已释放，不能自动改用主屏。", "background_screen_closed")
        if (!background) return foreground.execute(JsonObject(arguments - "background"))
        if (sid.isNotBlank() && sid != latest?.text("screen_id")) return refresh("stale_screen")
        if (action == "collect") return collect(arguments)
        if (action !in setOf("observe", "tap", "type_text", "submit_input", "scroll", "back", "wait"))
            return DeviceToolResult.error("后台屏不支持这个动作；没有改用主屏。", "background_action_unsupported")
        if (action == "tap" && arguments.text("node_id").isBlank()) return DeviceToolResult.error("后台坐标操作尚未提供；请选择已读出的元素。", "background_coordinates_unsupported")
        try {
            if (action == "wait") delay(arguments["duration_ms"]?.jsonPrimitive?.longOrNull?.coerceIn(100, 3000) ?: 600)
            val op = when (action) { "observe", "wait" -> "observe"; "type_text", "submit_input" -> "text"; else -> action }
            val sent = Bundle().apply { putString("op", op); putString("owner", owner); putString("screen", latest?.text("screen_id")) }
            if (op in setOf("tap", "text", "scroll")) {
                val nodes = latest?.get("nodes")?.jsonArray.orEmpty().map { it.jsonObject }
                val nodeId = arguments.text("node_id").ifBlank {
                    if (op == "scroll") nodes.filter { it["scrollable"] == JsonPrimitive(true) }.maxByOrNull { row ->
                        val box = row.getValue("bounds").jsonArray.map { it.jsonPrimitive.int }; (box[2] - box[0]).toLong() * (box[3] - box[1])
                    }?.text("node_id").orEmpty() else ""
                }
                val row = nodes.firstOrNull { it.text("node_id") == nodeId } ?: return refresh("stale_target")
                if (row["secret"] == JsonPrimitive(true)) return DeviceToolResult.error(DeviceSafetyPolicy.SECRET_FIELD, "secret_field")
                val target = DeviceTarget(latest!!.getValue("window_id").jsonPrimitive.int, row.text("view_id"), row.text("class_name"), row.text("text"), row.text("description"),
                    row.getValue("bounds").jsonArray.map { it.jsonPrimitive.int }, row["clickable"] == JsonPrimitive(true), row["editable"] == JsonPrimitive(true), true, true, false)
                val needs = DeviceTargetPolicy.needsConfirmation(action, target) || action == "submit_input" || arguments["submit"] == JsonPrimitive(true)
                val question = if (action == "submit_input" || arguments["submit"] == JsonPrimitive(true))
                    "提交后台输入框「${target.description.ifBlank { target.text }.take(60)}」？可能触发搜索或发送。"
                    else "后台操作：${target.text.ifBlank { target.description }.take(60)}"
                if (needs && !(foreground as? MeloAccessibilityService)?.confirmStep(question).let { it == true })
                    return DeviceToolResult.error("用户未允许后台步骤。", "user_declined")
                currentCoroutineContext().ensureActive()
                sent.putString("node", nodeId); sent.putString("fingerprint", row.text("fingerprint")); sent.putString("direction", arguments.text("direction"))
                sent.putBoolean("long", arguments["long"] == JsonPrimitive(true))
                if (action != "submit_input") sent.putString("text", arguments.text("text"))
                sent.putBoolean("submitOnly", action == "submit_input")
                sent.putBoolean("submit", action == "submit_input" || arguments["submit"] == JsonPrimitive(true))
            }
            sent.putBoolean("image", arguments["include_screenshot"] == JsonPrimitive(true))
            if (!allowed()) return DeviceToolResult.error("确认期间任务或手机授权已改变，后台步骤未执行。", "device_scope_changed")
            return decode(link!!.request(sent), action)
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (error: Exception) { return DeviceToolResult.error("后台步骤没有取得完整回执（${error.javaClass.simpleName}），不会在主屏重试。", "background_transport_failed") }
    }

    private suspend fun open(arguments: JsonObject): DeviceToolResult {
        if (!context.getSharedPreferences("melo.background", Context.MODE_PRIVATE).getBoolean("enabled", false))
            return DeviceToolResult.error("请用户在手机助手页开启后台操作并授权 Shizuku；模型不能自行开启。", "background_not_enabled")
        val requested = arguments.text("package_name").ifBlank { arguments.text("app_name") }
        val catalog = withContext(Dispatchers.IO) {
            (foreground as? MeloAccessibilityService)?.appCatalog() ?: AppCatalog(context.packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
                .map { LaunchableApp(it.activityInfo.packageName, it.loadLabel(context.packageManager).toString()) })
        }
        val candidates = catalog.exactPackage(requested).ifEmpty { catalog.exactName(requested) }
        if (candidates.size != 1) return catalog.openFailure(arguments.text("package_name"), arguments.text("app_name"), candidates.size > 1)
        val pkg = candidates.single().packageName
        if (pkg == context.packageName || DeviceSafetyPolicy.protectedApp(pkg)) return DeviceToolResult.error(DeviceSafetyPolicy.PROTECTED_APP, "protected_app")
        try {
            // Reading the current foreground is not authorization to move that app away from the user.
            // Only package metadata is needed here, not the contents of the user's unrelated foreground screen.
            val mainPackage = (foreground as? MeloAccessibilityService)?.foregroundPackage() ?: foreground.execute(buildJsonObject { put("action", "observe") }).let {
                if (!it.ok) return DeviceToolResult.error("无法核实主屏上的 App，未移动任何 App 到后台。", "main_observation_unavailable")
                it.data.text("package_name")
            }
            if (mainPackage == pkg && !(foreground as? MeloAccessibilityService)?.confirmStep("把「${candidates.single().name}」从主屏移到后台屏？").let { it == true })
                return DeviceToolResult.error("用户没有允许移动当前 App。", "user_declined")
            release()
            val connected = peerFactory()
            link = connected
            connected.connect()
            if (!allowed()) { release(); return DeviceToolResult.error("连接期间任务或手机授权已改变，后台 App 未启动。", "device_scope_changed") }
            background = true
            val uid = context.packageManager.getApplicationInfo(pkg, 0).uid
            val result = decode(connected.request(Bundle().apply { putString("op", "launch"); putString("owner", owner); putString("package", pkg); putInt("targetUid", uid) }), "open_app")
            return result
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (error: Exception) { release(); return DeviceToolResult.error("后台 App 未取得启动回执（${error.javaClass.simpleName}），不会改用主屏。", "background_launch_failed") }
    }

    private suspend fun refresh(code: String): DeviceToolResult {
        val peer = link ?: return DeviceToolResult.error("后台屏已结束。", "background_screen_closed")
        val refreshed = decode(peer.request(Bundle().apply { putString("op", "observe"); putString("owner", owner) }), "observe")
        if (!refreshed.ok) return refreshed
        return DeviceToolResult(JsonObject(refreshed.data + buildJsonObject { put("ok", false); put("code", code); put("fresh_screen", true); put("effect_state", "not_started") }), refreshed.jpeg)
    }
    private suspend fun collect(arguments: JsonObject): DeviceToolResult {
        val initialRows = latest?.get("nodes")?.jsonArray.orEmpty().map { it.jsonObject }
        val list = initialRows.firstOrNull { it.text("node_id") == arguments.text("node_id") && it["scrollable"] == JsonPrimitive(true) }
            ?: return DeviceToolResult.error("请选择后台屏上的列表。", "not_a_list")
        val items = linkedSetOf<String>()
        val messages = mutableListOf<JsonElement>()
        val limit = arguments["max_pages"]?.jsonPrimitive?.intOrNull ?: 10
        val until = arguments.text("until")
        val deadline = android.os.SystemClock.elapsedRealtime() + 100_000
        var pages = 0; var empty = 0; var changed = false; var reason = "page_limit"
        var pageResult: DeviceToolResult? = null
        for (page in 0 until limit) {
            currentCoroutineContext().ensureActive()
            if (!allowed()) { reason = "owner_changed"; break }
            val control = foreground as? MeloAccessibilityService
            if (control?.hasPhoneMessage() == true) { reason = "user_message"; break }
            if (control?.prepareBackgroundStep("后台读取列表") == false) { reason = "paused"; break }
            val current = latest ?: break
            val rows = current.getValue("nodes").jsonArray.map { it.jsonObject }
            val candidates = rows.withIndex().filter { (_, row) -> row["scrollable"] == JsonPrimitive(true) &&
                row.text("class_name") == list.text("class_name") && row.text("view_id") == list.text("view_id") && row.text("description") == list.text("description") }
            if (candidates.size != 1) { reason = "list_changed"; break }
            val (at, selected) = candidates.single()
            val direction = if (selected.text("class_name").contains("HorizontalScrollView") || selected.text("class_name").contains("ViewPager")) "right" else "down"
            fun parts(index: Int): List<String> {
                val row = rows[index]
                return (listOf(row.text("text"), row.text("description")) + rows.indices.filter { rows[it]["parent"]?.jsonPrimitive?.intOrNull == index }.flatMap(::parts))
                    .filter(String::isNotBlank).distinct()
            }
            val before = items.size
            rows.indices.filter { rows[it]["parent"]?.jsonPrimitive?.intOrNull == at }.forEach { index ->
                val text = parts(index).joinToString(" · ").take(300)
                if (text.isNotBlank() && items.sumOf(String::length) < 16000) items += text
            }
            pages++; empty = if (items.size == before) empty + 1 else 0
            when {
                until.isNotBlank() && items.any { it.contains(until, ignoreCase = true) } -> { reason = "found"; break }
                items.sumOf(String::length) >= 16000 -> { reason = "too_much"; break }
                current["truncated"] == JsonPrimitive(true) -> { reason = "partial_tree"; break }
                empty >= 2 -> { reason = "no_more"; break }
                android.os.SystemClock.elapsedRealtime() >= deadline -> { reason = "timeout"; break }
                page + 1 == limit -> break
            }
            val available = (selected["scroll_directions"] as? JsonArray).orEmpty().map { it.jsonPrimitive.content }
            if (available.isNotEmpty() && direction !in available) { reason = "no_more"; break }
            pageResult = execute(buildJsonObject {
                put("action", "scroll"); put("screen_id", current.text("screen_id")); put("node_id", selected.text("node_id"))
                put("direction", direction)
            })
            if (pageResult.data.text("effect_state") in setOf("applied", "unknown")) changed = true
            messages += (pageResult.data["user_said"] as? JsonArray).orEmpty()
            if (messages.isNotEmpty()) { reason = "user_message"; break }
            if (!pageResult.ok) { reason = pageResult.data.text("code").ifBlank { "scroll_unconfirmed" }; break }
            if (empty > 0) {
                delay(800); pageResult = execute(buildJsonObject { put("action", "observe") })
                messages += (pageResult.data["user_said"] as? JsonArray).orEmpty()
                if (!pageResult.ok) { reason = "observation_failed"; break }
                if (messages.isNotEmpty()) { reason = "user_message"; break }
            }
        }
        val snapshot = latest ?: return DeviceToolResult.error("后台屏没有可用的观察。", "background_collection_incomplete")
        val result = decode(Bundle().apply { putBoolean("ok", true); putString("data", snapshot.toString()) }, "collect")
        return DeviceToolResult(JsonObject(result.data + buildJsonObject {
            put("items", JsonArray(items.map(::JsonPrimitive))); put("pages", pages); put("stopped", reason)
            put("reached_end", reason == "no_more"); put("until_found", reason == "found"); put("effect_state", if (pageResult?.ok == false && changed) "unknown" else if (changed) "applied" else "read")
            if (messages.isNotEmpty()) put("user_said", JsonArray((result.data["user_said"] as? JsonArray).orEmpty() + messages))
            if (pageResult?.ok == false) { put("ok", false); put("code", "background_collection_incomplete"); put("hint", "Collected rows are partial; the list was not proved complete. Do not restart automatically.") }
        }), result.jpeg)
    }
    private fun decode(reply: Bundle, action: String): DeviceToolResult {
        val data = reply.getString("data")?.let { MeloJson.parseToJsonElement(it).jsonObject }
        val ok = reply.getBoolean("ok")
        if (data == null) return DeviceToolResult(buildJsonObject {
            put("ok", false); put("action", action); put("code", reply.getString("code", "missing_observation"))
            put("error", "后台进程未取得观察：${reply.getString("code", "missing_observation")}")
            put("effect_state", reply.getString("effectState", "unknown"))
            put("hint", "No reliable post-step observation was returned. Inspect the background screen; do not replay the step or switch to the physical screen.")
        })
        // Keep the immutable observation separately from the action's success: a refused action can still return a fresh screen.
        latest = data
        val outline = ScreenOutline.render(data.getValue("nodes").jsonArray.map { it.jsonObject }.mapIndexed { index, row ->
            OutlineNode(index + 1, row["parent"]?.jsonPrimitive?.intOrNull, row.text("text"), row.text("description"), row.text("view_id"), row.text("class_name"),
                row.getValue("bounds").jsonArray.map { it.jsonPrimitive.int }, row["clickable"] == JsonPrimitive(true), row["editable"] == JsonPrimitive(true),
                row["scrollable"] == JsonPrimitive(true), row["enabled"] != JsonPrimitive(false), row["focused"] == JsonPrimitive(true), row["checked"] != null,
                row["checked"] == JsonPrimitive(true), row["selected"] == JsonPrimitive(true),
                sensitive = row["clickable"] == JsonPrimitive(true) && DeviceTargetPolicy.sensitiveWord(row.text("text").ifBlank { row.text("description") }, row.text("view_id")) != null,
                submit = row["submit_available"] == JsonPrimitive(true), scrolls = (row["scroll_directions"] as? JsonArray).orEmpty().joinToString("/") { it.jsonPrimitive.content },
                actions = (row["actions"] as? JsonArray)?.map { it.jsonPrimitive.content })
        }).text
        val result = JsonObject(data + buildJsonObject {
            put("ok", ok); put("action", action); put("outline", outline); put("background", true)
            put("effect_state", reply.getString("effectState") ?: if (action == "observe" || action == "wait") "read" else if (ok) "applied" else "unknown")
            reply.getString("code")?.let { put("code", it); put("error", "后台操作回执：$it。核对新屏幕，不自动重试。") }
            if (reply.getBoolean("freshScreen")) put("fresh_screen", true)
            reply.getString("imageOmitted")?.let { put("screenshot_error", it) }
        })
        return DeviceToolResult((foreground as? MeloAccessibilityService)?.backgroundFeedback(result) ?: result, reply.getByteArray("image")?.let { Base64.encodeToString(it, Base64.NO_WRAP) })
    }
    private suspend fun release() {
        val peer = link ?: return
        try {
            val response = peer.request(Bundle().apply { putString("op", "release"); putString("owner", owner) })
            check(response.getBoolean("ok") && response.getBoolean("released")) { "background_release_unconfirmed" }
        } finally { try { peer.close() } finally { link = null; background = false; latest = null } }
    }
    override suspend fun close() = withContext(NonCancellable) {
        closed = true
        try { release() } finally { if (begun) { foreground.end(); begun = false } }
    }
    override fun end() { check(link == null) { "background_requires_suspending_close" }; closed = true; if (begun) foreground.end(); begun = false }
    private fun DeviceToolResult.withHint(hint: String) = DeviceToolResult(JsonObject(data + ("hint" to JsonPrimitive(hint))), jpeg)
}
