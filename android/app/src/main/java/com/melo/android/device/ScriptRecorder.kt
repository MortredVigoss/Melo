package com.melo.android.device

import com.melo.android.data.*
import kotlinx.serialization.json.*
import kotlin.math.abs

/** Session-only raw values; only compile()'s parameterized recipe may be persisted. */
class ScriptRecorder(private val goal: String, seedSteps: List<ScriptStep> = emptyList(), seedValues: Map<String, String> = emptyMap()) {
    private var screen: JsonObject? = null
    private val steps = seedSteps.toMutableList()
    private val values = seedValues.toMutableMap()
    private var completion: ScriptAssertion? = null
    var unsupported: String = ""; private set
    private fun mask(text: String): String = GoalTemplate.parameterize(text, values)
    private fun selector(node: JsonObject): NodeSelector {
        val editable = node["editable"]?.jsonPrimitive?.booleanOrNull == true
        return NodeSelector(node.text("view_id"), if (editable) "" else node.text("text"), node.text("description"), node.text("class_name"),
            editable.takeIf { it }, (node["scrollable"]?.jsonPrimitive?.booleanOrNull == true).takeIf { it })
    }
    private fun select(data: JsonObject, id: String): JsonObject? = if (id.isBlank()) null else data["nodes"]?.jsonArray?.map { it.jsonObject }?.singleOrNull { it.text("node_id") == id }
    private fun stable(node: JsonObject, data: JsonObject): NodeSelector {
        val target = selector(node)
        require(listOf(target.viewId, target.text, target.description).any(String::isNotBlank)) { "目标缺少稳定 selector。" }
        require(data["nodes"]!!.jsonArray.count { target.matches(it.jsonObject) } == 1) { "目标 selector 不唯一。" }
        return target.copy(text = mask(target.text), description = mask(target.description))
    }
    fun record(arguments: JsonObject, result: DeviceToolResult) {
        val action = arguments.text("action"); val before = screen
        if (arguments["background"] == JsonPrimitive(true) || result.data["background"] == JsonPrimitive(true)) {
            unsupported = "后台步骤不能误存为主屏操作缓存。"
        }
        if (action == "shell") unsupported = "Shell 命令可能改变状态，不能生成或自动重放屏幕操作缓存。"
        if (!result.ok) {
            if (action in DeviceTools.effects - setOf("open_app", "open_link") && result.data.text("code") !in setOf("stale_screen", "stale_target", "invalid_arguments", "user_declined", "input_not_focused", "submission_unavailable", "secret_field", "protected_surface", "intent_unavailable")) unsupported = "动作失败后无法证明没有产生效果，未缓存这次探索。"
        } else if (unsupported.isBlank()) try {
            when (action) {
                "open_link" -> error("媒体链接通过原生 Intent 直接打开；不将具体视频误缓存为通用打开 App。")
                // A script replays taps and typing against selectors. These steps have no such form.
                "intent" -> error("系统请求由处理它的 App 决定后续页面，不能作为固定步骤重放。")
                "handoff" -> error("这次任务有一步由用户亲自完成，不能无人重放。")
                "recents", "notifications" -> error("系统界面按键没有可校验的目标页面，未缓存。")
                "notify" -> error("这次任务发了通知，通知内容属于这一次，不能作为固定步骤重放。")
                "shell" -> error("Shell 命令不属于可验证的屏幕操作缓存，不自动重放。")
                "clipboard" -> if (arguments["get"]?.jsonPrimitive?.booleanOrNull != true) error("这次任务写了剪贴板，内容属于这一次，不能作为固定步骤重放。")
                // Reading a list leaves no step to replay, but the list no longer rests where a script would find it.
                "collect" -> if (result.data.text("effect_state") == "applied") error("读取长列表时滚动了页面，后续步骤的位置无法重放。")
                "scroll" -> if (result.data["scrolled"] != JsonPrimitive(false)) {
                    require(before != null) { "滚动之前没有 observation。" }
                    val container = select(before, result.data.text("scrolled_node_id")) ?: error("滚动未命中可识别的 scrollable 容器。")
                    // A script names the way the finger moves; to see what is further down it moves up.
                    val finger = mapOf("down" to "up", "up" to "down", "right" to "left", "left" to "right").getValue(arguments.text("direction"))
                    steps += ScriptStep("swipe", before.text("package_name"), mask(before.text("window_title")), stable(container, before), direction = finger, durationMs = 400)
                }
                "open_app" -> {
                    val pkg = result.data.text("target_package").ifBlank { arguments.text("package_name") }
                    require(pkg.isNotBlank()) { "无法确定启动目标 package。" }
                    if (steps.lastOrNull()?.let { it.action == "open_app" && it.packageName == pkg } != true) steps += ScriptStep("open_app", packageName = pkg)
                }
                "tap", "type_text", "submit_input" -> {
                    require(before != null) { "动作之前没有可用 observation。" }
                    val node = select(before, arguments.text("node_id")) ?: error("纯坐标点击无法可靠转换为本机脚本。")
                    require(arguments["long"] != JsonPrimitive(true)) { "长按没有对应的脚本步骤，未缓存。" }
                    val target = stable(node, before)
                    val parameter = if (action == "type_text") {
                        val text = arguments.text("text")
                        values.entries.firstOrNull { it.value == text }?.key ?: run {
                            val key = generateSequence(1) { it + 1 }.map { "input_$it" }.first { it !in values }
                            values[key] = text; key
                        }
                    } else ""
                    val width = before["window_width"]?.jsonPrimitive?.intOrNull ?: 0; val height = before["window_height"]?.jsonPrimitive?.intOrNull ?: 0
                    steps += ScriptStep(action, before.text("package_name"), mask(before.text("window_title")), target, parameter = parameter, windowWidth = width, windowHeight = height)
                    // Typing that also pressed the keyboard action is two steps of a script.
                    if (action == "type_text" && result.data["submitted"] == JsonPrimitive(true))
                        steps += ScriptStep("submit_input", before.text("package_name"), mask(before.text("window_title")), target, windowWidth = width, windowHeight = height)
                }
                "swipe" -> {
                    require(before != null) { "滑动之前没有 observation。" }
                    val x = arguments["x"]!!.jsonPrimitive.int; val y = arguments["y"]!!.jsonPrimitive.int
                    val dx = arguments["end_x"]!!.jsonPrimitive.int - x; val dy = arguments["end_y"]!!.jsonPrimitive.int - y
                    val containers = before["nodes"]!!.jsonArray.map { it.jsonObject }.filter { node ->
                        val box = node["bounds"]!!.jsonArray.map { it.jsonPrimitive.int }
                        node["scrollable"]?.jsonPrimitive?.booleanOrNull == true && x in box[0] until box[2] && y in box[1] until box[3]
                    }.sortedBy { node -> node["bounds"]!!.jsonArray.map { it.jsonPrimitive.int }.let { (it[2] - it[0]).toLong() * (it[3] - it[1]) } }
                    val container = containers.firstOrNull() ?: error("滑动未命中可识别的 scrollable 容器。")
                    val direction = if (abs(dx) > abs(dy)) { if (dx > 0) "right" else "left" } else if (dy > 0) "down" else "up"
                    steps += ScriptStep("swipe", before.text("package_name"), mask(before.text("window_title")), stable(container, before), direction = direction,
                        durationMs = (arguments["duration_ms"]?.jsonPrimitive?.intOrNull ?: 400).coerceIn(100, 1500))
                }
                "back" -> { require(before != null); steps += ScriptStep("back", before.text("package_name"), mask(before.text("window_title"))) }
                "home" -> steps += ScriptStep("home")
                "wait" -> steps += ScriptStep("wait", durationMs = (arguments["duration_ms"]?.jsonPrimitive?.intOrNull ?: 600).coerceIn(100, 3000))
                "finish", "checkpoint" -> if ((action == "checkpoint" || arguments.text("outcome") == "achieved") && result.data.text("verification") == "visible_facts") {
                    val text = arguments.text("visible_text")
                    val parameter = values.entries.firstOrNull { it.value.isNotBlank() && it.value == text }?.key.orEmpty()
                    val visible = result.data["nodes"]?.jsonArray.orEmpty().flatMap { listOf(it.jsonObject.text("text"), it.jsonObject.text("description")) }.toSet()
                    val required = values.values.filter { it.isNotBlank() && it in visible }.distinct().map(::mask)
                    completion = ScriptAssertion(arguments.text("expected_package").ifBlank { result.data.text("package_name") }, mask(result.data.text("window_title")), if (parameter.isBlank()) mask(text) else "", parameter, required)
                }
            }
        } catch (e: Exception) { unsupported = e.message ?: "本次探索包含无法重放的动作。" }
        // Bind semantic steps to the window geometry where they were verified.
        if (result.ok && before != null && (action in setOf("tap", "type_text", "submit_input", "swipe", "back") || action == "scroll" && result.data["scrolled"] != JsonPrimitive(false)) && unsupported.isBlank() && steps.isNotEmpty()) {
            val last = steps.last()
            steps[steps.lastIndex] = last.copy(windowWidth = before["window_width"]?.jsonPrimitive?.intOrNull ?: 0,
                windowHeight = before["window_height"]?.jsonPrimitive?.intOrNull ?: 0)
        }
        if (result.ok && result.data.text("screen_id").isNotBlank()) screen = result.data
    }
    /** Native action/target/input vocabulary, never a cached research conclusion
     * or a newly reworded child-agent goal. All captured inputs occur once. */
    fun compileCanonical(scope: String, runId: String): DeviceScript? {
        val inputs = values.values.filter(String::isNotBlank).distinct()
        val targets = steps.mapNotNull { it.selector?.let { node -> node.text.ifBlank { node.description } }.takeUnless { it.isNullOrBlank() } }
            .filter { target -> GoalTemplate.names(target).isEmpty() && inputs.none { target.contains(it) } }.distinct().take(12)
        val goal = "Device workflow ${steps.map { it.packageName }.filter(String::isNotBlank).distinct().joinToString(",")}: " +
            steps.map { it.action }.joinToString(" -> ") + "; targets=" + targets.joinToString(" | ") + "; inputs=" + inputs.joinToString(" | ")
        return compile(scope, runId, goal)
    }
    fun compile(scope: String, runId: String, recordedGoal: String = goal): DeviceScript? {
        if (unsupported.isNotBlank()) return null
        return try {
            val assertion = completion ?: error("没有通过验证的终态。")
            val fields = steps.flatMap { listOf(it.windowTitle, it.selector?.text.orEmpty(), it.selector?.description.orEmpty()) } + assertion.requiredTexts + listOf(assertion.windowTitle, assertion.visibleText)
            val used = (steps.map { it.parameter } + assertion.parameter + fields.flatMap(GoalTemplate::names)).filter(String::isNotBlank).distinct()
            val activeValues = values.filterKeys { it in used }
            require(activeValues.values.filter(String::isNotBlank).all { value -> recordedGoal.windowed(value.length).count { it == value } <= 1 }) { "目标中的输入值重复，无法无歧义参数化；未缓存。" }
            // A model-derived URL or spelling variant cannot be bound from the
            // user's literal goal. Keep it fixed for exact reuse, not orphaned.
            val fixed = activeValues.filterValues { it.isBlank() || !recordedGoal.contains(it) }
            val bound = activeValues.filterKeys { it !in fixed }
            fun freeze(text: String) = GoalTemplate.bindKnown(text, fixed)
            val compiledSteps = steps.map { step -> step.copy(
                windowTitle = freeze(step.windowTitle), selector = step.selector?.let { it.copy(text = freeze(it.text), description = freeze(it.description)) },
                parameter = step.parameter.takeUnless { it in fixed }.orEmpty(), text = fixed[step.parameter] ?: freeze(step.text)) }
            val compiledAssertion = assertion.copy(windowTitle = freeze(assertion.windowTitle),
                visibleText = fixed[assertion.parameter] ?: freeze(assertion.visibleText), parameter = assertion.parameter.takeUnless { it in fixed }.orEmpty(), requiredTexts = assertion.requiredTexts.map(::freeze))
            val template = GoalTemplate.normalize(GoalTemplate.parameterize(recordedGoal.trim(), bound))
            DeviceScript(name = template.take(100), goalTemplate = template, steps = compiledSteps, completion = compiledAssertion,
                parameters = used.filter { it in bound }, scope = scope, sourceRunId = runId, verified = true, successes = 1).also(ScriptValidator::validate)
        } catch (e: Exception) { unsupported = e.message ?: "脚本不完整，未缓存。"; null }
    }
}
