package com.melo.android.chat

import android.content.Context
import android.content.Intent
import com.melo.android.BuildConfig
import com.melo.android.data.*
import com.melo.android.network.*
import com.melo.android.device.*
import kotlinx.serialization.json.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*

data class ChatTurn(val runId: String? = null, val partial: String = "", val phase: String = "", val visibleDraft: String = "", private val beforePreview: String? = null) {
    // A blank marks a revision boundary, not an instruction to erase the bubble.
    // The next snapshot supersedes its predecessor regardless of character count.
    fun withDraft(text: String): ChatTurn {
        val visible = text.ifBlank { beforePreview ?: visibleDraft }
        return if (partial == text && visible == visibleDraft && beforePreview == null) this
            else copy(partial = text, visibleDraft = visible, beforePreview = null)
    }

    // A provider can identify an early text block as a tool preamble later.
    // Keep one candidate for that round, not a chain of partial snapshots.
    internal fun withPreview(text: String): ChatTurn = when {
        text.isEmpty() -> withDraft("")
        text.isBlank() -> this
        else -> copy(partial = text, visibleDraft = text, beforePreview = beforePreview ?: visibleDraft)
    }
}
data class ChatRuntime(val initialized: Boolean = false, val turns: Map<String, ChatTurn> = emptyMap(), val error: String? = null, val syncStatus: String? = null) {
    val busyChatId get() = turns.keys.firstOrNull()

    // An OkHttp callback may arrive after cancellation and a fresh send to the same chat.
    internal fun updateTurn(chatId: String, runId: String?, transform: (ChatTurn) -> ChatTurn): ChatRuntime {
        val current = turns[chatId]?.takeIf { it.runId == runId } ?: return this
        val next = transform(current)
        return if (current == next) this else copy(turns = turns + (chatId to next))
    }

    internal fun changedPartial(chatId: String, runId: String, lastSaved: String): String? =
        turns[chatId]?.takeIf { it.runId == runId && it.partial != lastSaved }?.partial
}

