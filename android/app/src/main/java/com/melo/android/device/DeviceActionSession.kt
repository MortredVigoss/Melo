package com.melo.android.device

import com.melo.android.data.*
import kotlinx.serialization.json.*
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext

// Carried through dispatcher changes only for this call. A newer operation
// must never replace an earlier operation's guard while its card is open.
private class StepAuthority(val allows: suspend () -> Boolean) : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<StepAuthority>
}

internal suspend fun <T> withDeviceStepAuthority(
    allows: suspend () -> Boolean, dispatch: suspend () -> T,
): T {
    val parent = currentCoroutineContext()[StepAuthority]
    return withContext(StepAuthority { parent?.allows?.invoke() != false && allows() }) { dispatch() }
}

internal suspend fun deviceStepAllowed(): Boolean {
    val context = currentCoroutineContext()
    context.ensureActive()
    val current = context[StepAuthority]?.allows?.invoke() != false
    context.ensureActive()
    return current
}


/** Native effects only. The owning Chat loop is the sole model/decision loop. */
internal class DeviceActionSession(
    private val executor: DeviceExecutor,
    private val scope: String,
    initial: DeviceRun,
    private val persist: suspend (DeviceRun) -> Unit,
    private val publish: suspend (DeviceScript) -> Unit,
    private val phase: (String) -> Unit = {},
    private val validateCurrent: () -> Boolean = { true },
    private val scriptCurrent: (DeviceScript) -> Boolean = { true },
    private val onReplay: suspend (DeviceScript, ScriptReplay) -> Unit = { _, _ -> },
    private val displayId: Int = 0,
    private val screenshots: Boolean = false,
    private val credentialCurrent: suspend () -> Boolean = { true },
    private val publishFinal: suspend (DeviceScript) -> DeviceScript? = { script -> publish(script); null },
    private val extractWorkflow: (suspend (List<RawToolStep>, CacheEnvironment?) -> DeviceScript?)? = null,
) {
    var run = initial; private set
    private var latest: DeviceToolResult? = null
    private var begun = false
    private var terminal = false
    private var closed = false
    private var verifiedSubgoal: DeviceOutcome? = null
    private var pendingScript: DeviceScript? = null
    private var usedWorkflowReplay = false
    private var rawTrace: MutableList<RawToolStep>? = if (extractWorkflow != null) mutableListOf() else null
    /** What the accepted finish says: something plays. Such a task leaves no recipe, a replay could not start the same content again. */
    private var playing = false
    private fun remember(args: JsonObject, before: JsonObject?, result: DeviceToolResult) {
        val trace = rawTrace ?: return
        val action = args.text("action")
        if (action in setOf("observe","list_apps","wait","notify","checkpoint")) return
        // Bound the local extraction buffer. Never retain screenshots, shell
        // output, handoffs, partial effects or an incomplete action chain.
        if (trace.size >= 64 || action !in setOf("open_app","tap","type_text","submit_input","back","home","scroll","finish") ||
            result.data["background"] == JsonPrimitive(true) || (!result.ok && result.data.text("code") !in setOf("stale_screen","stale_target","invalid_arguments"))) {
            rawTrace = null
            return
        }
        val relevant = setOf("ok","screen_id","package_name","target_package","window_title","verification","submitted",
            "effect_state","code","scrolled_node_id","scrolled","window_width","window_height","nodes")
        val prior = before?.let { JsonObject(it.filterKeys(relevant::contains)) }
        val data = JsonObject(result.data.filterKeys(relevant::contains))
        if (data.toString().length > 64_000 || (prior?.toString()?.length ?: 0) > 64_000) {
            rawTrace = null
            return
        }
        trace += RawToolStep(args, prior, DeviceToolResult(data))
    }
    private suspend fun authorized() = validateCurrent() && credentialCurrent() && validateCurrent()

    private val effects = mutableListOf<JsonObject>()
    private val launches = DeviceLaunchGuard()
    private val unsafeWorkflows = mutableSetOf<String>()
    private val publisher = VerifiedScriptPublisher(scope, initial.id, { executor.cacheEnvironment(displayId, it) }, publish)
    private val recorder = ScriptRecorder(initial.goal)
    private var initialLayout: String? = null
    private val versions = mutableMapOf<String, Long>()
    private suspend fun step(action: String, result: DeviceToolResult, started: Long) {
        val detail = if (action == "list_apps" && result.ok) {
            val total = result.data["total_apps"]?.jsonPrimitive?.intOrNull ?: 0
            val matches = result.data["matched_apps"]?.jsonPrimitive?.intOrNull ?: 0
            "检索 $total 个 App，匹配 $matches 个，本页 ${result.data["apps"]?.jsonArray?.size ?: 0} 个"
        } else result.data.text("error").ifBlank { "主 Loop 原子操作回执" }
        run = run.copy(steps = run.steps + DeviceStep(action, result.ok,
            detail, durationMs = (System.nanoTime() - started) / 1_000_000,
            code = result.data.text("code")))
        persist(run)
    }
    private suspend fun native(args: JsonObject, stillCurrent: () -> Boolean = { true }): DeviceToolResult {
        if (!authorized() || !stillCurrent()) return DeviceToolResult.error("所属对话、权限或设备连接已改变，未执行。", "device_scope_changed")
        if (initialLayout == null) initialLayout = executor.cacheEnvironment(displayId, emptySet())?.layout
        // After the screen was moved, by Melo or by the user, an earlier proof no longer describes it.
        if (args.text("action") in DeviceTools.effects + setOf("collect", "handoff", "shell")) { verifiedSubgoal = null; pendingScript = null }
        val before = latest
        val result = withDeviceStepAuthority({ authorized() && stillCurrent() }) { executor.execute(args) }
        remember(args, before?.data, result)
        val action = args.text("action")
        if (action in DeviceTools.effects && (result.ok && result.data.text("effect_state") != "read" || result.data.text("effect_state") == "applied")) {
            val target = before?.data?.get("nodes")?.jsonArray.orEmpty().map { it.jsonObject }.singleOrNull { it.text("node_id") == args.text("node_id") }
            effects += buildJsonObject {
                put("action", action); put("package_name", before?.data?.text("package_name").orEmpty())
                target?.let { put("target", buildJsonObject { for (key in listOf("view_id", "text", "description")) it[key]?.let { value -> put(key, value) } }) }
                if (action == "type_text") put("input", args.text("text"))
                if (action in setOf("open_app", "open_link")) put("target_package", result.data.text("target_package"))
                if (action == "open_link") put("opened_url", result.data.text("opened_url"))
                if (action == "scroll") put("direction", args.text("direction"))
                if (action == "intent") put("kind", args.text("kind"))
                if (action == "type_text" && result.data["submitted"] == JsonPrimitive(true)) put("submitted", true)
                put("effect_state", "applied")
            }
            while (effects.size > 30) effects.removeAt(0)
        }
        if (result.data.text("screen_id").isNotBlank() && (result.ok || result.data["fresh_screen"] == JsonPrimitive(true)))
            // A refused step comes back with the screen as it is now; that screen is the latest one either way.
            latest = if (result.ok) result else DeviceToolResult(JsonObject(result.data + ("ok" to JsonPrimitive(true))), result.jpeg)
        val pkg = result.data.text("package_name")
        if (pkg.isNotBlank()) executor.cacheEnvironment(displayId, setOf(pkg))?.appVersions?.get(pkg)?.let { versions.putIfAbsent(pkg, it) }
        if (!usedWorkflowReplay) {
            recorder.record(args, result)
            publisher.record(args, result)
        }
        return result
    }
    suspend fun begin() {
        if (begun) return
        check(!closed && !terminal && authorized()) { "设备任务或授权已改变。" }
        executor.begin(displayId, screenshots)
        begun = true
    }

    suspend fun execute(args: JsonObject): DeviceToolResult {
        if (closed) return DeviceToolResult.error("设备 Lease 已释放。", "DEVICE_TASK_CLOSED")
        if (terminal && !(run.status == "achieved" && args.text("action") == "observe")) return DeviceToolResult.error("本轮设备工作已结束；请使用已有回执继续回答。", "DEVICE_TASK_FINISHED")
        if (!authorized()) return DeviceToolResult.error("所属对话或权限已改变，未执行。", "device_scope_changed")
        try { DeviceTools.validate(args) } catch (error: IllegalArgumentException) { return DeviceToolResult.error(error.message.orEmpty(), "invalid_arguments") }
        begin()
        val action = args.text("action")
        if (action == "finish") { verifiedSubgoal = null; pendingScript = null; playing = args["playing"]?.jsonPrimitive?.booleanOrNull == true }
        phase("手机 · $action")
        val started = System.nanoTime()
        val result = if (action in setOf("checkpoint", "finish")) {
            if (action == "finish" && args.text("outcome") != "achieved") DeviceToolResult(buildJsonObject { put("ok", true); put("status", args.text("outcome")) })
            else if (latest?.data?.text("screen_id") != args.text("screen_id")) DeviceToolResult.error("请使用最近 screen_id。", "stale_evidence")
            else {
                val previous = latest
                val fresh = native(buildJsonObject { put("action", "observe"); previous?.data?.get("window_id")?.let { put("window_id", it) } })
                val checked = DeviceCompletion.verify(args, previous, fresh)
                if (checked.ok && action == "finish" && playing) DevicePlayback.verify(run.goal, args, checked)
                else if (action == "finish") DeviceCompletion.shown(run.goal, args, checked) else checked
            }
        } else if (action == "open_app" && launches.count(args) >= 4) DeviceToolResult.error("已反复请求打开同一 App；请根据已有结果改变策略。", "repeated_launch")
        else native(args).let { res ->
            if (action == "open_app" && launches.count(args) >= 1 && res.ok) {
                DeviceToolResult(JsonObject(res.data + ("hint" to JsonPrimitive("You have launched this app more than once. Inspect the current screen and related_windows instead of launching again."))), res.jpeg)
            } else res
        }
        launches.record(args, result)
        if (!usedWorkflowReplay && action in setOf("checkpoint", "finish")) {
            remember(args, latest?.data, result)
            recorder.record(args, result); publisher.record(args, result)
        }
        if (!usedWorkflowReplay && action == "finish" && result.ok && args.text("outcome") == "achieved" && !playing) {
            recorder.compileCanonical(scope, run.id)?.copy(cacheKind = "subflow")?.let { script ->
                val env = executor.cacheEnvironment(displayId, script.packages())
                if (env != null && env.layout == initialLayout && versions.all { (pkg, version) -> env.appVersions[pkg] == version }) {
                    val bound = script.copy(environment = env)
                    if (env.supports(bound)) pendingScript = bound
                }
            }
        }
        if (action == "finish" && result.ok) {
            if (args.text("outcome") == "achieved") {
                // This is evidence for the owner, not a second terminal authority.
                verifiedSubgoal = DeviceOutcome("achieved", args.text("summary"), verification = result.data.text("verification"))
                run = run.copy(status = "running", answer = args.text("summary"), verification = result.data.text("verification").ifBlank { null })
            } else {
                terminal = true
                run = run.copy(status = args.text("outcome"), answer = args.text("summary"), finishedAt = now())
            }
        } else if (result.data.text("code") == "user_declined") {
            terminal = true; run = run.copy(status = "needs_user", error = result.data.text("error"), finishedAt = now())
        }
        if (action == "checkpoint" && result.ok) verifiedSubgoal = DeviceOutcome("achieved", args.text("goal"), verification = result.data.text("verification"))
        step(action, result, started)
        return DeviceToolResult(JsonObject(result.data + buildJsonObject {
            put("run_id", run.id); put("goal", run.goal); put("applied_effects", JsonArray(effects)); if (terminal) put("status", run.status)
            if (action == "finish" && result.ok && args.text("outcome") == "achieved") { put("status", "achieved"); put("completion_scope", "device_subgoal"); put("pending_root_acceptance", true) }
        }), result.jpeg)
    }
    suspend fun replay(script: DeviceScript, parameters: Map<String, String>): DeviceToolResult {
        if (closed) return DeviceToolResult.error("设备 Lease 已释放。", "DEVICE_TASK_CLOSED")
        if (terminal) return DeviceToolResult.error("本轮设备工作已结束。", "DEVICE_TASK_FINISHED")
        if (script.id in unsafeWorkflows) return DeviceToolResult.error("该 Workflow 已有步骤产生效果；不能从头重放，请根据现状继续。", "WORKFLOW_ALREADY_APPLIED")
        if (!script.acceptsBoundParameters(run.goal, parameters)) {
            return DeviceToolResult.error("工作流参数与本轮用户明确提供的内容不同，未执行。", "WORKFLOW_PARAMETER_MISMATCH")
        }
        val packages = script.packages()
        fun compatible() = validateCurrent() && script.availableFor(scope, script.revision) &&
            scriptCurrent(script) && executor.cacheEnvironment(displayId, packages)?.supports(script) == true
        if (!compatible() || !authorized() || !compatible())
            return DeviceToolResult.error("工作流、授权或设备环境已变化，未执行。", "WORKFLOW_SCOPE_CHANGED")
        ScriptValidator.validate(script)
        begin()
        usedWorkflowReplay = true
        pendingScript = null
        rawTrace = null
        val started = System.nanoTime()
        val result = ScriptRunner(execute = { args ->
            if (!compatible()) DeviceToolResult.error("脚本版本或授权已变化。", "device_scope_changed")
            else native(args, ::compatible)
        }, onStep = { row -> run = run.copy(steps = run.steps + row); persist(run) }, onPhase = phase,
            compatible = ::compatible).run(script, parameters)
        if (result.unsafeToResume && result.outcome.status != "achieved") unsafeWorkflows += script.id
        if (result.outcome.status == "needs_user") {
            terminal = true; run = run.copy(status = "needs_user", error = result.outcome.error, finishedAt = now())
        }
        onReplay(script, result)
        verifiedSubgoal = result.outcome.takeIf { it.status == "achieved" && it.verification == "visible_facts" }
        run = run.copy(scriptId = script.id, scriptRevision = script.revision, cacheId = if (result.outcome.status == "achieved") script.id else run.cacheId,
            cacheReplayMs = run.cacheReplayMs + (System.nanoTime() - started) / 1_000_000)
        persist(run)
        val screenResult = if (validateCurrent()) result.lastScreen else null
        val failed = result.outcome.status != "achieved"
        return DeviceToolResult(buildJsonObject {
            screenResult?.data?.forEach { (key, value) -> put(key, value) }
            put("ok", !failed); put("status", result.outcome.status); put("run_id", run.id)
            put("applied_effects", JsonArray(effects)); if (!failed) put("cache_id", script.id)
            put("goal", GoalTemplate.render(script.goalTemplate, parameters)); put("verification", result.outcome.verification.orEmpty())
            put("summary", result.outcome.answer); put("completed_steps", result.completedSteps); put("unsafe_to_restart", result.unsafeToResume)
            result.failedStep?.let { put("failed_step", it) }
            result.outcome.error?.let { put("error", it); put("code", "WORKFLOW_INCOMPLETE") }
            put("hint", if (failed) "Workflow stopped on mismatch. Take over manually from the returned current screen without restarting the workflow." else "Workflow succeeded. Check the returned screen and continue any remaining work without repeating applied steps.")
        }, screenResult?.jpeg)
    }
    suspend fun close(cancelled: Boolean = false, rootCompleted: Boolean = false) {
        if (closed) return
        closed = true
        try {
            if (!terminal) {
                val proof = verifiedSubgoal.takeIf { rootCompleted && !cancelled && authorized() }
                if (proof != null) {
                    val trace = rawTrace
                    val extracted = if (!usedWorkflowReplay && !playing && extractWorkflow != null && trace != null) {
                        runCatching {
                            val pkgs = trace.mapNotNull { it.result.data.text("package_name").takeIf(String::isNotBlank) }.toSet()
                            val env = executor.cacheEnvironment(displayId, pkgs)
                            if (env != null && initialLayout != null && env.layout == initialLayout &&
                                versions.all { (pkg, version) -> env.appVersions[pkg] == version }) extractWorkflow?.invoke(trace, env) else null
                        }.getOrNull()
                    } else null
                    val toPublish = extracted ?: pendingScript
                    if (toPublish != null && authorized() && executor.cacheEnvironment(displayId, toPublish.packages())?.supports(toPublish) == true) {
                        // Publication may deduplicate against a prior recipe. Bind
                        // the receipt to the ID actually committed, never a proposed ID.
                        val stored = runCatching { publishFinal(toPublish) }.getOrNull()
                        if (stored != null) run = run.copy(cacheId = stored.id,
                            learnedScriptIds = (run.learnedScriptIds + stored.id).distinct())
                    }
                }
                run = if (proof != null) run.copy(status = "achieved", answer = proof.answer, verification = proof.verification, finishedAt = now())
                else run.copy(status = if (cancelled) "cancelled" else "partial", finishedAt = now(), error = "设备步骤已保留；未提交经过校验的终态。")
                persist(run)
            }
        } finally { rawTrace = null; closed = true; if (begun) { begun = false; executor.close() } }
    }
}
