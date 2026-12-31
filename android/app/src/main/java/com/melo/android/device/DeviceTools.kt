package com.melo.android.device

import com.melo.android.data.*
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

data class DeviceObservation(val data: JsonObject, val jpeg: String? = null)
// Set by native selection code only. Never infer this from model arguments,
// a service response, or an error message. A permission refusal is distinct.
data class DeviceToolResult(val data: JsonObject, val jpeg: String? = null, val preflight: Boolean = false) {
    val ok get() = data["ok"]?.jsonPrimitive?.booleanOrNull == true
    companion object {
        fun error(message: String, code: String = "execution_error") = DeviceToolResult(buildJsonObject { put("ok", false); put("code", code); put("error", message.take(500)) })
    }
}
/**
 * `id` is what the loop knows the call by and is unique within the reply. `wireId` is the id the
 * provider's own message carries for it, which a result has to name on the wire; the two differ only
 * when the provider reused an id it had already used earlier in the same reply.
 */
data class DeviceCall(val id: String, val name: String, val arguments: JsonObject, val wireId: String = id)
data class DeviceTurn(val text: String, val calls: List<DeviceCall>, val wire: List<JsonObject>, val model: String? = null, val inputTokens: Long? = null)
@Serializable data class DeviceStep(val action: String, val ok: Boolean, val detail: String, val at: String = now(), val callId: String = "", val durationMs: Long = 0, val code: String = "", val recoveryCount: Int = 0)
@Serializable data class DeviceTaskContext(val chatId: String, val agentId: String, val projectId: String? = null, val connectionId: String)
@Serializable data class DeviceRun(val id: String = newId(), val goal: String, val connectionName: String, val status: String = "running", val startedAt: String = now(), val finishedAt: String? = null, val steps: List<DeviceStep> = emptyList(), val answer: String = "", val error: String? = null, val taskContext: DeviceTaskContext? = null, val verification: String? = null,
    val executionMode: String = "probe", val modelRequests: Int? = null, val scriptId: String? = null, val scriptRevision: Int? = null, val cacheId: String? = null, val cacheNote: String = "", val parentRunId: String? = null,
    val cacheLookupMs: Long = 0, val cacheReplayMs: Long = 0, val cacheFallbackMs: Long = 0, val cacheIncompatible: Int = 0, val learnedScriptIds: List<String> = emptyList())

/**
 * The canonical form of one phone step, `{action, …}`: what a session validates and executes, what
 * scripts record and what receipts name. The model does not write it; it calls the tools in
 * [PhoneTools], and each call is turned into this form.
 */
