package com.melo.android.device

import com.melo.android.data.*
import java.security.MessageDigest
import kotlinx.serialization.json.*

/** Raw recorded phone tool step used by [WorkflowExtractor] after a successful run. */
data class RawToolStep(val args: JsonObject, val beforeScreen: JsonObject?, val result: DeviceToolResult)

/** Cleaned, selector-based workflow candidate extracted from a successful session's tool trace. */
data class ExtractedWorkflowDraft(
    val steps: List<ScriptStep>,
    val completion: ScriptAssertion,
    val literals: List<String>,
)

/** Extract verified steps entirely on the device. Typed literals are
 * parameterized before saving; no model receives workflow training data.
 */
internal object WorkflowExtractor {
    private val SKIPPED_ACTIONS = setOf("observe", "list_apps", "wait", "notify", "checkpoint", "finish")
    private val UNSUPPORTED_ACTIONS = setOf("shell", "handoff", "open_link", "intent", "recents", "notifications", "collect")

    private fun selectNode(screen: JsonObject?, nodeId: String): JsonObject? =
        if (nodeId.isBlank()) null else screen?.get("nodes")?.jsonArray?.mapNotNull { it as? JsonObject }?.singleOrNull { it.text("node_id") == nodeId }

    private fun buildStableSelector(node: JsonObject, screen: JsonObject): NodeSelector? {
        val editable = node["editable"]?.jsonPrimitive?.booleanOrNull == true
        val scrollable = node["scrollable"]?.jsonPrimitive?.booleanOrNull == true
        val selector = NodeSelector(
            viewId = node.text("view_id"),
            text = if (editable) "" else node.text("text"),
            description = node.text("description"),
            className = node.text("class_name"),
            editable = editable.takeIf { it },
            scrollable = scrollable.takeIf { it },
        )
        if (listOf(selector.viewId, selector.text, selector.description).none(String::isNotBlank)) return null
        val matches = screen["nodes"]?.jsonArray.orEmpty().count { selector.matches(it.jsonObject) }
        return selector.takeIf { matches == 1 }
    }

    private fun stepExpect(result: DeviceToolResult): StepExpect? {
        val pkg = result.data.text("package_name")
        if (pkg.isBlank()) return null
        return StepExpect(packageName = pkg)
    }

    /**
     * Deterministically extracts clean, selector-based effective steps from a session's raw tool log:
     * - Drops failed calls and read-only observation calls.
     * - Collapses simple backtracking (`tap`/`swipe` immediately undone by `back` in the same app).
     * - Refuses sessions with coordinates-only taps, background screens, shell, or manual handoff.
     */
    fun extractEffectiveSteps(trace: List<RawToolStep>): ExtractedWorkflowDraft? {
        val steps = mutableListOf<ScriptStep>()
        val literals = mutableListOf<String>()
        var completion: ScriptAssertion? = null
        val reversible = mutableMapOf<Int, JsonObject>()

        for (entry in trace) {
            val action = entry.args.text("action")
            if (entry.args["background"] == JsonPrimitive(true) || entry.result.data["background"] == JsonPrimitive(true)) return null
            if (action in UNSUPPORTED_ACTIONS) return null
            if (action == "clipboard" && entry.args["get"]?.jsonPrimitive?.booleanOrNull != true) return null
            if (!entry.result.ok) {
                // A failure can still have applied an effect. Drop only a
                // known pre-dispatch miss, never guess what was executed.
                if (entry.result.data.text("effect_state") in setOf("applied", "unknown") ||
                    entry.result.data.text("code") !in setOf("stale_target", "stale_screen", "invalid_arguments")) return null
                continue
            }

            if (action == "finish" && entry.args.text("outcome") == "achieved" && entry.result.data.text("verification") == "visible_facts") {
                val pkg = entry.args.text("expected_package").ifBlank { entry.result.data.text("package_name") }
                if (pkg.isBlank() || entry.args.text("visible_text").isBlank() ||
                    entry.args.text("visible_text").length > 300 || entry.result.data.text("package_name").let { it.isNotBlank() && it != pkg }) return null
                completion = ScriptAssertion(
                    packageName = pkg,
                    windowTitle = entry.result.data.text("window_title").take(160),
                    visibleText = entry.args.text("visible_text"),
                )
                continue
            }
            if (action in SKIPPED_ACTIONS || action == "clipboard") continue

            val before = entry.beforeScreen
            val afterPkg = entry.result.data.text("package_name").ifBlank { before?.text("package_name").orEmpty() }
            if (completion != null) return null
            if (before != null && action in setOf("tap","scroll")) reversible[steps.size] = before

            when (action) {
                "open_app" -> {
                    val pkg = entry.result.data.text("target_package").ifBlank { entry.args.text("package_name") }
                    if (pkg.isBlank()) return null
                    if (steps.lastOrNull()?.let { it.action == "open_app" && it.packageName == pkg } != true) {
                        steps += ScriptStep("open_app", packageName = pkg, expect = StepExpect(packageName = pkg))
                    }
                }
                "tap", "type_text", "submit_input" -> {
                    if (before == null || entry.args["long"] == JsonPrimitive(true)) return null
                    val node = selectNode(before, entry.args.text("node_id")) ?: return null // never save coordinates
                    val selector = buildStableSelector(node, before) ?: return null
                    val pkg = before.text("package_name")
                    if (pkg.isBlank()) return null
                    val width = before["window_width"]?.jsonPrimitive?.intOrNull ?: 0
                    val height = before["window_height"]?.jsonPrimitive?.intOrNull ?: 0
                    val typed = if (action == "type_text") entry.args.text("text") else ""
                    if (action == "type_text" && (typed.isBlank() || typed.length > 4000 || node["password"] == JsonPrimitive(true))) return null
                    if (typed.isNotBlank() && typed !in literals) literals += typed
                    steps += ScriptStep(
                        action = action,
                        packageName = pkg,
                        windowTitle = before.text("window_title").take(160),
                        selector = selector,
                        text = typed,
                        windowWidth = width,
                        windowHeight = height,
                        expect = stepExpect(entry.result),
                    )
                    if (action == "type_text" && entry.result.data["submitted"] == JsonPrimitive(true)) {
                        steps += ScriptStep(
                            action = "submit_input",
                            packageName = pkg,
                            windowTitle = before.text("window_title").take(160),
                            selector = selector,
                            windowWidth = width,
                            windowHeight = height,
                            expect = stepExpect(entry.result),
                        )
                    }
                }
                "scroll" -> {
                    if (entry.result.data["scrolled"] == JsonPrimitive(false)) continue
                    if (before == null) return null
                    val container = selectNode(before, entry.result.data.text("scrolled_node_id")) ?: return null
                    val selector = buildStableSelector(container, before) ?: return null
                    val pkg = before.text("package_name")
                    if (pkg.isBlank()) return null
                    val finger = mapOf("down" to "up", "up" to "down", "right" to "left", "left" to "right")[entry.args.text("direction")] ?: return null
                    steps += ScriptStep("swipe", pkg, before.text("window_title").take(160), selector, direction = finger, durationMs = 400, expect = stepExpect(entry.result))
                }
                "back" -> {
                    // Drop simple dead-end backtracking: if `back` undoes a preceding tap/swipe in the same app, pop it instead of recording both.
                    val prev = steps.lastOrNull()
                    val old = reversible[steps.lastIndex]
                    if (prev != null && prev.action in setOf("tap", "swipe") && prev.packageName == afterPkg &&
                        old != null && old["nodes"] != null && old["nodes"] == entry.result.data["nodes"] &&
                        old["window_title"] == entry.result.data["window_title"]) {
                        reversible.remove(steps.lastIndex)
                        steps.removeAt(steps.lastIndex)
                    } else if (before != null && before.text("package_name").isNotBlank()) {
                        steps += ScriptStep("back", before.text("package_name"), before.text("window_title").take(160), expect = stepExpect(entry.result))
                    }
                }
                "home" -> steps += ScriptStep("home")
                else -> return null
            }
        }

        if (steps.size < 2) return null
        val finalAssertion = completion ?: return null
        return ExtractedWorkflowDraft(steps = steps, completion = finalAssertion, literals = literals)
    }

