package com.melo.android.device

import com.melo.android.core.LoopTrace
import com.melo.android.core.SharedCoreTurn
import com.melo.android.core.SharedRunBudget
import com.melo.android.core.SharedCoreRuntime
import com.melo.android.core.value

import android.content.Context
import android.widget.Toast
import com.melo.android.BuildConfig
import com.melo.android.data.*
import com.melo.android.network.ConnectionPolicy
import com.melo.android.network.ModelClient
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import java.security.MessageDigest
import kotlinx.serialization.json.*

/** [kind] is "confirm" for one sensitive step, "handoff" when the user does a step himself and then lets Melo go on. */
data class DeviceApproval(val id: String = newId(), val action: String, val kind: String = "confirm")
data class DeviceRuntime(val running: Boolean = false, val runId: String? = null, val phase: String = "", val error: String? = null, val approval: DeviceApproval? = null, val chatId: String? = null, val scriptId: String? = null)
internal data class ChatDeviceContext(val chat: Conversation, val connection: com.melo.android.data.Connection, val key: String, val instructions: String, val parentRunId: String, val budget: SharedRunBudget? = null, val scopeInstructions: String = instructions, val trace: LoopTrace.Scope? = null)

class DeviceAgent(private val context: Context, private val repository: Repository,
                  private val client: DeviceAgentClient = DeviceAgentClient(BuildConfig.DEBUG)) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutable = MutableStateFlow(DeviceRuntime())
    val runtime = mutable.asStateFlow()
    private var job: Job? = null
    // The task that has given the device back. Its coroutine goes on for a moment to close its trace
    // (a file listing and a Core call, longer the more runs are stored); it no longer holds the lease.
    // While only `job.isActive` was asked, a task started in that moment was refused with "已有手机操作
    // 任务在运行" although the screen already showed the device as free.
    private var released: Job? = null
    private val held get() = mutable.value.running || job?.isActive == true && job !== released
    private var approvalReply: CompletableDeferred<Boolean>? = null
    private var actionSession: DeviceActionSession? = null
    private var actionOwner: String? = null
    internal suspend fun action(args: JsonObject, binding: ChatDeviceContext, owner: Job, executor: DeviceExecutor? = DeviceAccess.service): DeviceToolResult = withContext(Dispatchers.Main.immediate) {
        val session = session(binding, owner, executor) ?: return@withContext DeviceToolResult.error(mutable.value.error ?: "设备不可用。", "device_unavailable")
        try { session.execute(args) }
        catch (error: CancellationException) { throw error }
        catch (error: Exception) { DeviceToolResult.error(error.message ?: "无法开始或继续设备操作。", "device_unavailable") }
    }
    private suspend fun session(binding: ChatDeviceContext, owner: Job, executor: DeviceExecutor?): DeviceActionSession? {
        val state = repository.data.value
        val current = state.chats.find { it.id == binding.chat.id }
        val engine = (context.applicationContext as com.melo.android.MeloApplication).engine
        if (!owner.isActive || engine.runtime.value.turns[binding.chat.id]?.runId != binding.parentRunId || current?.phoneUseEnabled != true ||
            current.agentId != binding.chat.agentId || current.projectId != binding.chat.projectId || repository.instructions(current, state) != binding.scopeInstructions) {
            mutable.update { it.copy(error = "所属对话、权限或作用域已改变。") }; return null
        }
        if (actionOwner == binding.parentRunId) return actionSession
        if (held || executor == null) { mutable.update { it.copy(error = "手机正忙或 Accessibility Service 未连接。") }; return null }
        val cacheScope = MessageDigest.getInstance("SHA-256").digest("${current.agentId}|${current.projectId.orEmpty()}|0|${binding.scopeInstructions}".toByteArray()).joinToString("") { "%02x".format(it) }
        val run = DeviceRun(goal = current.messages.lastOrNull { it.role == "user" }?.content.orEmpty(), connectionName = "Chat 主 Loop", executionMode = "unified", modelRequests = 0,
            taskContext = DeviceTaskContext(current.id, current.agentId, current.projectId, binding.connection.id), parentRunId = binding.parentRunId)
        // Reserve the lease before repository I/O yields: another chat cannot replace this session while its row is saved.
        actionOwner = binding.parentRunId; job = owner
        mutable.value = DeviceRuntime(running = true, runId = run.id, chatId = current.id)
        try { repository.change { it.copy(deviceRuns = (it.deviceRuns + run).takeLast(50)) } }
        catch (error: Exception) {
            try { withContext(NonCancellable) { save(run.copy(status = if (error is CancellationException) "cancelled" else "failed", finishedAt = now(), error = "设备租约建立失败：${error.javaClass.simpleName}")) } }
            finally { actionOwner = null; job = null; mutable.update { it.copy(running = false, runId = null, error = "设备租约建立失败。") } }
            throw error
        }
        val playbackRequired = SharedCoreRuntime.open(context).use { it.value("mediaGoal", buildJsonObject { put("goal", run.goal) }).jsonObject["requiresPlayback"]?.jsonPrimitive?.booleanOrNull == true }
        val valid = {
            val live = repository.data.value
            val liveChat = live.chats.find { it.id == current.id }
            owner.isActive && liveChat?.phoneUseEnabled == true && liveChat.agentId == current.agentId && liveChat.projectId == current.projectId &&
                repository.instructions(liveChat, live) == binding.scopeInstructions && (executor !is MeloAccessibilityService || executor === DeviceAccess.service)
        }
        val routed = if (executor is MeloAccessibilityService) com.melo.android.device.background.RoutedDeviceExecutor(context, executor, allowed = valid) else executor
        actionSession = DeviceActionSession(routed, cacheScope, run, playbackRequired = playbackRequired, persist = { updated ->
            val learned = repository.data.value.deviceRuns.find { it.id == updated.id }?.learnedScriptIds.orEmpty()
            save(updated.copy(learnedScriptIds = (updated.learnedScriptIds + learned).distinct()))
        },
            publish = { recipe -> repository.publishVerifiedScript(recipe, run.id, state.deviceScripts) },
            phase = { phase -> mutable.update { it.copy(phase = phase) } },
            validateCurrent = valid,
            scriptCurrent = { recipe -> repository.data.value.deviceScripts.any { it.id == recipe.id && it.revision == recipe.revision && it.enabled && it.verified && !it.invalidated } },
            onReplay = { recipe, replay -> repository.change { live -> live.copy(deviceScripts = live.deviceScripts.map { row ->
                if (row.id != recipe.id || row.revision != recipe.revision) row else row.copy(hits = row.hits + 1,
                    successes = row.successes + if (replay.outcome.status == "achieved") 1 else 0,
                    failures = row.failures + if (replay.outcome.status != "achieved") 1 else 0,
                    invalidated = row.invalidated || replay.outcome.status == "blocked", lastError = replay.outcome.error.orEmpty().take(300), updatedAt = now())
            }) } })
        return actionSession
    }
    internal suspend fun closeActions(parentRunId: String, cancelled: Boolean) = withContext(NonCancellable + Dispatchers.Main.immediate) {
        if (actionOwner != parentRunId) return@withContext
        try { actionSession?.close(cancelled, repository.data.value.runs.find { it.id == parentRunId }?.status == "completed") }
        catch (error: Exception) { mutable.update { it.copy(error = "设备资源收尾失败：${error.javaClass.simpleName}；后台服务请在 Shizuku 中停止。") } }
        finally {
            actionSession = null; actionOwner = null; job = null
            approvalReply?.cancel(); approvalReply = null
            mutable.update { it.copy(running = false, phase = "", approval = null, scriptId = null) }
        }
    }
    fun dismissError() { mutable.update { it.copy(error = null) } }
    fun cancel() { job?.cancel() }
    suspend fun editScript(original: DeviceScript, edited: DeviceScript) = withContext(NonCancellable) { repository.editDeviceScript(original, edited) }
    suspend fun deleteScript(id: String) = withContext(NonCancellable) {
        if (mutable.value.running && mutable.value.scriptId == id) job?.cancelAndJoin()
        repository.deleteDeviceScript(id)
    }
    fun confirmApproval(id: String, allow: Boolean) {
        if (mutable.value.approval?.id == id) approvalReply?.complete(allow)
    }
    suspend fun requestApproval(action: String): Boolean {
        check(job?.isActive == true && approvalReply == null) { "没有可确认的设备任务。" }
        val pending = DeviceApproval(action = action)
        val reply = CompletableDeferred<Boolean>(); approvalReply = reply
        mutable.update { it.copy(approval = pending, phase = "等待本步操作确认…") }
        return try { withTimeout(120_000) { reply.await() } }
        finally { approvalReply = null; mutable.update { it.copy(approval = null) } }
    }
    /**
     * The user takes one step over (a login, a code, a payment). True to go on, false to stop, null when
     * nobody answered: unlike a confirmation, a wait that runs out is an answer for the model, not the end
     * of the task.
     */
    suspend fun requestHandoff(reason: String, timeoutMs: Long = 300_000): Boolean? {
        check(job?.isActive == true && approvalReply == null) { "没有可交接的设备任务。" }
        val pending = DeviceApproval(action = reason, kind = "handoff")
        val reply = CompletableDeferred<Boolean>(); approvalReply = reply
        mutable.update { it.copy(approval = pending, phase = "等你操作：$reason") }
        return try { withTimeoutOrNull(timeoutMs) { reply.await() } }
        finally { approvalReply = null; mutable.update { it.copy(approval = null) } }
    }
    /** One device lease; bind context before the first asynchronous boundary. */
    fun start(goal: String, displayId: Int, screenshots: Boolean, executor: DeviceExecutor? = DeviceAccess.service, chatId: String? = null,
              forceProbe: Boolean = false, scriptId: String? = null, parameters: Map<String, String> = emptyMap()): Boolean =
        startTask(goal, displayId, screenshots, executor, chatId, forceProbe, scriptId, parameters)

    /** Await exactly this Chat's child. Cancelling the parent also tears down its device lease. */
    internal suspend fun invoke(goal: String, research: Boolean, binding: ChatDeviceContext, executor: DeviceExecutor? = DeviceAccess.service): DeviceToolResult = withContext(Dispatchers.Main.immediate) {
        val engine = (context.applicationContext as com.melo.android.MeloApplication).engine
        if (engine.runtime.value.turns[binding.chat.id]?.runId != binding.parentRunId)
            return@withContext DeviceToolResult.error("所属对话已停止，未开始手机操作。", "stale_chat")
        val previousRunIds = repository.data.value.deviceRuns.map { it.id }.toSet()
        if (!startTask(goal, 0, true, executor, binding.chat.id, research, null, emptyMap(), binding.copy(trace = LoopTrace.captureScope()), !research))
            return@withContext DeviceToolResult.error(mutable.value.error ?: "手机正被其他任务使用。", "device_busy")
        val owned = job!!
        try {
            owned.join(); currentCoroutineContext().ensureActive()
            val run = repository.data.value.deviceRuns.lastOrNull { it.id !in previousRunIds && it.parentRunId == binding.parentRunId && it.goal == goal.trim() }
                ?: return@withContext DeviceToolResult.error(mutable.value.error ?: "未取得手机任务回执，请检查辅助功能权限。", "device_unavailable")
            com.melo.android.chat.ChatPhoneUse.receipt(run, research)
        } finally {
            withContext(NonCancellable) { if (owned.isActive) owned.cancelAndJoin() }
        }
    }

    /** A published recipe runs with the current parent lease and zero child-model calls. */
    internal suspend fun invokeWorkflow(plan: JsonObject, binding: ChatDeviceContext, executor: DeviceExecutor?, owner: Job? = null): DeviceToolResult = withContext(Dispatchers.Main.immediate) {
        val engine = (context.applicationContext as com.melo.android.MeloApplication).engine
        if (engine.runtime.value.turns[binding.chat.id]?.runId != binding.parentRunId)
            return@withContext DeviceToolResult.error("所属对话已停止。", "stale_chat")
        val script = repository.data.value.deviceScripts.find { it.id == plan.text("scriptId") }
        if (script == null || script.revision != plan["revision"]?.jsonPrimitive?.intOrNull || !script.enabled || !script.verified || script.invalidated)
            return@withContext DeviceToolResult.error("Workflow 已修改、删除或停用。", "WORKFLOW_REVISION_CHANGED")
        val parameters = plan["parameters"]!!.jsonObject.mapValues { it.value.jsonPrimitive.content }
        if (owner != null) {
            val session = session(binding, owner, executor) ?: return@withContext DeviceToolResult.error("设备不可用或作用域已改变。", "device_unavailable")
            return@withContext session.replay(script, parameters)
        }
        val previousRunIds = repository.data.value.deviceRuns.map { it.id }.toSet()
        if (!startTask(plan.text("goal"), 0, false, executor, binding.chat.id, false, script.id, parameters, binding.copy(trace = LoopTrace.captureScope())))
            return@withContext DeviceToolResult.error(mutable.value.error ?: "手机正被其他任务使用。", "device_busy")
        val owned = job!!
        try {
            owned.join(); currentCoroutineContext().ensureActive()
            val run = repository.data.value.deviceRuns.lastOrNull { it.id !in previousRunIds && it.parentRunId == binding.parentRunId && it.scriptId == script.id }
                ?: return@withContext DeviceToolResult.error("未取得 Workflow 回执。", "WORKFLOW_FAILED")
            com.melo.android.chat.ChatPhoneUse.receipt(run, false)
        } finally { withContext(NonCancellable) { if (owned.isActive) owned.cancelAndJoin() } }
    }

    private fun startTask(goal: String, displayId: Int, screenshots: Boolean, executor: DeviceExecutor?, chatId: String?,
                          forceProbe: Boolean, scriptId: String?, parameters: Map<String, String>, binding: ChatDeviceContext? = null, cacheEnabled: Boolean = true): Boolean {
        if (held) { mutable.update { it.copy(error = "已有手机操作任务在运行，请先停止或等待结束；输入已保留。") }; return false }
        if (binding == null && chatId != null && (context.applicationContext as com.melo.android.MeloApplication).engine.runtime.value.turns.containsKey(chatId)) { mutable.update { it.copy(error = "这段对话正在生成，请先停止或等待结束。") }; return false }
        val state = repository.data.value
        val chat = binding?.chat ?: chatId?.let { id -> state.chats.find { it.id == id } }
        val connectionId = chat?.connectionId ?: state.settings.activeConnection.takeIf { chat?.portableModel == null }
        val connection = binding?.connection ?: state.settings.connections.find { it.id == connectionId }
        val taskContext = chat?.let { DeviceTaskContext(it.id, it.agentId, it.projectId, connection?.id.orEmpty()) }
        val instructions = binding?.instructions ?: if (chat != null) repository.instructions(chat, state) else ""
        val cacheScope = MessageDigest.getInstance("SHA-256").digest("${chat?.agentId.orEmpty()}|${chat?.projectId.orEmpty()}|$displayId|${binding?.scopeInstructions ?: instructions}".toByteArray()).joinToString("") { "%02x".format(it) }
        val manualScript = scriptId?.let { id -> state.deviceScripts.find { it.id == id } }
        val supplied = parameters.toMap()
        val trimmed = goal.trim()
        mutable.value = DeviceRuntime(running = true, chatId = chatId)
        job = scope.launch(com.melo.android.network.UsageBudget.Task(binding?.parentRunId ?: newId()), start = CoroutineStart.LAZY) {
            val self = currentCoroutineContext()[Job]
            val traceRunId = newId()
            // The run this trace belongs to, by its own id: the shared state may already describe the next task.
            LoopTrace.run(context, traceRunId, "device", trimmed, parent = binding?.trace, outcome = { _: Unit -> repository.data.value.deviceRuns.find { it.id == traceRunId }?.status ?: "unknown" }) {
            var run: DeviceRun? = null
            var begun = false
            var activeExecutor: DeviceExecutor? = null
            var pendingCache: DeviceScript? = null
            var replaySuccess: DeviceScript? = null
            try {
                require(trimmed.isNotBlank() && trimmed.length <= 4000) { "请输入不超过 4000 字符的操作目标。" }
                require(chatId == null || chat != null) { "对话已不存在，未开始操作。" }
                require(scriptId == null || manualScript != null) { "脚本已经被删除。" }
                suspend fun credentials(): Pair<com.melo.android.data.Connection, String> {
                    val selected = connection ?: error("Cache 未命中或已失效，Probe 需要先配置模型连接。")
                    val key = binding?.key ?: repository.credential(selected.id)
                    ConnectionPolicy.validate(selected, key, BuildConfig.DEBUG)
                    require(selected.protocol != "fixture") { "Probe 需要支持 Tool Calling 的模型连接；本机脚本命中无需模型。" }
                    return selected to key
                }
                val selectedExecutor = executor ?: error("请先在 Android 设置中启用 Melo 手机助手的 Accessibility Service。")
                val device = if (selectedExecutor is MeloAccessibilityService) com.melo.android.device.background.RoutedDeviceExecutor(context, selectedExecutor,
                    allowed = { self?.isActive == true && selectedExecutor === DeviceAccess.service }) else selectedExecutor
                activeExecutor = device
                val lookupStarted = System.nanoTime()
                val environment = device.cacheEnvironment(displayId, state.deviceScripts.flatMap { it.packages() }.toSet())
                val lookup = if (manualScript != null) CacheLookup(exact = CacheMatch(manualScript, supplied)) else if (forceProbe) CacheLookup() else TaskCacheRouter.lookup(trimmed, state.deviceScripts, cacheScope, environment)
                val lookupMs = (System.nanoTime() - lookupStarted) / 1_000_000
                LoopTrace.emit("cache.lookup", buildJsonObject { put("exactId", lookup.exact?.script?.id ?: ""); put("legacyId", lookup.legacy?.script?.id ?: ""); put("incompatible", lookup.incompatible); put("similar", kotlinx.serialization.json.JsonArray(lookup.similar.map { kotlinx.serialization.json.JsonPrimitive(it.id) })) }, environment?.let { MeloJson.encodeToJsonElement(it) })
                fun bindEnvironment(script: DeviceScript): DeviceScript? {
                    val current = device.cacheEnvironment(displayId, script.packages()) ?: return null
                    val bound = script.copy(environment = current)
                    return bound.takeIf { current.layout == environment?.layout && current.supports(bound) }
                }
                // A miss needs valid model access before clearing the user's draft;
                // an exact/manual hit must never read credentials at all.
                val modelAccess = if (lookup.exact == null && lookup.legacy == null) {
                    require(instructions.length <= 32_000) { "角色或项目指令超过任务预算，请减少资料后重试。" }
                    credentials()
                } else null
                val source = lookup.exact?.script ?: lookup.legacy?.script ?: lookup.similar.firstOrNull()
                val mode = when { manualScript != null -> "manual"; lookup.exact != null -> "exact"; lookup.legacy != null -> "revalidate"; lookup.similar.isNotEmpty() -> "similar"; else -> "probe" }
                val started = DeviceRun(id = traceRunId, goal = trimmed, connectionName = if (lookup.exact != null) "本机缓存" else connection?.name ?: "未配置模型", taskContext = taskContext,
                    executionMode = mode, modelRequests = 0, scriptId = source?.id, scriptRevision = source?.revision, parentRunId = binding?.parentRunId,
                    cacheLookupMs = lookupMs, cacheIncompatible = lookup.incompatible,
                    cacheNote = if (lookup.legacy != null) "旧缓存缺少环境记录，正在按当前页面逐步重新验证；尚未认定兼容。" else if (lookup.incompatible > 0) "已排除 ${lookup.incompatible} 个布局、姿态、App 版本不兼容或缺少环境记录的缓存。" else "")
                run = started
                repository.change { current ->
                    require(chatId == null || current.chats.any { it.id == chatId }) { "对话已删除。" }
                    current.copy(deviceRuns = (current.deviceRuns + started).takeLast(50), drafts = if (chatId == null || binding != null || scriptId != null) current.drafts else current.drafts - chatId)
                }
                mutable.update { it.copy(running = true, runId = started.id, phase = "正在检查操作缓存…", chatId = chatId, scriptId = source?.id) }
                device.begin(displayId, screenshots && lookup.exact == null && lookup.legacy == null && lookup.similar.isEmpty()); begun = true
                val outcome = withTimeout(10 * 60 * 1000L) {
                    var activeBudget = binding?.budget
                    val executeDevice: suspend (JsonObject) -> DeviceToolResult = { arguments ->
                        check(chatId == null || repository.data.value.chats.any { it.id == chatId }) { "关联对话已被删除，手机操作已停止。" }
                        LoopTrace.emit("tool.dispatch.started", buildJsonObject { put("name", "android_device"); put("action", arguments.text("action")); put("effectState", "dispatched") }, arguments)
                        val receipt = activeBudget?.effect { device.execute(arguments) } ?: device.execute(arguments)
                        LoopTrace.emit("tool.result", buildJsonObject { put("name", "android_device"); put("action", arguments.text("action")); put("ok", receipt.ok); put("effectState", if (receipt.ok) "returned" else if (receipt.data.text("code") in setOf("stale_screen", "stale_target", "user_declined", "invalid_arguments")) "not_started" else "unknown"); put("screenshotCaptured", receipt.jpeg != null) }, receipt.data)
                        receipt
                    }
                    val trace: suspend (DeviceStep) -> Unit = { step -> run = run!!.copy(steps = run!!.steps + step); save(run!!) }
                    val phase: (String) -> Unit = { text -> mutable.update { it.copy(phase = text) } }
                    fun countRequest() { run = run!!.copy(modelRequests = (run!!.modelRequests ?: 0) + 1) }
                    var recipe = lookup.exact ?: lookup.legacy
                    var adapted = false
                    if (recipe == null && lookup.similar.isNotEmpty()) {
                        phase("Similar Hit · 正在精简改写候选脚本…")
                        val (selected, key) = modelAccess ?: credentials()
                        val plan = ScriptPlanner(ModelClient(BuildConfig.DEBUG)).adapt(selected, key, trimmed, lookup.similar, cacheScope, instructions, ::countRequest)
                        if (plan != null) { bindEnvironment(plan.script)?.let { recipe = CacheMatch(it, plan.parameters); adapted = true } }
                        else { run = run!!.copy(cacheNote = "相似脚本无法可靠改写，已转入 Probe。"); save(run!!) }
                    }
                    var prefix: List<ScriptStep> = emptyList()
                    var prefixValues: Map<String, String> = emptyMap()
                    if (recipe != null) {
                        val match = requireNotNull(recipe)
                        val replayStarted = System.nanoTime()
                        val replay = ScriptRunner(executeDevice, trace, phase, compatible = {
                            val current = repository.data.value.deviceScripts.find { it.id == match.script.id }
                            if (binding != null && manualScript != null && (current == null || current.revision != match.script.revision || !current.enabled || !current.verified || current.invalidated)) false
                            else if (match.script.environment == null) (manualScript != null || lookup.legacy?.script?.id == match.script.id) &&
                                (environment?.let { initial -> device.cacheEnvironment(displayId, match.script.packages())?.supports(match.script.copy(environment = initial)) == true } ?: (manualScript != null))
                            else device.cacheEnvironment(displayId, match.script.packages())?.supports(match.script) == true
                        }).run(match.script, match.parameters)
                        run = run!!.copy(cacheReplayMs = (System.nanoTime() - replayStarted) / 1_000_000)
                        if (!adapted && replay.outcome.status != "achieved") repository.invalidateDeviceScript(match.script, replay.outcome.error.orEmpty())
                        if (replay.outcome.status == "achieved") {
                            if (adapted) pendingCache = match.script.copy(sourceRunId = started.id, scope = cacheScope)
                            else replaySuccess = if (match.script.environment == null) bindEnvironment(match.script) ?: match.script else match.script
                            run = run!!.copy(cacheNote = if (adapted) "相似脚本已验证成功。" else if (replaySuccess?.environment != null && match.script.environment == null) "旧缓存已通过当前页面与终态验证，已补齐环境记录；没有调用模型。" else "本机重放与终态校验成功；没有调用模型。")
                            return@withTimeout replay.outcome
                        }
                        if (manualScript != null || replay.unsafeToResume || replay.outcome.status == "needs_user") return@withTimeout replay.outcome.copy(
                            status = if (replay.unsafeToResume) "needs_user" else replay.outcome.status,
                            error = (replay.outcome.error ?: "缓存重放失败。") + if (replay.unsafeToResume) " 可能已有页面操作，已停止；不会从头重放。" else "")
                        prefix = match.script.steps.take(replay.completedSteps); prefixValues = match.parameters
                        run = run!!.copy(cacheNote = "缓存失效，已保留 ${replay.completedSteps} 个成功步骤，从当前页面转入 Probe。")
                    }
                    run = run!!.copy(executionMode = "probe", connectionName = connection?.name ?: "未配置模型"); save(run!!)
                    val (selected, key) = modelAccess ?: credentials()
                    currentCoroutineContext().ensureActive()
                    device.configureScreenshots(screenshots)
                    val recorder = ScriptRecorder(trimmed, prefix, prefixValues)
                    val publishedParts = VerifiedScriptPublisher(cacheScope, started.id, environment = { packages ->
                        device.cacheEnvironment(displayId, packages)
                    }, publish = { part ->
                        currentCoroutineContext().ensureActive()
                        // Research may reuse navigation recipes, never yesterday's facts.
                        val saved = repository.publishVerifiedScript(part, started.id, state.deviceScripts)
                        if (saved != null) run = run!!.copy(learnedScriptIds = (run!!.learnedScriptIds + saved.id).distinct())
                        LoopTrace.emit("cache.publish", buildJsonObject { put("published", saved != null); put("kind", part.cacheKind); saved?.let { put("scriptId", it.id); put("revision", it.revision) } })
                    })
                    val probeStarted = System.nanoTime()
                    val probeGoal = if (prefix.isEmpty()) trimmed else trimmed + "\nHost recovery: ${prefix.size} script steps have ALREADY executed (${prefix.joinToString { it.action }}). Continue only from the current observed page. Do not replay prior effects or restart the script. Verify before finishing."
                    val result = SharedCoreRuntime.open(context).use { policy ->
                        val budget = SharedRunBudget.open(policy, parent = binding?.budget, options = kotlinx.serialization.json.buildJsonObject { put("deadlineMs", kotlinx.serialization.json.JsonPrimitive(600_000)) })
                        activeBudget = budget
                        SharedCoreTurn.open(context, started.id, chatId ?: started.id, listOf("android_device"), rounds = 30, callsPerRound = 1, budget = budget).use { core -> DeviceTaskLoop(selected.protocol,
                            next = { history -> countRequest(); budget.model(SharedRunBudget.estimateInput(history, instructions), { it.inputTokens }) { client.next(selected, key, history, instructions) } },
                            execute = executeDevice,
                            onStep = { step -> run = run!!.copy(steps = run!!.steps + step); save(run!!) },
                            onPhase = { phase -> mutable.update { it.copy(phase = phase) } },
                            onResult = { arguments, result ->
                                recorder.record(arguments, result)
                                publishedParts.record(arguments, result)
                            },
                            core = core,
                        ).run(probeGoal) }
                    }
                    run = run!!.copy(cacheFallbackMs = (System.nanoTime() - probeStarted) / 1_000_000)
                    if (result.status == "achieved" && cacheEnabled) {
                        pendingCache = recorder.compile(cacheScope, started.id)?.let(::bindEnvironment)
                        if (pendingCache == null) run = run!!.copy(cacheNote = "任务成功；未缓存：${recorder.unsupported.ifBlank { "缺少可重放步骤。" }}")
                    }
                    result
                }
                currentCoroutineContext().ensureActive()
                val finished = run!!.copy(status = outcome.status, answer = outcome.answer, error = outcome.error, verification = outcome.verification, finishedAt = now())
                withContext(NonCancellable) { run = repository.commitDeviceOutcome(finished, pendingCache, state.deviceScripts, replaySuccess) }
            } catch (e: Exception) {
                val cancelled = e is CancellationException && e !is TimeoutCancellationException
                val message = when { e is TimeoutCancellationException -> "达到等待或执行时间上限，已停止。"; cancelled -> "已停止，已执行步骤不会撤销。"; else -> e.message ?: "手机助手执行失败。" }
                withContext(NonCancellable) {
                    if (!(cancelled && run?.status == "achieved")) {
                        run?.let { save(it.copy(status = if (cancelled) "cancelled" else "failed", finishedAt = now(), error = message)) }
                        mutable.update { it.copy(error = if (cancelled) null else message) }
                    }
                }
            } finally {
                if (begun) withContext(NonCancellable) {
                    try { activeExecutor?.close() }
                    catch (error: Exception) {
                        mutable.update { it.copy(error = "后台资源释放未确认：${error.javaClass.simpleName}；请停止 Shizuku 中的 Melo 服务。") }
                    }
                }
                approvalReply?.cancel(); approvalReply = null
                released = self
                mutable.update { it.copy(running = false, phase = "", approval = null, scriptId = null) }
                val status = repository.data.value.deviceRuns.find { it.id == run?.id }?.status
                val notice = when (status) {
                    "achieved" -> "Melo 已检查任务的可见结果"
                    "needs_user" -> "Melo 需要你确认或继续操作"
                    "failed", "blocked" -> "Melo 未完成任务，请返回查看原因"
                    "cancelled" -> "Melo 已停止"
                    else -> null
                }
                if (notice != null) Toast.makeText(context, notice, Toast.LENGTH_LONG).show()
            }
            }
        }
        job!!.start(); return true
    }
    private suspend fun save(run: DeviceRun) { repository.change { it.copy(deviceRuns = it.deviceRuns.map { row -> if (row.id == run.id) run else row }) } }
}
