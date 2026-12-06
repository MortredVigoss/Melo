package com.melo.android.device

import com.melo.android.data.*
import com.melo.android.data.Connection
import com.melo.android.network.ModelClient
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

/** Raw recorded phone tool step used by [WorkflowExtractor] after a successful run. */
data class RawToolStep(val args: JsonObject, val beforeScreen: JsonObject?, val result: DeviceToolResult)

/** Cleaned, selector-based workflow candidate extracted from a successful session's tool trace. */
data class ExtractedWorkflowDraft(
    val steps: List<ScriptStep>,
    val completion: ScriptAssertion,
    val literals: List<String>,
)

@Serializable
internal data class WorkflowMetadataProposal(
    val name: String = "",
    val description: String = "",
    val parameters: Map<String, String> = emptyMap(),
)

/**
 * Post-success workflow extractor (Phase C Item 6).
 * 1. Deterministically filters out failed, observation-only, and backtracking steps, keeping only
 *    selector-based UI steps (never raw coordinates) with post-step `expect` checks.
 * 2. Makes one small text-only model call to name the workflow, write a one-line description,
 *    and identify which literal values are reusable parameters.
 * 3. Applies parameter substitution in Kotlin and validates with [ScriptValidator].
 */
class WorkflowExtractor(private val client: ModelClient) {

