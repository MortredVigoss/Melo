package com.melo.android.device

import com.melo.android.core.LoopTrace
import com.melo.android.core.SharedCoreTurn

import com.melo.android.data.*
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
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
        // Safe chaining for tap -> type_text / submit_input on the same editable input in the same app.
        if (action in setOf("type_text", "submit_input") && lastAction in setOf("tap", "type_text") &&
            initialPackage.isNotBlank() && latestPackage == initialPackage) {
            val origId = args.text("node_id")
            val origNode = initialNodes.singleOrNull { it.text("node_id") == origId }
            val origViewId = origNode?.text("view_id").orEmpty()
            val mapped = when {
                latestNodes.any { it.text("node_id") == origId && it["editable"]?.jsonPrimitive?.booleanOrNull == true } -> origId
                origViewId.isNotBlank() -> latestNodes.firstOrNull { it.text("view_id") == origViewId && it["editable"]?.jsonPrimitive?.booleanOrNull == true }?.text("node_id")
                else -> latestNodes.singleOrNull { it["focused"]?.jsonPrimitive?.booleanOrNull == true && it["editable"]?.jsonPrimitive?.booleanOrNull == true }?.text("node_id")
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

/** Pure coroutine loop: fixtureable without a phone, service or live model. */
class DeviceTaskLoop(
    private val protocol: String,
    private val next: suspend (List<JsonObject>) -> DeviceTurn,
    private val execute: suspend (JsonObject) -> DeviceToolResult,
    private val onStep: suspend (DeviceStep) -> Unit,
    private val onPhase: (String) -> Unit = {},
    private val maxSteps: Int = 30,
    private val onResult: suspend (JsonObject, DeviceToolResult) -> Unit = { _, _ -> },
    private val core: SharedCoreTurn? = null,
) {
    suspend fun run(goal: String): DeviceOutcome {
        val history = DeviceAgentClient.initial(protocol, goal)
        val launches = DeviceLaunchGuard()
        val callIds = mutableSetOf<String>()
        var latestScreen: DeviceToolResult? = null
        var previous: DeviceToolResult? = null
        var recovery = 0
        var finalRecovery = false
        var discoveryRecovery = false
        var launchHintGiven = false
        for (step in 1..maxSteps) {
            currentCoroutineContext().ensureActive()
            onPhase("模型正在决定第 $step 步…")
            DeviceContextBudget.compact(history, protocol)
            if (core?.active == false) return DeviceOutcome("blocked", error = "共享 Agent 已停止（${core.reason}）。已有步骤保留。")
            core?.request()
            val turn = next(history)
            currentCoroutineContext().ensureActive()
            for (call in turn.calls) {
                require(call.id.isNotBlank() && call.id.length <= 256 && callIds.add(call.id)) { "模型返回了无效或重复的调用编号，已停止，未重复执行。" }
            }
            history += turn.wire
            if (turn.calls.isEmpty()) {
                core?.event("feedback")
                if (previous?.data?.text("code") == "app_not_found" && !discoveryRecovery) {
                    discoveryRecovery = true; recovery++
                    history += message("The app could not be opened by that name. Before concluding the app is unavailable, search all apps with phone_apps (a shorter name, another language, part of the package) and look through the candidates, or go to the home screen and use the launcher's search. Never repeat the same failing arguments or open unrelated candidates. Do not install apps or change permissions. Keep the user's goal.")
                    continue
                }
                if (!finalRecovery) {
                    finalRecovery = true; recovery++
                    history += message("A final text reply is not a verified outcome. Call phone_finish with outcome achieved, blocked or needs_user and a summary. achieved requires the latest screen id and expected_package and/or visible text of that screen. If the goal cannot be checked from visible facts, use needs_user. Do not invent evidence.")
                    continue
                }
                return DeviceOutcome(if (previous?.ok == false) "blocked" else "needs_user", turn.text.take(2000), "模型未提交可校验结果，未标记为完成。")
            }
            core?.calls(turn.calls.map { it.id to it.name }, turn.calls.associate { it.id to it.arguments }, requireAll = false)
            val batchGuard = PhoneBatchGuard()
            var earlyOutcome: DeviceOutcome? = null
            var batchHint: String? = null
            for (call in turn.calls) {
                currentCoroutineContext().ensureActive()
                val decision = batchGuard.prepare(call.arguments)
                val effectiveArgs = when (decision) {
                    is PhoneBatchGuard.Decision.Ready -> decision.arguments
                    is PhoneBatchGuard.Decision.Skipped -> call.arguments
                }
                val action = effectiveArgs.text("action")
                onPhase("第 $step 步 · $action")
                val started = System.nanoTime()
                val launchCount = if (action == "open_app") launches.count(effectiveArgs) else 0
                val hardRepeatedLaunch = action == "open_app" && launchCount >= 4
                val softRepeatedLaunch = action == "open_app" && launchCount in 2..3
                val result = if (decision is PhoneBatchGuard.Decision.Skipped) {
                    DeviceToolResult.error(decision.message, decision.code)
                } else try {
                    DeviceTools.validate(effectiveArgs)
                    if (core != null && !core.permits(call.id)) DeviceToolResult.error("Shared loop refused this operation.", core.rejection(call.id))
                    else if (hardRepeatedLaunch) DeviceToolResult.error("同一 App 已反复请求打开；已停止重复执行。请检查现有页面或缩小目标。", "repeated_launch")
                    else if (softRepeatedLaunch) {
                        val targetName = effectiveArgs.text("app_name").ifBlank { effectiveArgs.text("package_name") }
                        DeviceToolResult.error("You've launched $targetName $launchCount times with no progress. Inspect the current screen or try a different approach instead of relaunching.", "repeated_launch")
                    }
                    else if (action in setOf("finish", "checkpoint")) {
                        if (action == "finish" && effectiveArgs.text("outcome") != "achieved" && previous?.data?.text("code") == "app_not_found" && !discoveryRecovery) {
                            discoveryRecovery = true
                            DeviceToolResult.error("Before concluding the app is unavailable, search all apps with phone_apps (a shorter name, another name, part of the package) and look through the candidates, or go to the home screen and use the launcher's search. Do not repeat failing arguments, install apps or change permissions. If still blocked or ambiguous, finish honestly; this recovery is offered only once.", "discovery_required")
                        }
                        else if (action == "finish" && effectiveArgs.text("outcome") != "achieved") DeviceToolResult(buildJsonObject { put("ok", true) })
                        else if (latestScreen?.data?.text("screen_id") != effectiveArgs.text("screen_id")) DeviceToolResult.error("请使用最近 screen_id。", "stale_evidence")
                        else DeviceCompletion.verify(effectiveArgs, latestScreen, execute(buildJsonObject {
                            put("action", "observe")
                            latestScreen.data["window_id"]?.jsonPrimitive?.intOrNull?.let { put("window_id", it) }
                        }))
                    } else kotlinx.coroutines.withContext(LoopTrace.ToolScope(call.id)) { execute(effectiveArgs) }
                } catch (e: IllegalArgumentException) { DeviceToolResult.error("工具参数不符合执行契约：" + (e.message?.take(300) ?: "请检查 action 与必需字段。"), "invalid_arguments") }
                currentCoroutineContext().ensureActive()
                if (!result.ok) recovery++
                val detail = when {
                    !result.ok -> result.data.text("error").take(300)
                    action == "list_apps" -> "检索 ${result.data["total_apps"]} 个 App，匹配 ${result.data["matched_apps"]} 个，本页 ${result.data["apps"]?.jsonArray?.size ?: 0} 个" + if (result.data["has_more"]?.jsonPrimitive?.booleanOrNull == true) "，还有下一页" else ""
                    action == "finish" -> "已记录明确任务结果" + if (result.data.text("verification").isNotBlank()) " · 已重新检查可见证据" else ""
                    else -> "执行回执已返回" + if (result.data.text("screen_id").isNotBlank()) {
                        " · ${result.data.text("package_name").ifBlank { "未知窗口" }} · ${result.data["image_width"]}×${result.data["image_height"]} · ${result.data["nodes"]?.jsonArray?.size ?: 0} 个节点" +
                            if (result.data["screenshot_available"]?.jsonPrimitive?.booleanOrNull == true) " · 已截图"
                            else result.data.text("screenshot_error").takeIf(String::isNotBlank)?.let { " · 截图不可用：${it.take(120)}" }.orEmpty()
                    } else ""
                }
                onStep(DeviceStep(action, result.ok, detail, callId = call.id, durationMs = (System.nanoTime() - started) / 1_000_000, code = result.data.text("code"), recoveryCount = recovery))
                DeviceAgentClient.appendResult(history, protocol, call, result)
                if (decision is PhoneBatchGuard.Decision.Ready) {
                    batchGuard.record(effectiveArgs, result)
                    onResult(effectiveArgs, result)
                }
                if (core?.active == true) core.result(call.id, result.ok, code = result.data.text("code"), output = result.data.toString())
                if (decision is PhoneBatchGuard.Decision.Ready) launches.record(effectiveArgs, result)
                if (result.data.text("code") == "foreground_window_unavailable" && earlyOutcome == null) earlyOutcome = DeviceOutcome("needs_user", error = result.data.text("error"))
                if (hardRepeatedLaunch && earlyOutcome == null) earlyOutcome = DeviceOutcome("blocked", error = result.data.text("error"))
                if (action == "open_app" && launches.count(effectiveArgs) >= 2 && !launchHintGiven) {
                    launchHintGiven = true
                    batchHint = "You have already requested this same app twice. Do not open it again without a meaningful navigation step. Inspect the returned package_name, window_title and related_windows. If the requested visible goal is already satisfied, call phone_finish with evidence now; otherwise try a different approach."
                }
                previous = result
                if (result.data.text("code") == "user_declined" && earlyOutcome == null) earlyOutcome = DeviceOutcome("needs_user", error = "本步操作未获允许；已停止，未自动重试。")
                if (result.data.text("screen_id").isNotBlank() && (result.ok || result.data["fresh_screen"] == JsonPrimitive(true)))
                    latestScreen = if (result.ok) result else DeviceToolResult(JsonObject(result.data + ("ok" to JsonPrimitive(true))), result.jpeg)
                if (action == "finish" && result.ok && earlyOutcome == null) earlyOutcome = DeviceOutcome(effectiveArgs.text("outcome"), effectiveArgs.text("summary"), verification = result.data.text("verification").ifBlank { null })
                if (decision is PhoneBatchGuard.Decision.Ready && action != "checkpoint" && core?.active == true) {
                    core.observeDevice(action, result.ok, DeviceProgress.fingerprint(result))
                }
            }
            if (earlyOutcome != null) return earlyOutcome
            if (core?.active == false) return DeviceOutcome("blocked", error = "共享 Agent 已停止（${core.reason}）。已有步骤保留。")
            val coreHint = core?.recoveryHint.orEmpty()
            val combinedHint = listOfNotNull(batchHint, coreHint.takeIf(String::isNotBlank)).joinToString("\n")
            if (combinedHint.isNotBlank()) history += message(combinedHint)
        }
        return DeviceOutcome("blocked", error = "达到 $maxSteps 步上限，已停止；已执行步骤保留。")
    }
    private fun message(text: String) = buildJsonObject { put("role", "user"); put("content", text) }
}
