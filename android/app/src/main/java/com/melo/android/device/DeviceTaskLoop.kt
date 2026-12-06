package com.melo.android.device

import com.melo.android.data.*
import kotlinx.serialization.json.*
import java.security.MessageDigest
import java.text.Normalizer

data class DeviceOutcome(val status: String, val answer: String = "", val error: String? = null, val verification: String? = null)

/** Coordinates sequential execution of a short phone-action batch within one model turn. */
internal class PhoneBatchGuard {
    sealed class Decision {
        data class Ready(val arguments: JsonObject) : Decision()
        data class Skipped(val code: String, val message: String) : Decision()
    }
    private var stepCount = 0
    private var initialScreenId = ""
    private var initialPackage = ""
    private var latestScreenId = ""
    private var latestPackage = ""
    private var latestNodes: List<JsonObject> = emptyList()
    private var initialNodes: List<JsonObject> = emptyList()
    private var lastAction = ""
    private var stoppedCode: String? = null
    private var stoppedMessage: String? = null

    fun prepare(args: JsonObject): Decision {
        stoppedCode?.let { code ->
            return Decision.Skipped(code, stoppedMessage ?: "Previous phone action ended this batch.")
        }
        val action = args.text("action")
        if (stepCount == 0) {
            initialScreenId = args.text("screen_id")
            return Decision.Ready(args)
        }
        if (lastAction in setOf("finish", "handoff")) {
            return Decision.Skipped("BATCH_STOPPED_EARLY", "Previous action ($lastAction) ended this batch; inspect the returned screen.")
        }
        val reqScreen = args.text("screen_id")
        if (reqScreen.isBlank() || latestScreenId.isBlank() || reqScreen == latestScreenId) {
            return Decision.Ready(args)
        }
        // The screen advanced during an earlier step in this same batch.
        val noNodeTarget = args.text("node_id").isBlank() && args["x"] == null
        if (noNodeTarget && action in setOf("observe", "wait", "back", "home", "recents", "notifications", "scroll", "finish", "checkpoint")) {
            return Decision.Ready(JsonObject(args + ("screen_id" to JsonPrimitive(latestScreenId))))
        }
        // Safe chaining for tap -> type_text / submit_input on an editable input in the same app
        // (including Android Settings' search intelligence overlay). Supports omitted node_id!
        val compatiblePkg = initialPackage.isNotBlank() && (
            latestPackage == initialPackage ||
                (initialPackage == "com.android.settings" && latestPackage == "com.google.android.settings.intelligence")
            )
        if (action in setOf("type_text", "submit_input") && lastAction in setOf("tap", "type_text") && compatiblePkg) {
            val origId = args.text("node_id")
            val origNode = if (origId.isNotBlank()) initialNodes.singleOrNull { it.text("node_id") == origId } else null
            val origViewId = origNode?.text("view_id").orEmpty()
            val mapped = when {
                origId.isNotBlank() && latestNodes.any { it.text("node_id") == origId && it["editable"]?.jsonPrimitive?.booleanOrNull == true } -> origId
                origViewId.isNotBlank() -> latestNodes.firstOrNull { it.text("view_id") == origViewId && it["editable"]?.jsonPrimitive?.booleanOrNull == true }?.text("node_id")
                else -> latestNodes.singleOrNull { it["focused"]?.jsonPrimitive?.booleanOrNull == true && it["editable"]?.jsonPrimitive?.booleanOrNull == true }?.text("node_id")
                    ?: latestNodes.singleOrNull { it["editable"]?.jsonPrimitive?.booleanOrNull == true && it["enabled"]?.jsonPrimitive?.booleanOrNull != false }?.text("node_id")
            }
            if (!mapped.isNullOrBlank()) {
                return Decision.Ready(JsonObject(args + ("screen_id" to JsonPrimitive(latestScreenId)) + ("node_id" to JsonPrimitive(mapped))))
            }
        }
        return Decision.Skipped("SCREEN_CHANGED_EARLY", "Screen changed after step $stepCount ($lastAction -> $latestPackage); skipped remaining batched $action so you can target the updated screen.")
    }

    fun record(args: JsonObject, result: DeviceToolResult) {
        val action = args.text("action")
        stepCount++
        lastAction = action
        val newScreenId = result.data.text("screen_id")
        val newPkg = result.data.text("package_name")
        val newNodes = (result.data["nodes"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
        if (stepCount == 1) {
            if (initialScreenId.isBlank()) initialScreenId = newScreenId
            initialPackage = newPkg
            initialNodes = newNodes
        }
        if (newScreenId.isNotBlank()) latestScreenId = newScreenId
        if (newNodes.isNotEmpty()) latestNodes = newNodes
        if (!result.ok) {
            stoppedCode = "PRIOR_ACTION_FAILED"
            stoppedMessage = "Previous phone action ($action) failed; remaining batched action was not executed."
        } else if (result.data.text("code") == "user_declined") {
            stoppedCode = "user_declined"
            stoppedMessage = "User declined the previous action; remaining batched actions were skipped."
        } else if (stepCount > 1 && latestPackage.isNotBlank() && newPkg.isNotBlank() && newPkg != latestPackage &&
            !(latestPackage == "com.android.settings" && newPkg == "com.google.android.settings.intelligence") &&
            action !in setOf("open_app", "open_link", "intent", "home", "back")) {
            stoppedCode = "SCREEN_CHANGED_EARLY"
            stoppedMessage = "App changed unexpectedly to $newPkg after $action; remaining batched actions were skipped."
        }
        if (newPkg.isNotBlank()) latestPackage = newPkg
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