    fun extract(
        trace: List<RawToolStep>,
        scope: String,
        runId: String,
        environment: CacheEnvironment?,
        existing: List<DeviceScript> = emptyList(),
    ): DeviceScript? {
        if (environment == null || scope.isBlank()) return null
        val draft = extractEffectiveSteps(trace) ?: return null
        val inputs = draft.literals.withIndex().associate { (index, value) -> value to "input_${index + 1}" }
        if (inputs.size > 12) return null
        val literals = inputs.keys.sortedByDescending(String::length)
        // Substitute once, longest first. Never rewrite newly inserted placeholders.
        val pattern = literals.takeIf { it.isNotEmpty() }?.joinToString("|") { Regex.escape(it) }?.toRegex()
        fun mask(text: String): String = pattern?.replace(text) { "{{${inputs.getValue(it.value)}}}" } ?: text
        val steps = draft.steps.map { step ->
            val input = if (step.action == "type_text") inputs[step.text] ?: return null else ""
            step.copy(
                text = "", parameter = input,
                windowTitle = mask(step.windowTitle),
                selector = step.selector?.let { it.copy(text = mask(it.text), description = mask(it.description)) },
                expect = step.expect?.let { it.copy(text = mask(it.text)) },
            )
        }
        val parameter = inputs[draft.completion.visibleText].orEmpty()
        val assertion = draft.completion.copy(
            windowTitle = mask(draft.completion.windowTitle),
            visibleText = if (parameter.isEmpty()) mask(draft.completion.visibleText) else "",
            parameter = parameter,
        )
        if (existing.any { it.scope == scope && it.environment == environment && it.steps == steps && it.completion == assertion }) return null
        // Only structural metadata is visible in the model catalog. The
        // generated identifier does not contain chat text, node labels or input.
        val signature = MeloJson.encodeToString(steps) + MeloJson.encodeToString(assertion)
        val suffix = MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()).take(6).joinToString("") { "%02x".format(it) }
        val name = "workflow_$suffix"
        val description = (assertion.packageName + " · " + steps.joinToString(" → ") { it.action }).take(160)
        val params = inputs.values.toList()
        val template = listOf(name, description, params.joinToString(" ") { "{{$it}}" }).joinToString(" ").trim()
        val script = DeviceScript(
            name = name, description = description, goalTemplate = template, steps = steps,
            completion = assertion, parameters = params, scope = scope, sourceRunId = runId,
            verified = true, successes = 1, environment = environment, cacheKind = "subflow",
        )
        return runCatching { ScriptValidator.validate(script); script }.getOrNull()?.takeIf { environment.supports(it) }
    }
}