    companion object {
        private val SNAKE_CASE = Regex("^[a-z][a-z0-9_]{1,47}$")
        private val PARAM_NAME = Regex("^[A-Za-z][A-Za-z0-9_]{0,39}$")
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
            var lastPkg = ""

            for (entry in trace) {
                val action = entry.args.text("action")
                if (entry.args["background"] == JsonPrimitive(true) || entry.result.data["background"] == JsonPrimitive(true)) return null
                if (action in UNSUPPORTED_ACTIONS) return null
                if (action == "clipboard" && entry.args["get"]?.jsonPrimitive?.booleanOrNull != true) return null
                if (!entry.result.ok) continue

                if (action == "finish" && entry.args.text("outcome") == "achieved" && entry.result.data.text("verification") == "visible_facts") {
                    val pkg = entry.args.text("expected_package").ifBlank { entry.result.data.text("package_name") }
                    if (pkg.isNotBlank()) {
                        completion = ScriptAssertion(
                            packageName = pkg,
                            windowTitle = entry.result.data.text("window_title").take(160),
                            visibleText = entry.args.text("visible_text").take(300),
                        )
                    }
                    continue
                }
                if (action in SKIPPED_ACTIONS || action == "clipboard") continue

                val before = entry.beforeScreen
                val afterPkg = entry.result.data.text("package_name").ifBlank { before?.text("package_name").orEmpty() }
                if (afterPkg.isNotBlank()) lastPkg = afterPkg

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
                        if (prev != null && prev.action in setOf("tap", "swipe") && prev.packageName == afterPkg) {
                            steps.removeAt(steps.lastIndex)
                        } else if (before != null && before.text("package_name").isNotBlank()) {
                            steps += ScriptStep("back", before.text("package_name"), before.text("window_title").take(160), expect = stepExpect(entry.result))
                        }
                    }
                    "home" -> steps += ScriptStep("home")
                }
            }

            if (steps.size < 2) return null
            val finalAssertion = completion ?: lastPkg.takeIf(String::isNotBlank)?.let { ScriptAssertion(packageName = it) } ?: return null
            return ExtractedWorkflowDraft(steps = steps, completion = finalAssertion, literals = literals)
        }

        /** True when an existing saved workflow in the same scope/environment already has identical step structure. */
        fun hasDuplicate(draft: ExtractedWorkflowDraft, existing: List<DeviceScript>, scope: String, environment: CacheEnvironment?): Boolean {
            fun sig(list: List<ScriptStep>) = list.map { Triple(it.action, it.packageName, it.selector?.viewId.orEmpty() to it.selector?.description.orEmpty()) }
            val wanted = sig(draft.steps)
            return existing.any {
                it.scope == scope && it.enabled && it.verified && !it.invalidated &&
                    (environment == null || it.environment == environment) && sig(it.steps) == wanted
            }
        }

        internal fun sanitizeName(raw: String): String {
            val cleaned = raw.trim().lowercase().replace(Regex("[^a-z0-9_]+"), "_").trim('_').take(48)
            return if (SNAKE_CASE.matches(cleaned)) cleaned else ""
        }

        private fun parseProposal(raw: String): WorkflowMetadataProposal? {
            val trimmed = raw.trim().removePrefix("```json").removePrefix("```JSON").removePrefix("```").removeSuffix("```").trim()
            val start = trimmed.indexOf('{')
            val end = trimmed.lastIndexOf('}')
            if (start < 0 || end <= start) return null
            val json = Json { ignoreUnknownKeys = true }
            return runCatching { json.decodeFromString<WorkflowMetadataProposal>(trimmed.substring(start, end + 1)) }.getOrNull()
        }

        /** Apply model-proposed parameter names onto the extracted draft deterministically in Kotlin. */
        internal fun materialize(
            draft: ExtractedWorkflowDraft,
            proposal: WorkflowMetadataProposal,
            scope: String,
            runId: String,
            environment: CacheEnvironment?,
        ): DeviceScript? {
            val name = sanitizeName(proposal.name)
            val description = proposal.description.replace(Regex("\\s+"), " ").trim().take(160)
            if (name.isBlank() || description.isBlank()) return null

            // Accept only parameter mappings whose literal value actually appeared in the extracted draft.
            val paramByLiteral = linkedMapOf<String, String>()
            val usedParamNames = mutableSetOf<String>()
            for ((literal, rawParam) in proposal.parameters) {
                if (literal !in draft.literals) continue
                val param = rawParam.trim()
                if (!PARAM_NAME.matches(param) || !usedParamNames.add(param)) continue
                paramByLiteral[literal] = param
            }

            fun replaceLiteral(text: String): String {
                var out = text
                for ((lit, param) in paramByLiteral.entries.sortedByDescending { it.key.length }) {
                    if (out.contains(lit)) out = out.replace(lit, "{{$param}}")
                }
                return out
            }

            val parameterizedSteps = draft.steps.map { step ->
                val directParam = if (step.action == "type_text") paramByLiteral[step.text] else null
                step.copy(
                    parameter = directParam.orEmpty(),
                    text = if (directParam != null) "" else step.text,
                    windowTitle = replaceLiteral(step.windowTitle),
                    selector = step.selector?.let { sel ->
                        sel.copy(text = replaceLiteral(sel.text), description = replaceLiteral(sel.description))
                    },
                    expect = step.expect?.let { exp ->
                        exp.copy(text = replaceLiteral(exp.text))
                    },
                )
            }

            val completionParam = paramByLiteral[draft.completion.visibleText]
            val parameterizedCompletion = draft.completion.copy(
                windowTitle = replaceLiteral(draft.completion.windowTitle),
                visibleText = if (completionParam != null) "" else replaceLiteral(draft.completion.visibleText),
                parameter = completionParam.orEmpty(),
            )

            // Keep only parameters actually referenced by at least one step or completion assertion.
            val referenced = (
                parameterizedSteps.map { it.parameter } +
                parameterizedCompletion.parameter +
                parameterizedSteps.flatMap { listOf(it.windowTitle, it.selector?.text.orEmpty(), it.selector?.description.orEmpty(), it.expect?.text.orEmpty()) }.flatMap(GoalTemplate::names) +
                GoalTemplate.names(parameterizedCompletion.windowTitle) +
                GoalTemplate.names(parameterizedCompletion.visibleText)
            ).filter(String::isNotBlank).distinct()

            val goalTemplate = buildString {
                append(description)
                val missing = referenced.filterNot { description.contains("{{$it}}") }
                if (missing.isNotEmpty()) append(" ").append(missing.joinToString(" ") { "{{$it}}" })
            }.take(4000)

            val script = DeviceScript(
                name = name,
                description = description,
                goalTemplate = goalTemplate,
                steps = parameterizedSteps,
                completion = parameterizedCompletion,
                parameters = referenced,
                scope = scope,
                sourceRunId = runId,
                verified = true,
                successes = 1,
                environment = environment,
                cacheKind = "subflow",
            )
            return runCatching { ScriptValidator.validate(script); script }.getOrNull()
        }
    }

    /**
     * One small text-only model call to name the extracted workflow, write a one-line description,
     * and mark reusable parameter names. Never lets the model invent UI steps or selectors.
     */
    suspend fun extract(
        connection: Connection,
        key: String,
        goal: String,
        trace: List<RawToolStep>,
        scope: String,
        runId: String,
        environment: CacheEnvironment?,
        existing: List<DeviceScript> = emptyList(),
    ): DeviceScript? {
        val draft = extractEffectiveSteps(trace) ?: return null
        if (environment == null || hasDuplicate(draft, existing, scope, environment)) return null
        val summaryPayload = buildJsonObject {
            put("goal", goal.take(400))
            put("steps", buildJsonArray {
                for (step in draft.steps) {
                    add(buildJsonObject {
                        put("action", step.action)
                        if (step.packageName.isNotBlank()) put("package", step.packageName)
                        step.selector?.let { sel ->
                            if (sel.viewId.isNotBlank()) put("viewId", sel.viewId.substringAfterLast('/'))
                            if (sel.text.isNotBlank()) put("targetText", sel.text.take(80))
                            if (sel.description.isNotBlank()) put("targetDesc", sel.description.take(80))
                        }
                        if (step.text.isNotBlank()) put("typed", step.text.take(120))
                        if (step.direction.isNotBlank()) put("direction", step.direction)
                    })
                }
            })
            put("literals", JsonArray(draft.literals.map(::JsonPrimitive)))
        }.toString()

        val systemPrompt = """You name reusable Android phone workflows from an already-verified step list.
Return ONLY compact JSON: {"name":"snake_case_name","description":"one short sentence","parameters":{"exact literal from literals":"param_name"}}.
Rules:
- name: lowercase snake_case (e.g. settings_search, send_sms), 2-48 chars.
- description: one clear line describing what the workflow does.
- parameters: map ONLY variable user-input values from `literals` (like a search query or message text) to clean parameter names (e.g. {"Bluetooth":"keyword"}). Omit fixed app labels. Return {} if none.
No markdown fences, no extra prose."""

        val reply = runCatching {
            client.reply(
                connection.copy(stream = false),
                key,
                listOf(Message(role = "user", content = summaryPayload)),
                systemPrompt,
                { error("Workflow extraction has no images") },
                {},
            )
        }.getOrNull() ?: return null

        val proposal = parseProposal(reply.text) ?: return null
        val candidate = materialize(draft, proposal, scope, runId, environment) ?: return null
        return candidate.takeIf { environment.supports(it) }
    }
}