class ChatEngine(private val context: Context, val repository: Repository) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutable = MutableStateFlow(ChatRuntime())
    val runtime: StateFlow<ChatRuntime> = mutable.asStateFlow()
    val client = ModelClient(BuildConfig.DEBUG)
    private val turns = mutableMapOf<String, Job>()
    private var sync: Job? = null
    /** Conversations whose reply the system stopped, not the person. */
    private val outOfTime = mutableSetOf<String>()
    fun initialize() = scope.launch {
        try { repository.initialize(); mutable.update { it.copy(initialized = true) } }
        catch (_: Exception) { mutable.update { it.copy(error = "本机资料无法载入，原文件已保留。请勿清除 App 数据。") } }
    }
    fun work(block: suspend () -> Unit) = scope.launch {
        try { block() } catch (error: Exception) { if (error !is CancellationException) mutable.update { it.copy(error = error.message ?: "操作失败，原记录已保留。") } }
    }
    private fun askScope(state: AppData, chat: Conversation, connection: Connection, key: String): String {
        val organizer = (context.applicationContext as com.melo.android.MeloApplication).organizer
        val calendar = organizer.systemAllowed()
        val calendars = com.melo.android.organizer.visibleCalendarSources(organizer.data.value, calendar)
        val shell = context.getSharedPreferences("melo.shell", Context.MODE_PRIVATE).getBoolean("enabled", false)
        return questionScope(chat, connection, state.agents.find { it.id == chat.agentId }?.contextSources.orEmpty(),
            calendar, calendars.map { it.id }, shell, DeviceAccess.service != null, key)
    }
    fun dismissError() { mutable.update { it.copy(error = null) } }
    fun send(chatId: String, text: String, attachments: List<Attachment> = emptyList(), retry: Boolean = false, keepDraft: Boolean = false): Boolean {
        if (turns.containsKey(chatId)) { mutable.update { it.copy(error = "这段对话正在生成，请等待或先停止；输入已保留。") }; return false }
        val device = (context.applicationContext as com.melo.android.MeloApplication).deviceAgent.runtime.value
        if (device.running && device.chatId == chatId) { mutable.update { it.copy(error = "这段对话正在操作手机，请先停止或等待结束。") }; return false }
        val state = repository.data.value
        val chat = state.chats.find { it.id == chatId }
        val connection = chat?.let { deviceConnection(state, it) }
        val instructions = chat?.let { repository.instructions(it, state) }.orEmpty()
        val historyEnabled = state.agents.find { it.id == chat?.agentId }?.source("memory") != false
        val phoneUse = chat?.phoneUseEnabled == true && connection?.protocol != "fixture"
        val capturedAttachments = attachments.toList()
        mutable.update { it.copy(turns = it.turns + (chatId to ChatTurn()), error = null) }
        val turn = scope.launch(start = CoroutineStart.LAZY) {
            var record: RunRecord? = null
            var checkpoint: Job? = null
            try {
                requireNotNull(chat) { "对话已不存在。" }
                require(chat.portableModel == null || chat.connectionId != null) { "此对话的模型连接尚未在本机配置，请在对话设置选择已保存连接；原选择与资料已保留。" }
                requireNotNull(connection) { "请先在「系统 → 模型连接」配置服务，或在 Debug 中添加本地 Fixture。" }
                val key = if (connection.protocol == "fixture") "" else repository.credential(connection.id)
                ConnectionPolicy.validate(connection, key, BuildConfig.DEBUG)
                val message = if (retry) chat.messages.lastOrNull { it.role == "user" } ?: error("没有可重试的提问。") else Message(role = "user", content = text.trim(), attachments = capturedAttachments)
                require(message.content.isNotBlank() || message.attachments.isNotEmpty()) { "请输入内容或选择图片。" }
                val asking = ChatAsking(state.settings.suggestNext, state.askedWork[chatId], askScope(state, chat, connection, key))
                val previous = if (historyEnabled) scopedHistory(state.runs, chatId, asking.scope) else emptyList()
                record = RunRecord(chatId = chatId, historyScope = asking.scope, prompt = message.content, requestedModel = connection.model, simulated = connection.protocol == "fixture")
                val run = record
                repository.change { current ->
                    require(current.chats.any { it.id == chatId }) { "对话已删除。" }
                    current.copy(chats = current.chats.map { row -> if (row.id != chatId) row else row.copy(
                        title = if (row.messages.isEmpty()) message.content.take(40).ifBlank { "图片对话" } else row.title,
                        messages = if (retry) row.messages else row.messages + message, updatedAt = now()) },
                        runs = current.runs + run, drafts = if (keepDraft) current.drafts else current.drafts - chatId)
                }
                updateTurn(chatId, null) { ChatTurn(run.id) }
                context.startForegroundService(Intent(context, ReplyService::class.java))
                checkpoint = launch {
                    var saved = run.partial
                    while (isActive) {
                        delay(1000)
                        val partial = mutable.value.changedPartial(chatId, run.id, saved) ?: continue
                        repository.change { current -> current.copy(runs = current.runs.map {
                            if (it.id == run.id && it.status == "running") it.copy(partial = partial) else it
                        }) }
                        saved = partial
                    }
                }
                val selected = if (retry) chat.messages.take(chat.messages.indexOfLast { it.id == message.id } + 1) else chat.messages + message
                // Never look up another turn's Job by chat id after suspension.
                val owner = currentCoroutineContext().job
                val binding = ChatDeviceContext(chat, connection, key, instructions, run.id)
                val workflows = PhoneWorkflowHost(context, repository,
                    (context.applicationContext as com.melo.android.MeloApplication).deviceAgent, binding, owner = owner)
                suspend fun deviceBinding() = binding.copy(budget = currentCoroutineContext()[com.melo.android.core.SharedRunBudget.Scope]?.budget)
                val result = withContext(Dispatchers.IO + com.melo.android.network.UsageBudget.Task(run.id)) {
                    if (connection.protocol == "fixture") client.reply(connection, key, selected, instructions, repository::imageData) { partial -> updateTurn(chatId, run.id) { it.withDraft(partial) } }
                    else withTimeout(com.melo.android.core.AgentLoopDefaults.deepDeadlineMs.toLong()) {
                        SharedChatAgent(context, client, BuildConfig.DEBUG).reply(connection, key, selected, instructions,
                            JsonObject(state.settings.agentRuntime + mapOf("evaluationMode" to JsonPrimitive(state.agents.find { it.id == chat.agentId }?.evaluationMode ?: "quick"), "replyLanguage" to JsonPrimitive(state.agents.find { it.id == chat.agentId }?.replyLanguage.orEmpty()), "maxTaskIterations" to JsonPrimitive(state.agents.find { it.id == chat.agentId }?.maxTaskIterations ?: com.melo.android.core.AgentLoopDefaults.maxIterations))), { search -> if (search.text("credentialRef") == "search") repository.credential(SharedSearchAdapter.credentialId(search.text("endpoint"), BuildConfig.DEBUG)) else "" }, phoneUse, run.id, chatId, repository::imageData,
                            invokePhone = { args ->
                                currentCoroutineContext().ensureActive()
                                check(repository.data.value.chats.any { it.id == chatId }) { "对话已删除，手机操作已停止。" }
                                val research = args.text("purpose") == "research"
                                val researchInstructions = if (research) "\nThis is a live research task. Read the requested facts from current pages and return the findings, app/source, any visible useful links/addresses, and uncertainties in finish.summary (up to 2000 characters). Opening an app alone is not the research goal. Do not send messages, book, purchase or modify account/settings. Never fabricate facts or links. Current device time: ${java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm XXX").format(java.time.ZonedDateTime.now())}." else ""
                                val receipt = (context.applicationContext as com.melo.android.MeloApplication).deviceAgent.invoke(
                                    args.text("goal"), research, deviceBinding().copy(instructions = instructions + researchInstructions))
                                currentCoroutineContext().ensureActive()
                                // Melo is not brought back when phone work ends (user decision 2026-11-15); the reply is shown where the user is.
                                receipt
                            },
                            validateOwner = {
                                val liveKey = repository.credential(connection.id)
                                val live = repository.data.value
                                val active = live.chats.find { it.id == chatId }
                                check(owner.isActive && runtime.value.turns[chatId]?.runId == run.id && active != null &&
                                    active.agentId == chat.agentId && active.projectId == chat.projectId &&
                                    (!phoneUse || active.phoneUseEnabled) && deviceConnection(live, active) == connection &&
                                    liveKey == key && live.settings.agentRuntime == state.settings.agentRuntime &&
                                    (asking.work == null || active.messages.lastOrNull()?.id == message.id) &&
                                    (asking.work == null && previous.isEmpty() || askScope(live, active, connection, liveKey) == asking.scope) &&
                                    repository.instructions(active, live) == instructions) { "对话、连接或权限已改变，本次任务已停止。" }
                            },
                            boardCredential = { board -> if (board.text("credentialRef") == "board") repository.credential(BoardSkillsAdapter.credentialId(board.text("endpoint"), BuildConfig.DEBUG)) else "" },
                            invokeDevice = { args ->
                                (context.applicationContext as com.melo.android.MeloApplication).deviceAgent.action(args,
                                    deviceBinding(), owner)
                            },
                            asking = asking,
                            confirmPhone = {
                                (context.applicationContext as com.melo.android.MeloApplication).deviceAgent.confirmUse(
                                    "这次回答读了网上的内容，接下来要操作手机。允许", deviceBinding(), owner)
                            },
                            workflowCatalog = { workflows.catalog() },
                            invokeWorkflow = { args -> workflows.invoke(args) },
                            onPhase = { phase -> updateTurn(chatId, run.id) { it.copy(phase = phase) } },
                            onDelta = { partial -> updateTurn(chatId, run.id) { it.withDraft(partial) } },
                            onPreview = { text -> updateTurn(chatId, run.id) { it.withPreview(text) } },
                            previousScenes = previous,
                            historyEnabled = historyEnabled, contextLedger = chat.contextLedger,
                            onContextLedger = { ledger -> repository.change { current -> current.copy(chats = current.chats.map { if (it.id == chatId) it.copy(contextLedger = ledger) else it }) } },
                            onScene = { scene -> repository.change { current -> current.copy(runs = current.runs.map { if (it.id == run.id && it.status == "running") it.copy(sharedScene = scene) else it }) } },
                        )
                    }
                }
                currentCoroutineContext().ensureActive()
                check(repository.data.value.chats.any { it.id == chatId }) { "对话已删除，未保存新的回复。" }
                checkpoint.cancelAndJoin(); checkpoint = null
                val observed = repository.data.value.runs.find { it.id == run.id } ?: run
                val sources = (replySources(result.text) + (observed.sharedScene?.get("sources") as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.text("url")?.takeIf { url -> url.startsWith("https://") || url.startsWith("http://") } }).distinct()
                val completed = observed.copy(status = result.outcome, finishedAt = now(), partial = result.spoken ?: result.text, error = result.stopReason, reportedModel = result.model, simulated = result.simulated, sources = sources)
                val assistant = Message(role = "assistant", content = result.text, runId = run.id, choices = result.choices)
                repository.change { current ->
                    require(current.chats.any { it.id == chatId }) { "对话已删除，未保存新的回复。" }
                    current.copy(
                    chats = current.chats.map { if (it.id == chatId) it.copy(messages = it.messages + assistant, updatedAt = now()) else it },
                    // An answer that was delivered ends the question before it; a new question brings its own work.
                    askedWork = result.work?.let { current.askedWork + (chatId to JsonObject(it + ("messageId" to JsonPrimitive(assistant.id)))) } ?: (current.askedWork - chatId),
                    runs = current.runs.map { if (it.id == run.id) completed else it },
                    workspace = SyncProtocol.put(current.workspace, "message", assistant.id, completed.messageMetadata(), current.deviceId)) }
                val phoneWork = (observed.sharedScene?.get("operations") as? JsonArray).orEmpty().any { (it as? JsonObject)?.text("name") in setOf("phone_action", "phone_workflow", "run_workflow", "phone_use") }
                announce(chatId, result.outcome, result.spoken ?: result.text, phoneWork)
            } catch (error: Throwable) {
                checkpoint?.cancel()
                val stoppedBySystem = chatId in outOfTime
                val cancelled = error is CancellationException && error !is TimeoutCancellationException && !stoppedBySystem
                val reason = when {
                    stoppedBySystem -> "系统限制了后台运行的时间，这次回复被停下，提问和部分文字已保留。"
                    error is TimeoutCancellationException -> "达到执行时间上限，已停止，提问和部分文字已保留。"
                    cancelled -> "请求已取消，提问和部分文字已保留。"
                    else -> error.message
                }
                withContext(NonCancellable) {
                    val partial = mutable.value.turns[chatId]?.partial.orEmpty()
                    val persistence = runCatching { record?.let { run -> repository.change { current -> current.copy(runs = current.runs.map { if (it.id == run.id) it.copy(status = it.sharedScene?.get("completion")?.jsonObject?.text("outcome")?.takeIf(String::isNotBlank) ?: if (cancelled) "cancelled" else "failed", finishedAt = now(), partial = partial, error = reason) else it }) } } }.exceptionOrNull()
                    mutable.update { it.copy(error = if (persistence != null) "本次请求状态无法写入本机存储；已保存的提问仍保留，请检查剩余空间后重启。" else if (cancelled) null else reason ?: "请求失败，原记录已保留。") }
                }
                if (!cancelled) announce(chatId, "failed", reason ?: "请求失败，原记录已保留。", inDialog = true)
            } finally {
                record?.let { (context.applicationContext as com.melo.android.MeloApplication).deviceAgent.closeActions(it.id, !currentCoroutineContext().isActive) }
                checkpoint?.cancel()
                turns.remove(chatId); outOfTime.remove(chatId)
                mutable.update { it.copy(turns = it.turns - chatId) }
                if (turns.isEmpty()) context.stopService(Intent(context, ReplyService::class.java))
            }
            if (repository.data.value.settings.autoSync && repository.data.value.runs.any { it.id == record?.id && it.finishedAt != null }) synchronize()
        }
        turns[chatId] = turn; turn.start(); return true
    }
    /** Tells how a reply ended to someone who does not see it end. Melo is not brought to the front for it. */
    private fun announce(chatId: String, outcome: String, text: String, phoneWork: Boolean = false, inDialog: Boolean = false) {
        val app = context.applicationContext as com.melo.android.MeloApplication
        if (repository.data.value.chats.none { it.id == chatId }) return
        if (PhoneResult.due(inDialog, phoneWork, app.visible, app.chatOnScreen == chatId, com.melo.android.pet.PetOverlayService.answers(chatId)))
            PhoneResult.show(context, chatId, outcome, text, overApp = phoneWork && !app.visible)
    }
    private fun updateTurn(chatId: String, runId: String?, transform: (ChatTurn) -> ChatTurn) {
        mutable.update { it.updateTurn(chatId, runId, transform) }
    }
    fun cancel(chatId: String? = null) { if (chatId == null) turns.values.toList().forEach { it.cancel() } else turns[chatId]?.cancel() }
    /** Android ended the time a background reply may take. The person did not stop it, so it is announced. */
    fun backgroundTimeUp() { outOfTime += turns.keys; cancel() }
    fun synchronize() {
        if (sync?.isActive == true) return
        sync = scope.launch {
            mutable.update { it.copy(syncStatus = "同步中…") }
            try { repository.synchronize(client); mutable.update { it.copy(syncStatus = "同步完成 · ${now()}") } }
            catch (error: Exception) { mutable.update { it.copy(syncStatus = "同步失败，手机资料保留。", error = error.message) } }
        }
    }
}
