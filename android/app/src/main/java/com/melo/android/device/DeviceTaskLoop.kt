package com.melo.android.device

import com.melo.android.data.*
import kotlinx.serialization.json.*
import java.security.MessageDigest
import java.text.Normalizer

data class DeviceOutcome(val status: String, val answer: String = "", val error: String? = null, val verification: String? = null)

/** A batch may follow a single input through observations, never guess a new target. */
internal class PhoneBatchGuard(initialScreen: DeviceToolResult? = null) {
    sealed class Decision {
        data class Ready(val arguments: JsonObject) : Decision()
        data class Skipped(val code: String, val message: String) : Decision()
    }

    private val initial = initialScreen?.takeIf { it.ok }?.data
    private var latest = initial
    private var lastAction: String? = null
    private var input: JsonObject? = null
    private var stopped: Decision.Skipped? = null

    private fun changed(): Decision.Skipped = Decision.Skipped(
        "SCREEN_CHANGED_EARLY", "The input or its window changed. Observe and identify the target again before continuing.",
    ).also { stopped = it }

    private fun nodes(data: JsonObject) = (data["nodes"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
    private fun JsonObject.editable() = this["editable"] == JsonPrimitive(true) && this["enabled"] == JsonPrimitive(true)
    private fun JsonObject.focused() = editable() && this["focused"] == JsonPrimitive(true)

    private fun sameWindow(before: JsonObject, after: JsonObject): Boolean =
        listOf("package_name", "window_id", "display_id").all {
            before.text(it).isNotBlank() && before[it] == after[it]
        } && before["read_only"] != JsonPrimitive(true) && after["read_only"] != JsonPrimitive(true) &&
            before["stable"] != JsonPrimitive(false) && after["stable"] != JsonPrimitive(false)

    // Node numbers are scoped to one observation and may be recycled even
    // in the same app. Require a unique stable identity on both sides.
    private fun followedInput(args: JsonObject, before: JsonObject, after: JsonObject): JsonObject? {
        if (args.text("screen_id") != before.text("screen_id") || args["long"] == JsonPrimitive(true)) return null
        val prior = nodes(before)
        val id = args.text("node_id")
        val source = if (id.isNotBlank()) prior.singleOrNull { it.text("node_id") == id }
            else if (args.text("action") == "type_text") prior.singleOrNull { it.focused() } else null
        if (source == null || !source.editable()) return null
        val key = source.text("view_id")
        if (key.isBlank() || prior.count { it.text("view_id") == key } != 1) return null
        val current = nodes(after)
        val focused = current.singleOrNull { it.focused() } ?: return null
        if (current.singleOrNull { it.text("view_id") == key } != focused) return null
        if (listOf("class_name", "input_type", "input_purpose", "bounds").any { source[it] != focused[it] }) return null
        if (focused.text("node_id").isBlank()) return null
        return focused
    }

    fun prepare(args: JsonObject): Decision {
        stopped?.let { return it }
        val action = args.text("action")
        if (lastAction == null) return Decision.Ready(args)
        if (action == "observe" || action == "wait") return Decision.Ready(args)
        val current = latest ?: return changed()
        val original = initial ?: return changed()
        val screen = args.text("screen_id")
        if (action !in setOf("type_text", "submit_input") || !sameWindow(original, current)) return changed()
        if (screen.isBlank() || screen != original.text("screen_id")) return changed()
        val target = input ?: return changed()
        val id = args.text("node_id")
        if (id.isNotBlank()) {
            val old = nodes(original).singleOrNull { it.text("node_id") == id } ?: return changed()
            if (old.text("view_id") != target.text("view_id")) return changed()
        } else if (action == "submit_input" || "node_id" in args) return changed()
        return Decision.Ready(JsonObject(args + mapOf(
            "screen_id" to JsonPrimitive(current.text("screen_id")), "node_id" to JsonPrimitive(target.text("node_id")),
        )))
    }

    fun record(args: JsonObject, result: DeviceToolResult) {
        val action = args.text("action")
        val before = latest
        val after = result.data.takeIf { result.ok && it.text("screen_id").isNotBlank() && it.text("package_name").isNotBlank() }
        lastAction = action
        latest = after
        input = null
        when {
            result.data.text("code") == "user_declined" ->
                stopped = Decision.Skipped("user_declined", "User declined the previous action.")
            !result.ok -> stopped = Decision.Skipped("PRIOR_ACTION_FAILED", "The previous action failed.")
            action in setOf("finish", "handoff") ->
                stopped = Decision.Skipped("BATCH_STOPPED_EARLY", "The previous action ended the batch.")
            action in setOf("tap", "type_text") -> {
                if (before == null || after == null || !sameWindow(before, after)) { changed(); return }
                if (args["submit"] != JsonPrimitive(true)) input = followedInput(args, before, after)
            }
        }
    }
}

/** Model prose and a successful gesture are never a completion receipt. */
object DeviceCompletion {
    /** Normalize UI text for tolerant completion verification (NFKC, collapse whitespace, trim ellipsis, case-insensitive). */
    internal fun normalizeVisibleText(raw: String): String =
        Normalizer.normalize(raw, Normalizer.Form.NFKC)
            .trim()
            .trimEnd('…', '.')
            .replace(Regex("\\s+"), " ")
            .lowercase()

    internal fun matchesVisibleText(screen: JsonObject, expectedText: String): Boolean {
        if (expectedText.isBlank()) return true
        val target = normalizeVisibleText(expectedText)
        if (target.isEmpty()) return true
        return screen["nodes"]?.jsonArray.orEmpty().any { el ->
            val node = el.jsonObject
            val text = normalizeVisibleText(node.text("text"))
            val desc = normalizeVisibleText(node.text("description"))
            text == target || desc == target ||
                (text.isNotEmpty() && text.contains(target)) ||
                (desc.isNotEmpty() && desc.contains(target))
        }
    }

    /** Foreground identity is independent of animation within the launched app.
     * This receipt certifies only open_app, never a page, search or playback.
     */
    fun verifyAppLaunch(expectedPackage: String, launched: DeviceToolResult?, current: DeviceToolResult): DeviceToolResult {
        if (launched?.ok != true || !current.ok || launched.data.text("target_package") != expectedPackage ||
            launched.data.text("package_name") != expectedPackage || current.data.text("package_name") != expectedPackage ||
            launched.data.text("screen_id").isBlank() || current.data.text("screen_id").isBlank())
            return DeviceToolResult.error("未核实目标 App 的当前前台窗口。", "unverified_launch")
        return DeviceToolResult(JsonObject(current.data + ("verification" to "visible_facts".jp())))
    }
    fun verify(arguments: JsonObject, previous: DeviceToolResult?, current: DeviceToolResult): DeviceToolResult {
        if (previous == null || !previous.ok || previous.data.text("screen_id").isBlank() || arguments.text("screen_id") != previous.data.text("screen_id"))
            return DeviceToolResult.error("完成证据未引用最近画面，请重新观察。", "stale_evidence")
        if (!current.ok) return current
        val temporary = previous.data["background"] == JsonPrimitive(true) || current.data["background"] == JsonPrimitive(true) || current.data.text("screen_id").startsWith("b:")
        if (arguments.text("action") == "finish" && temporary && arguments.text("delivery") != "read_result") return DeviceToolResult(buildJsonObject {
            current.data.forEach { (key, value) -> if (key !in setOf("verification", "native_completion")) put(key, value) }
            put("ok", false); put("code", "background_delivery_required"); put("effect_state", "not_started"); put("fresh_screen", true)
            put("error", "当前页面只在临时副屏中，收尾会销毁；尚未交付可持续使用的App状态。")
            put("hint", "Only information returned to the user may finish here with delivery=read_result. For app_state, explicitly request phone_open for this same app with background=false and obtain native user confirmation for same-task transfer. If the physical screen must stay unchanged or transfer is refused/unavailable, finish needs_user or blocked. Do not relaunch or replay an uncertain transfer.")
        }, current.jpeg)
        if (current.data["stable"]?.jsonPrimitive?.booleanOrNull == false) return DeviceToolResult.error("校验期间页面仍在变化，请等待稳定后重新检查。", "unstable_evidence")
        if (current.data.text("screen_id").isBlank()) return DeviceToolResult.error("无法取得可校验画面。", "unverified_goal")
        val expectedPackage = arguments.text("expected_package")
        val expectedText = arguments.text("visible_text")
        fun matches(screen: JsonObject): Boolean {
            if (expectedPackage.isNotBlank() && screen.text("package_name") != expectedPackage) return false
            if (!matchesVisibleText(screen, expectedText)) return false
            return true
        }
        return if (matches(previous.data) && matches(current.data)) DeviceToolResult(JsonObject(current.data + ("verification" to "visible_facts".jp())))
        else DeviceToolResult.error("最新画面不符合声明的完成证据，请调整操作或诚实报告受阻。", "unverified_goal")
    }
    /**
     * What [verify] established, in the form the shared goal check reads (goal.js shownGoalReceipt): the
     * named text was on the screen of the named app when the host read it again. Only a finish that
     * named both carries it; a finish that named neither was checked against nothing.
     */
    fun shown(goal: String, arguments: JsonObject, checked: DeviceToolResult): DeviceToolResult {
        val text = arguments.text("visible_text"); val expectedPackage = arguments.text("expected_package")
        if (!checked.ok || checked.data.text("verification") != "visible_facts" || text.isBlank() || expectedPackage.isBlank() || checked.data.text("package_name") != expectedPackage) return checked
        return DeviceToolResult(JsonObject(checked.data + ("native_completion" to buildJsonObject {
            put("version", 1); put("predicate", "screen.shows"); put("checked", true); put("goal", goal); put("source", "ui_tree")
            put("packageName", expectedPackage); put("screenId", checked.data.text("screen_id")); put("text", text.take(300))
        })), checked.jpeg)
    }
}

/** Progress describes the observed page, not the transport used to capture it. */
object DeviceProgress {
    fun fingerprint(result: DeviceToolResult): String {
        val data = result.data
        val rows = data["nodes"] as? JsonArray ?: JsonArray(emptyList())
        val content = buildJsonObject {
            for (key in listOf("ok", "package_name", "window_title", "display_id", "window_width", "window_height", "apps", "total_apps", "next_offset")) data[key]?.let { put(key, it) }
            put("nodes", JsonArray(rows.map { row -> JsonObject(row.jsonObject.filterKeys { it != "node_id" }) }))
            if (data.text("action") == "shell") for (key in listOf("stdout", "stderr", "exitCode", "done", "started", "timedOut", "cancelled")) data[key]?.let { put(key, it) }
            // An error class matters; launch/capture hints do not describe the page.
            if (!result.ok) data["code"]?.let { put("code", it) }
        }
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(content.toString().toByteArray())
        // Pixels are useful for games/custom surfaces without a usable UI tree.
        // Optional JPEG capture cannot turn an unchanged editable tree into progress.
        if (ObservationPolicy.needsScreenshot(rows)) result.jpeg?.let { digest.update(it.toByteArray()) }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