object DeviceTools {
    val actions = setOf("observe", "list_apps", "open_app", "open_link", "intent", "tap", "type_text", "submit_input", "swipe", "scroll", "collect",
        "back", "home", "recents", "notifications", "wait", "handoff", "notify", "clipboard", "shell", "checkpoint", "finish")
    /** Steps that work beside the screen and return no screen of their own. */
    val offScreen = setOf("notify", "clipboard", "shell")
    /** Steps that change what is on the screen or in an app. */
    val effects = setOf("open_app", "open_link", "intent", "tap", "type_text", "submit_input", "swipe", "scroll", "back", "home", "recents", "notifications")
    private val fields = setOf("action", "include_screenshot", "screen_id", "node_id", "text", "package_name", "app_name", "query", "browse", "offset", "limit", "x", "y", "end_x", "end_y",
        "duration_ms", "window_id", "outcome", "summary", "goal", "expected_package", "visible_text", "url", "detail",
        "long", "submit", "direction", "max_pages", "until", "reason", "kind", "hour", "minute", "seconds", "message", "number", "destination", "mode", "page",
        "get", "title", "begin", "end", "location", "all_day", "days", "background", "command", "timeout_ms", "delivery", "playing")
    private fun JsonObject.flag(name: String, only: String) = this[name]?.let { require(text("action") == only && it is JsonPrimitive && !it.isString && it.booleanOrNull != null) { "$name 仅用于 $only，且必须是 boolean。" } }
    private fun JsonObject.whole(name: String, range: IntRange): Int {
        val value = this[name] as? JsonPrimitive
        require(value != null && !value.isString && value.intOrNull != null && value.int in range) { "$name 必须是 ${range.first}–${range.last} 的整数。" }
        return value.int
    }
    fun validate(arguments: JsonObject) {
        val action = arguments.text("action")
        require(action in actions) { "未知设备操作。" }
        require(arguments.keys.all { it in fields }) { "设备参数包含未知字段。" }
        require(arguments.toString().length <= 12_000) { "设备参数过长。" }
        arguments["delivery"]?.let { require(action == "finish" && it is JsonPrimitive && it.isString && it.content in setOf("read_result", "app_state")) { "delivery仅用于finish，必须是read_result或app_state。" } }
        require((arguments["command"] == null && arguments["timeout_ms"] == null) || action == "shell") { "command/timeout_ms 仅用于 shell。" }
        if (action == "shell") {
            require(arguments["command"] is JsonPrimitive && arguments.getValue("command").jsonPrimitive.isString) { "shell 需要 command。" }
            arguments["timeout_ms"]?.let { arguments.whole("timeout_ms", 100..60000) }
            com.melo.android.device.shell.ShellPolicy.validate(arguments.text("command"), arguments["timeout_ms"]?.jsonPrimitive?.intOrNull ?: 30000)
        }
        arguments["background"]?.let { require(action in setOf("open_app", "observe") && it is JsonPrimitive && !it.isString && it.booleanOrNull != null) { "background 仅用于 open_app/observe，且必须是 boolean。" } }
        arguments["window_id"]?.let { require(action == "observe" && it is JsonPrimitive && !it.isString && it.intOrNull != null && it.int >= 0) { "window_id 仅用于 observe，且必须是非负整数。" } }
        arguments.flag("include_screenshot", "observe"); arguments.flag("detail", "observe"); arguments.flag("browse", "list_apps"); arguments.flag("long", "tap"); arguments.flag("submit", "type_text")
        arguments.flag("get", "clipboard"); arguments.flag("playing", "finish"); arguments.flag("all_day", "intent")
        // dsh-Go's limits: a title of 100, a text of 2000 characters.
        if (action == "notify") require(arguments.text("title").isNotBlank() && arguments.text("title").length <= 100 && arguments.text("text").length <= 2000) { "notify 需要不超过 100 字的 title，正文不超过 2000 字。" }
        if (action == "clipboard") require((arguments["get"]?.jsonPrimitive?.booleanOrNull == true) != (arguments["text"] != null)) { "clipboard 要么 text 写入，要么 get=true 读取，二选一。" }
        if (action == "checkpoint") {
            require(arguments.text("goal").isNotBlank() && arguments.text("goal").length <= 4000) { "checkpoint 需要明确的子流程 goal。" }
            require(arguments.text("screen_id").isNotBlank() && arguments.text("expected_package").isNotBlank() && arguments.text("expected_package").length <= 160 && arguments.text("visible_text").isNotBlank() && arguments.text("visible_text").length <= 300) { "checkpoint 需要当前 screen_id、expected_package 和精确 visible_text。" }
        }
        if (action == "finish") {
            require(arguments.text("outcome") in setOf("achieved", "blocked", "needs_user")) { "finish 需要明确 outcome。" }
            require(arguments.text("summary").isNotBlank() && arguments.text("summary").length <= 2000) { "finish 需要不超过 2000 字符的 summary。" }
            if (arguments.text("outcome") == "achieved") {
                require(arguments.text("screen_id").isNotBlank()) { "完成校验需要最近 screen_id。" }
                require(arguments.text("expected_package").isNotBlank() || arguments.text("visible_text").isNotBlank()) { "请提供 expected_package 或 visible_text 作为可检查证据。" }
                require(arguments.text("expected_package").length <= 160 && arguments.text("visible_text").length <= 300) { "完成证据过长。" }
            }
        }
        if (action == "list_apps") {
            arguments["query"]?.let { require(it is JsonPrimitive && it.isString && it.content.length <= 160) { "query 必须是不超过 160 字符的名称或包名。" } }
            val browsing = arguments["browse"]?.jsonPrimitive?.booleanOrNull == true
            require(arguments.text("query").isNotBlank() || browsing) { "查找 App 请提供 query；已知准确名称可直接 open_app。仅浏览完整 App 清单时使用 browse=true。" }
            for (name in listOf("offset", "limit")) arguments[name]?.let {
                require(it is JsonPrimitive && !it.isString && it.intOrNull != null) { "$name 必须是整数。" }
                require(if (name == "offset") it.int >= 0 else it.int in 1..200) { "$name 超出范围。" }
                if (name == "limit") require(browsing || it.int <= 20) { "定向查找每页最多 20 个候选；仅完整清单浏览可用 browse=true 请求更大页面。" }
            }
        }
        if (action == "open_link") {
            val url = arguments["url"] as? JsonPrimitive
            require(url != null && url.isString && url.content.startsWith("https://") && url.content.length in 1..2048) { "open_link 需要具体视频的 HTTPS url。" }
        }
        if (action == "open_app") {
            require(arguments.text("package_name").isNotBlank() || arguments.text("app_name").isNotBlank()) { "open_app 需要明确 app_name 或 package_name，不能用空名称浏览 App 清单。" }
            require(arguments.text("package_name").length <= 160 && arguments.text("app_name").length <= 160) { "App 名称或包名过长。" }
        }
        // A system key that leaves the app names no target; back leaves one particular page.
        if (action in setOf("tap", "type_text", "submit_input", "swipe", "scroll", "collect", "back")) require(arguments.text("screen_id").isNotBlank()) { "请先 observe 并提供 screen_id。" }
        if (action == "swipe") {
            val points = listOf("x", "y", "end_x", "end_y").map { key ->
                val value = arguments[key] as? JsonPrimitive
                require(value != null && !value.isString && value.intOrNull != null) { "swipe 需要整数起点和终点。" }
                value.int.toDouble()
            }
            val dx = points[2] - points[0]; val dy = points[3] - points[1]
            require(dx * dx + dy * dy >= 48.0 * 48.0) { "swipe 至少移动 48 个画面像素；点击必须使用 tap 并经过目标校验。" }
        }
        if (action == "scroll") require(arguments.text("direction") in PhoneTools.directions) { "scroll 需要方向 down / up / right / left。" }
        if (action == "collect") {
            require(arguments.text("node_id").isNotBlank()) { "collect 需要列表的 node_id。" }
            arguments["max_pages"]?.let { arguments.whole("max_pages", 1..30) }
            require(arguments.text("until").length <= 200) { "until 过长。" }
        }
        if (action == "handoff") require(arguments.text("reason").isNotBlank() && arguments.text("reason").length <= 300) { "handoff 需要一句不超过 300 字符的说明。" }
        if (action == "intent") {
            val kind = arguments.text("kind")
            require(kind in PhoneTools.intentKinds) { "未知的系统请求。" }
            require(listOf("message", "number", "destination", "app_name", "package_name").all { arguments.text(it).length <= 300 } && arguments.text("text").length <= 4000) { "系统请求的参数过长。" }
            when (kind) {
                "alarm" -> {
                    arguments.whole("hour", 0..23); arguments.whole("minute", 0..59)
                    arguments["days"]?.let { days -> require(days is JsonArray && days.size in 1..7 && days.all { (it as? JsonPrimitive)?.intOrNull in 1..7 }) { "days 是 1（周一）到 7（周日）的整数列表。" } }
                }
                "calendar" -> {
                    require(arguments.text("title").isNotBlank() && arguments.text("title").length <= 300) { "calendar 需要日程标题。" }
                    val begin = DeviceTimes.parse(arguments.text("begin")) ?: throw IllegalArgumentException("begin 需要时间，例如 2026-11-16T09:30、2026-11-16T09:30+11:00 或 2026-11-16。")
                    if (arguments.text("end").isNotBlank()) { val end = DeviceTimes.parse(arguments.text("end")) ?: throw IllegalArgumentException("end 的时间格式不对。"); require(end.millis >= begin.millis) { "end 不能早于 begin。" } }
                }
                "timer" -> arguments.whole("seconds", 1..86_400)
                "dial" -> require(arguments.text("number").matches(Regex("[+0-9][0-9 ()*#-]{1,30}"))) { "dial 需要电话号码。" }
                "sms" -> require(arguments.text("number").matches(Regex("[+0-9][0-9 ()-]{1,30}")) && arguments.text("text").isNotBlank()) { "sms 需要号码和正文。" }
                "share" -> require(arguments.text("text").isNotBlank()) { "share 需要要分享的文字。" }
                "navigate" -> require(arguments.text("destination").isNotBlank() && arguments.text("mode").ifBlank { "drive" } in setOf("drive", "walk", "bike", "transit")) { "navigate 需要目的地；mode 为 drive / walk / bike / transit。" }
                "settings" -> {
                    val page = arguments.text("page").ifBlank { "home" }
                    require(page in DeviceIntentPages.all) { "未知的设置页。" }
                    if (page in DeviceIntentPages.perApp) require(arguments.text("package_name").isNotBlank() || arguments.text("app_name").isNotBlank()) { "这个设置页需要指定 App。" }
                }
                "browser" -> require(DeviceIntents.isSafeBrowserUrl(arguments.text("url"))) { "browser 需要公开的 http(s) 网址（不支持本地/内网地址或含凭据的链接）。" }
            }
        }
        if (action == "submit_input") require(arguments.text("node_id").isNotBlank()) { "提交需要 focused editable node_id。" }
        if (action == "type_text") {
            arguments["node_id"]?.let { id ->
                require(id is JsonPrimitive && id.isString && id.content.isNotBlank() && id.content.length <= 64) { "node_id 必须为有效的输入框编号。" }
            }
            require(arguments["text"] is JsonPrimitive && arguments.getValue("text").jsonPrimitive.isString && arguments.text("text").length <= 4000) { "请输入不超过 4000 字符的 text。" }
        }
    }
}

/**
 * A time the model gives for a calendar entry, read as dsh-Go reads it: with an offset; else a local date
 * and time in the phone's zone; else a date alone, which makes the entry all-day.
 */
object DeviceTimes {
    class Time(val millis: Long, val dateOnly: Boolean)
    fun parse(value: String, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): Time? {
        val text = value.trim().replace(' ', 'T')
        if (text.isEmpty()) return null
        runCatching { return Time(java.time.OffsetDateTime.parse(text).toInstant().toEpochMilli(), false) }
        runCatching { return Time(java.time.LocalDateTime.parse(text).atZone(zone).toInstant().toEpochMilli(), false) }
        runCatching { return Time(java.time.LocalDate.parse(text).atStartOfDay(zone).toInstant().toEpochMilli(), true) }
        return null
    }
}

/** The settings pages a request can name. Kept free of Android classes so that validation runs anywhere. */
object DeviceIntentPages {
    val perApp = setOf("app_details", "app_notifications")
    val all = setOf("home", "wifi", "bluetooth", "network", "airplane", "display", "sound", "battery", "location", "date", "storage", "nfc", "apps") + perApp
}
