package com.melo.android

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.style.TextOverflow
import com.melo.android.chat.ChatRuntime
import com.melo.android.data.*
import com.melo.android.network.EndpointPolicy
import com.melo.android.ui.*
import kotlinx.serialization.json.*
import com.melo.android.core.*
import com.melo.android.network.SharedSearchAdapter
import com.melo.android.network.BoardSkillsAdapter
import com.melo.android.network.HostedSearchAdapter

@Composable private fun EditorDialog(title: String, dismiss: () -> Unit, save: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    AlertDialog(onDismissRequest = dismiss, title = { Text(title) }, text = { Column(Modifier.fillMaxWidth().heightIn(max = 520.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp), content = content) },
        confirmButton = { TextButton(onClick = save) { Text("保存") } }, dismissButton = { TextButton(onClick = dismiss) { Text("取消") } })
}
@Composable private fun Field(label: String, value: String, change: (String) -> Unit, lines: Int = 1) { OutlinedTextField(value, change, label = { Text(label) }, modifier = Modifier.fillMaxWidth(), minLines = lines, maxLines = if (lines == 1) 1 else 10) }
@Composable private fun SectionLabel(value: String) { Text(value, style = MaterialTheme.typography.titleMedium, color = MeloGold, modifier = Modifier.padding(top = 20.dp, bottom = 8.dp)) }

@Composable fun ChatOptions(chat: Conversation, data: AppData, vm: MeloViewModel, close: () -> Unit) {
    var title by remember { mutableStateOf(chat.title) }
    var agentId by remember { mutableStateOf(chat.agentId) }
    var projectId by remember { mutableStateOf(chat.projectId) }
    var connectionId by remember { mutableStateOf(chat.connectionId) }
    var portableModel by remember { mutableStateOf(chat.portableModel) }
    // A mode this phone does not offer ("smart", chosen on another device) is kept until the user picks a
    // model here. Rewritten to "fixed" on open, saving any other setting (a new title) changed which model
    // answered this chat on this phone.
    var modelMode by remember { mutableStateOf(chat.modelMode) }
    var model by remember { mutableStateOf(chat.model) }
    var pinned by remember { mutableStateOf(chat.pinned) }
    var phoneUse by remember { mutableStateOf(chat.phoneUseEnabled) }
    EditorDialog("对话设置", close, save = { vm.engine.work { require(title.isNotBlank()) { "请输入对话名称。" }; vm.repository.editChat(chat.id) { it.copy(title = title.take(500), agentId = agentId, projectId = projectId, connectionId = connectionId, modelMode = modelMode, model = model, portableModel = portableModel, pinned = pinned, phoneUseEnabled = phoneUse) }; close() } }) {
        Field("对话名称", title, { title = it })
        Text("Agent"); data.agents.forEach { agent -> FilterChip(selected = agentId == agent.id, onClick = { agentId = agent.id }, label = { Text(agent.name) }) }
        Text("所属项目"); FilterChip(selected = projectId == null, onClick = { projectId = null }, label = { Text("不绑定项目") })
        data.projects.filterNot { it.archived }.forEach { project -> FilterChip(selected = projectId == project.id, onClick = { projectId = project.id }, label = { Text(project.name) }) }
        Text("模型连接"); FilterChip(selected = connectionId == null && portableModel == null, onClick = { portableModel = null; connectionId = null; modelMode = null; model = null }, label = { Text("使用全局选择") })
        data.settings.connections.forEach { connection -> FilterChip(selected = connectionId == connection.id, onClick = { portableModel = null; connectionId = connection.id; model = null }, label = { Text("${connection.name} · ${connection.model}", maxLines = 1, overflow = TextOverflow.Ellipsis) }) }
        Text("回答模型")
        data.settings.connections.find { it.id == (connectionId ?: data.settings.activeConnection) }?.let { c -> (c.models + c.model).filter(String::isNotBlank).distinct().forEach { id ->
            FilterChip(selected = modelMode != "smart" && (model ?: c.model) == id, onClick = { portableModel = null; modelMode = "fixed"; model = id }, label = { Text(id, maxLines = 1, overflow = TextOverflow.Ellipsis) })
        } }
        if (data.agents.find { it.id == agentId }?.model?.isNotBlank() == true) Text(if (modelMode == "smart") "这段对话在其他设备上设为自动选模；在这台手机上使用 Agent 指定的模型。" else "没有在这里选回答模型时，使用 Agent 指定的模型。")
        Row(verticalAlignment = Alignment.CenterVertically) { Text("置顶", Modifier.weight(1f)); Switch(pinned, { pinned = it }) }
        Row(verticalAlignment = Alignment.CenterVertically) { Text("允许调用手机", Modifier.weight(1f)); Switch(phoneUse, { phoneUse = it }, modifier = Modifier.testTag("chat-phone-use")) }
        Text("需要时可搜索手机 App 或执行你的指令；需先开启系统辅助功能。", color = MeloMuted)
    }
}

@Composable fun AgentsScreen(data: AppData, vm: MeloViewModel, onChat: (String) -> Unit) {
    var editing by remember { mutableStateOf<Agent?>(null) }
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp), contentPadding = PaddingValues(bottom = 24.dp)) {
        item { TextButton(onClick = { editing = Agent(name = "") }) { Icon(Icons.Outlined.Add, null); Text("创建 Agent") } }
        items(data.agents, key = { it.id }) { agent ->
            ListItem(headlineContent = { Text(agent.name) }, supportingContent = { Text(agent.subtitle.ifBlank { agent.instructions.take(100) }) }, modifier = Modifier.clickable { editing = agent }, trailingContent = { TextButton(onClick = { onChat(agent.id) }) { Text("对话") } })
            HorizontalDivider()
        }
    }
    editing?.let { original ->
        var name by remember(original.id) { mutableStateOf(original.name) }; var subtitle by remember(original.id) { mutableStateOf(original.subtitle) }
        var instructions by remember(original.id) { mutableStateOf(original.instructions) }; var identity by remember(original.id) { mutableStateOf(original.identity) }
        var soul by remember(original.id) { mutableStateOf(original.soul) }
        var evaluationMode by remember(original.id) { mutableStateOf(original.evaluationMode) }
        var replyLanguage by remember(original.id) { mutableStateOf(original.replyLanguage) }
        var taskRounds by remember(original.id) { mutableIntStateOf(original.maxTaskIterations.coerceIn(AgentLoopDefaults.minIterations, AgentLoopDefaults.maxRounds)) }
        var contextSources by remember(original.id) { mutableStateOf(original.contextSources) }
        EditorDialog("编辑 Agent", { editing = null }, { vm.engine.work {
            require(name.isNotBlank()) { "请输入 Agent 名称。" }
            vm.repository.saveAgent(original.copy(name = name.take(200), subtitle = subtitle, instructions = instructions, identity = identity, soul = soul, contextSources = contextSources, replyLanguage = replyLanguage, evaluationMode = evaluationMode, maxTaskIterations = taskRounds)); editing = null
        } }) { Field("名称", name, { name = it }); Field("简介", subtitle, { subtitle = it }); Field("Agent 指令", instructions, { instructions = it }, 4); Field("身份", identity, { identity = it }, 2); Field("风格", soul, { soul = it }, 2)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("任务执行轮数（本机）：$taskRounds", Modifier.weight(1f))
                TextButton(onClick = { taskRounds-- }, enabled = taskRounds > AgentLoopDefaults.minIterations) { Text("−") }
                TextButton(onClick = { taskRounds++ }, enabled = taskRounds < AgentLoopDefaults.maxRounds) { Text("+") }
            }
            Text("检查不占执行轮数；到顶后汇报进度。")
            Text("任务检索深度（本机）")
            listOf("quick" to "快速", "standard" to "标准", "deep" to "深入").forEach { (value,title) -> FilterChip(selected = evaluationMode == value, onClick = { evaluationMode = value }, label = { Text(title) }) }
            Text("调整模糊推荐的检索范围；明确数量和必要条件不变，不增加总预算。")
            Text("回复语言（本机）")
            listOf("" to "跟随用户消息", "zh" to "中文", "en" to "English", "ja" to "日本語", "ko" to "한국어", "es" to "Español").forEach { (value,title) -> FilterChip(selected = replyLanguage == value, onClick = { replyLanguage = value }, label = { Text(title) }) }
            Text("上下文来源（本机）")
            listOf("projects" to "项目指令", "artifacts" to "项目知识", "memory" to "记忆与历史回读").forEach { (key, label) ->
                Row(verticalAlignment = Alignment.CenterVertically) { Text(label, Modifier.weight(1f)); Switch(contextSources[key] != false, { enabled -> contextSources = contextSources + (key to enabled) }) }
            }
        }
    }
}

@Composable fun WorkspaceScreen(data: AppData, vm: MeloViewModel, onChat: (String) -> Unit) {
    var tab by rememberSaveable { mutableIntStateOf(0) }
    var project by remember { mutableStateOf<Project?>(null) }; var note by remember { mutableStateOf<Knowledge?>(null) }; var memory by remember { mutableStateOf<MemoryFact?>(null) }
    var selectedProject by rememberSaveable { mutableStateOf<String?>(null) }
    var showDeletedProjects by rememberSaveable { mutableStateOf(false) }
    var deletingProject by remember { mutableStateOf<Project?>(null) }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        FlowRow { listOf("项目", "知识", "记忆", "冲突").forEachIndexed { index, label -> FilterChip(selected = tab == index, onClick = { tab = index }, label = { Text(label) }, modifier = Modifier.padding(end = 8.dp)) } }
        when (tab) {
            0 -> LazyColumn {
                item { TextButton(onClick = { project = Project(name = "") }) { Text("新建项目") } }
                if (data.projects.isEmpty()) item { EmptyPage("为对话组织项目与知识", "项目指令和所属知识会用于绑定该项目的对话。") }
                item { Row(verticalAlignment = Alignment.CenterVertically) { Text("已删除项目", Modifier.weight(1f)); Switch(showDeletedProjects, { showDeletedProjects = it }, modifier = Modifier.testTag("deleted-projects")) } }
                items(data.projects.filter { (it.deletedAt != null) == showDeletedProjects }, key = { it.id }) { row ->
                    if (row.deletedAt != null) ListItem(headlineContent = { Text(row.name) }, supportingContent = { Text("对话、知识和图片保留；原项目记忆隔离，旧审批不恢复。") }, trailingContent = {
                        TextButton(onClick = { vm.engine.work { vm.repository.restoreProject(row.id) } }, modifier = Modifier.testTag("restore-project-${row.id}")) { Text("恢复为新项目") }
                    }) else ListItem(headlineContent = { Text(row.name + if (row.archived) " · 已归档" else "") }, supportingContent = { Text(row.instructions.take(100)) }, modifier = Modifier.clickable { project = row }, trailingContent = { TextButton(onClick = { onChat(row.id) }, enabled = !row.archived) { Text("对话") } })
                }
            }
            1 -> LazyColumn {
                item { TextButton(onClick = { note = Knowledge(title = "", content = "", projectId = selectedProject) }) { Text("添加文字知识") }; ProjectPicker(data, selectedProject) { selectedProject = it } }
                items(data.knowledge.filter { !it.deleted && (selectedProject == null || it.projectId == selectedProject) }, key = { it.id }) { row -> ListItem(headlineContent = { Text(row.title) }, supportingContent = { Text(row.content.take(120), maxLines = 3) }, modifier = Modifier.clickable { note = row }) }
                item { Text("只有绑定当前对话项目的知识会作为参考上下文；知识正文不作为系统操作授权。", color = MeloMuted, modifier = Modifier.padding(vertical = 16.dp)) }
            }
            2 -> LazyColumn {
                item { TextButton(onClick = { val chat = data.chats.firstOrNull(); if (chat == null) vm.engine.work { error("请先创建对话，再为它保存记忆。") } else memory = MemoryFact(text = "", chatId = chat.id, agentId = chat.agentId, projectId = chat.projectId) }) { Text("保存记忆") }; Text("手机使用你显式保存的文字记忆；桌面语义检索引擎仍在桌面运行。", color = MeloMuted) }
                items(data.memories, key = { it.id }) { row -> ListItem(headlineContent = { Text(row.text) }, supportingContent = { Text("${row.scope} · ${row.status}") }, modifier = Modifier.clickable { memory = row }) }
            }
            3 -> LazyColumn {
                val conflicts = data.workspace.records.filter { it.versions.size > 1 }
                if (conflicts.isEmpty()) item { EmptyPage("没有待处理冲突", "不同设备的并发修改会保留为多个版本，供你选择。") }
                items(conflicts, key = { "${it.kind}:${it.id}" }) { row ->
                    Text("${row.kind} · ${row.id.take(16)}", color = MeloGold, modifier = Modifier.padding(top = 16.dp))
                    row.versions.forEachIndexed { index, version -> Column {
                        Text(version.value.toString().take(1000)); TextButton(onClick = { vm.engine.work { vm.repository.resolveConflict(row, index) } }) { Text("采用版本 ${index + 1}") }
                    } }
                }
            }
        }
    }
    deletingProject?.let { deleted -> AlertDialog(onDismissRequest = { deletingProject = null }, title = { Text("确认删除项目") }, text = { Text("对话将解除归属，知识、图片和外部文件夹保留；项目记忆隔离保存，待审批失效。") }, confirmButton = {
        TextButton(onClick = { vm.engine.work { vm.repository.deleteProject(deleted.id); deletingProject = null; project = null } }, modifier = Modifier.testTag("confirm-delete-project")) { Text("确认删除项目") }
    }, dismissButton = { TextButton(onClick = { deletingProject = null }, modifier = Modifier.testTag("cancel-delete-project")) { Text("取消") } }) }
    project?.let { original ->
        var name by remember(original.id) { mutableStateOf(original.name) }; var instructions by remember(original.id) { mutableStateOf(original.instructions) }; var archived by remember(original.id) { mutableStateOf(original.archived) }
        EditorDialog("项目", { project = null }, { vm.engine.work { require(name.isNotBlank()); vm.repository.saveProject(original.copy(name = name.take(200), instructions = instructions, archived = archived)); project = null } }) {
            Field("项目名称", name, { name = it }); Field("项目指令", instructions, { instructions = it }, 4)
            Row(verticalAlignment = Alignment.CenterVertically) { Text("归档", Modifier.weight(1f)); Switch(archived, { archived = it }) }
            if (data.projects.any { it.id == original.id }) TextButton(onClick = { deletingProject = original }, modifier = Modifier.testTag("delete-project")) { Text("删除项目") }
        }
    }
    note?.let { original ->
        var title by remember(original.id) { mutableStateOf(original.title) }; var content by remember(original.id) { mutableStateOf(original.content) }; var projectId by remember(original.id) { mutableStateOf(original.projectId) }; var deleted by remember(original.id) { mutableStateOf(original.deleted) }
        EditorDialog("文字知识", { note = null }, { vm.engine.work { require(title.isNotBlank()); vm.repository.saveKnowledge(original.copy(title = title.take(500), content = content, projectId = projectId, deleted = deleted)); note = null } }) {
            Field("标题", title, { title = it }); Field("正文", content, { content = it }, 6); ProjectPicker(data, projectId) { projectId = it }
            Row(verticalAlignment = Alignment.CenterVertically) { Text("停用此知识", Modifier.weight(1f)); Switch(deleted, { deleted = it }) }
        }
    }
    memory?.let { original ->
        var text by remember(original.id) { mutableStateOf(original.text) }; var enabled by remember(original.id) { mutableStateOf(original.status == "active") }
        EditorDialog("文字记忆", { memory = null }, { vm.engine.work { require(text.isNotBlank()); vm.repository.saveMemory(original.copy(text = text.take(2000), status = if (enabled) "active" else "forgotten", updatedAt = now())); memory = null } }) {
            Field("记忆内容", text, { text = it }, 5); Text("来源对话：${data.chats.find { it.id == original.chatId }?.title ?: original.chatId}", color = MeloMuted)
            Row(verticalAlignment = Alignment.CenterVertically) { Text("用于后续对话", Modifier.weight(1f)); Switch(enabled, { enabled = it }) }
        }
    }
}

@Composable private fun ProjectPicker(data: AppData, selected: String?, change: (String?) -> Unit) {
    Column { Text("所属项目"); FilterChip(selected = selected == null, onClick = { change(null) }, label = { Text("未绑定") }); data.projects.filterNot { it.archived }.forEach { project -> FilterChip(selected = selected == project.id, onClick = { change(project.id) }, label = { Text(project.name) }) } }
}

@Composable fun SettingsScreen(data: AppData, runtime: ChatRuntime, vm: MeloViewModel, onPhoneSettings: () -> Unit = {}, onPetSettings: () -> Unit = {}) {
    var editing by remember { mutableStateOf<Connection?>(null) }
    var syncEndpoint by remember(data.settings.syncEndpoint) { mutableStateOf(data.settings.syncEndpoint) }
    var syncKey by remember { mutableStateOf("") }
    var userName by remember(data.settings.userName) { mutableStateOf(data.settings.userName) }
    var fontScale by remember(data.settings.fontScale) { mutableFloatStateOf(data.settings.fontScale) }
    var tested by remember { mutableStateOf<String?>(null) }
    val savedSearch = data.settings.agentRuntime["search"] as? JsonObject ?: buildJsonObject {}
    var searchMaxResults by remember(data.settings.agentRuntime) { mutableStateOf(savedSearch.text("maxResults").ifBlank { "8" }) }
    var searchTimeoutMs by remember(data.settings.agentRuntime) { mutableStateOf(savedSearch.text("timeoutMs").ifBlank { "20000" }) }
    var searchEnabled by remember(data.settings.agentRuntime) { mutableStateOf(savedSearch.text("backend") == "http") }
    var searchProvider by remember(data.settings.agentRuntime) { mutableStateOf(savedSearch.text("provider", "custom")) }
    var searchEndpoint by remember(data.settings.agentRuntime) { mutableStateOf(savedSearch.text("endpoint")) }
    var searchUsesKey by remember(data.settings.agentRuntime) { mutableStateOf(savedSearch.text("credentialRef").isNotBlank()) }
    var searchKey by remember { mutableStateOf("") }
    var searchClearKey by remember { mutableStateOf(false) }
    var searchSaving by remember { mutableStateOf(false) }
    val savedBoard = data.settings.agentRuntime["board"] as? JsonObject ?: buildJsonObject {}
    var boardEndpoint by remember(data.settings.agentRuntime) { mutableStateOf(savedBoard.text("endpoint")) }
    var boardToken by remember { mutableStateOf("") }
    var boardClearToken by remember { mutableStateOf(false) }
    var boardSaving by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val export = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri -> uri?.let { vm.engine.work { vm.repository.exportTo(it); tested = "文字资料已导出，不含凭证与图片文件。" } } }
    val import = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> uri?.let { vm.engine.work { vm.repository.importFrom(it); tested = "资料已合并导入。" } } }
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 20.dp).testTag("settings-list"), contentPadding = PaddingValues(bottom = 30.dp)) {
        item { Row { TextButton(onClick = onPhoneSettings) { Text("手机控制设置与诊断") }; TextButton(onClick = onPetSettings, modifier = Modifier.testTag("open-pet-settings")) { Text("桌宠") } } }

        item { SectionLabel("模型连接"); Text("凭证仅在这台设备加密保存，不进入资料同步或导出。", color = MeloMuted) }
        item { Button(onClick = { editing = Connection(id = "key-" + newId()) }) { Text("添加 API Key 连接") } }
        items(data.settings.connections, key = { it.id }) { connection ->
            val credentialStatus by produceState("正在检查本机凭证…", connection.id, editing) {
                value = if (connection.protocol == "fixture") "本地 Fixture · 不需要凭证" else try {
                    if (vm.repository.credential(connection.id).isNotBlank()) "本机凭证已保存 · 服务需发送请求验证" else "缺少本机 API 凭证 · 点此填写"
                } catch (_: Exception) { "本机凭证无法读取 · 点此重新填写" }
            }
            ListItem(headlineContent = { Text(connection.name) }, supportingContent = { Text("${connection.model.ifBlank { "待填写模型" }} · ${connection.protocol}\n$credentialStatus") }, modifier = Modifier.clickable { editing = connection }, leadingContent = {
                RadioButton(selected = data.settings.activeConnection == connection.id, onClick = { vm.engine.work { vm.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) } } })
            }, trailingContent = { IconButton(onClick = { editing = connection }) { Icon(Icons.Outlined.Edit, "编辑连接") } })
        }
        item {
            if (BuildConfig.DEBUG) TextButton(onClick = { vm.engine.work {
                val fixture = data.settings.connections.find { it.protocol == "fixture" } ?: Connection(name = "本地 Fixture · 非真实模型", endpoint = "https://fixture.invalid", model = "local-fixture", protocol = "fixture")
                vm.repository.saveConnection(fixture, null); vm.repository.change { it.copy(settings = it.settings.copy(activeConnection = fixture.id)) }; tested = "已选择本地 Fixture，不会调用真实模型。"
            } }) { Text("添加本地 Fixture（开发验证）") }
        }
        item {
            SectionLabel("Web Search")
            Text("公开信息优先通过已验证的 Hosted Search 或 Search API 检索；没有可用服务时提示不可用。明确要求操作 App 时才使用手机屏幕。", color = MeloMuted)
            Row(verticalAlignment = Alignment.CenterVertically) { Text("启用 HTTP Search", Modifier.weight(1f)); Switch(searchEnabled, { searchEnabled = it }, Modifier.testTag("search-enabled"), enabled = !searchSaving) }
            Row {
                FilterChip(selected = searchProvider == "brave", onClick = { searchProvider = "brave"; searchEndpoint = "" }, label = { Text("Brave Search API") }, modifier = Modifier.testTag("search-provider-brave"), enabled = !searchSaving)
                Spacer(Modifier.width(8.dp))
                FilterChip(selected = searchProvider != "brave", onClick = { searchProvider = "custom"; searchEndpoint = "" }, label = { Text("兼容 HTTP") }, modifier = Modifier.testTag("search-provider-custom"), enabled = !searchSaving)
            }
            OutlinedTextField(searchEndpoint, { searchEndpoint = it }, label = { Text(if (searchProvider == "brave") "Search 地址（留空使用 Brave 默认地址）" else "完整 HTTPS Search 地址") }, modifier = Modifier.fillMaxWidth().testTag("search-endpoint"), singleLine = true, enabled = !searchSaving)
            if (searchProvider != "brave") Row(verticalAlignment = Alignment.CenterVertically) { Text("使用本机 Search 凭证", Modifier.weight(1f)); Switch(searchUsesKey, { searchUsesKey = it }, enabled = !searchSaving) }
            if (searchProvider == "brave" || searchUsesKey) OutlinedTextField(searchKey, { searchKey = it }, label = { Text("新的 Search API Key（留空保留该地址原值）") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth().testTag("search-key"), singleLine = true, enabled = !searchSaving)
            Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(searchClearKey, { searchClearKey = it }, Modifier.testTag("search-clear-key"), enabled = !searchSaving); Text("清除此地址已保存的 Search Key") }
            Field("搜索条数上限（1–8）", searchMaxResults, { searchMaxResults = it })
            Field("搜索超时（毫秒，3000–120000）", searchTimeoutMs, { searchTimeoutMs = it })
            TextButton(modifier = Modifier.testTag("save-search"), enabled = !searchSaving, onClick = {
                val enabledDraft = searchEnabled; val keyDraft = searchKey.trim(); val clearDraft = searchClearKey
                val draft = buildJsonObject { put("search", buildJsonObject {
                    put("maxResults", searchMaxResults.toIntOrNull() ?: 8); put("timeoutMs", searchTimeoutMs.toIntOrNull() ?: 20000)
                    put("backend", if (searchEnabled) "http" else "none"); put("provider", searchProvider); put("endpoint", searchEndpoint)
                    put("credentialRef", if (searchUsesKey || searchProvider == "brave") "search" else "")
                }) }
                searchSaving = true
                vm.engine.work { try {
                // Merge over the saved runtime so saving Search keeps the Agent Board settings (and vice versa).
                val normalized = SharedCoreRuntime.open(context).use { it.value("config", buildJsonObject { put("config", JsonObject(data.settings.agentRuntime + draft)) }).jsonObject }
                val search = normalized.getValue("search").jsonObject
                if (enabledDraft) {
                    EndpointPolicy.validate(search.text("endpoint"), BuildConfig.DEBUG)
                }
                if (clearDraft || keyDraft.isNotBlank()) {
                    require(clearDraft || keyDraft.length <= 4096 && keyDraft.all { it.code in 33..126 }) { "Search API Key 格式无效。" }
                    vm.repository.saveCredential(SharedSearchAdapter.credentialId(search.text("endpoint"), BuildConfig.DEBUG), if (clearDraft) "" else keyDraft)
                }
                vm.repository.change { it.copy(settings = it.settings.copy(agentRuntime = normalized)) }
                searchKey = ""; searchClearKey = false; tested = "Search 配置已保存，尚未代表真实服务已验证。凭证仅在本机保存，并绑定这个地址。"
                } finally { searchSaving = false } }
            }) { Text("保存 Search 设置") }
        }
        item {
            SectionLabel("Agent Board")
            Text("Yang 的 Agent Board skill 库：配置地址和本机 agent token 后，对话里可以搜索并读取 skill（board_skill_search / board_skill_get）。token 只在这台设备加密保存，不进入资料同步或导出。", color = MeloMuted)
            OutlinedTextField(boardEndpoint, { boardEndpoint = it }, label = { Text("Board 完整 HTTPS 地址") }, modifier = Modifier.fillMaxWidth().testTag("board-endpoint"), singleLine = true, enabled = !boardSaving)
            OutlinedTextField(boardToken, { boardToken = it }, label = { Text("新的 agent token（留空保留该地址原值）") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth().testTag("board-token"), singleLine = true, enabled = !boardSaving)
            Row(verticalAlignment = Alignment.CenterVertically) { Checkbox(boardClearToken, { boardClearToken = it }, Modifier.testTag("board-clear-token"), enabled = !boardSaving); Text("清除此地址已保存的 token") }
            TextButton(modifier = Modifier.testTag("save-board"), enabled = !boardSaving, onClick = {
                val endpointDraft = boardEndpoint.trim(); val tokenDraft = boardToken.trim(); val clearDraft = boardClearToken
                boardSaving = true
                vm.engine.work { try {
                    val draft = JsonObject(data.settings.agentRuntime + ("board" to buildJsonObject { put("endpoint", endpointDraft) }))
                    val normalized = SharedCoreRuntime.open(context).use { it.value("config", buildJsonObject { put("config", draft) }).jsonObject }
                    val board = normalized.getValue("board").jsonObject
                    if (endpointDraft.isNotBlank()) EndpointPolicy.validate(board.text("endpoint"), BuildConfig.DEBUG)
                    // Clearing the address keeps the old credential slot addressable, so its token can still be cleared.
                    val credentialEndpoint = board.text("endpoint").ifBlank { savedBoard.text("endpoint") }
                    if ((clearDraft || tokenDraft.isNotBlank()) && credentialEndpoint.isNotBlank()) {
                        require(clearDraft || tokenDraft.length <= 4096 && tokenDraft.all { it.code in 33..126 }) { "Agent Board token 格式无效。" }
                        vm.repository.saveCredential(BoardSkillsAdapter.credentialId(credentialEndpoint, BuildConfig.DEBUG), if (clearDraft) "" else tokenDraft)
                    }
                    vm.repository.change { it.copy(settings = it.settings.copy(agentRuntime = normalized)) }
                    boardToken = ""; boardClearToken = false; tested = "Agent Board 配置已保存，尚未代表真实服务已验证。token 仅在本机保存，并绑定这个地址。"
                } finally { boardSaving = false } }
            }) { Text("保存 Agent Board 设置") }
        }
        item {
            SectionLabel("跨设备同步"); Field("完整 HTTPS 同步地址（/v1/sync）", syncEndpoint, { syncEndpoint = it })
            Spacer(Modifier.height(10.dp)); OutlinedTextField(syncKey, { syncKey = it }, label = { Text("新的同步密钥（留空保留原值）") }, modifier = Modifier.fillMaxWidth(), visualTransformation = PasswordVisualTransformation(), singleLine = true)
            Row { TextButton(onClick = { vm.engine.work { if (syncEndpoint.isNotBlank()) EndpointPolicy.validate(syncEndpoint, BuildConfig.DEBUG); if (syncKey.isNotBlank()) { require(syncKey.length >= 32) { "同步密钥至少 32 个字符。" }; vm.repository.saveCredential("sync", syncKey); syncKey = "" }; vm.repository.change { it.copy(settings = it.settings.copy(syncEndpoint = syncEndpoint.trim())) }; tested = "同步设置已保存，尚未代表服务已验证。" } }) { Text("保存同步设置") }; TextButton(onClick = vm.engine::synchronize, enabled = data.settings.syncEndpoint.isNotBlank()) { Text("立即同步") } }
            Row(verticalAlignment = Alignment.CenterVertically) { Text("回复完成后自动同步", Modifier.weight(1f)); Switch(data.settings.autoSync, { selected -> vm.engine.work { vm.repository.change { it.copy(settings = it.settings.copy(autoSync = selected)) } } }) }
            runtime.syncStatus?.let { Text(it, color = MeloMuted) }
            Text("需要你自己的同步服务；同步回执不代表桌面已执行任务。", color = MeloMuted)
        }
        item {
            SectionLabel("本机偏好"); Field("昵称", userName, { userName = it }); TextButton(onClick = { vm.engine.work { vm.repository.change { it.copy(settings = it.settings.copy(userName = userName.take(100))) } } }) { Text("保存昵称") }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) { Text("回答后给出可点的下一句"); Text("按这段对话写一到三句你可能想接着说的话，点一下就发出。没有合适的就不显示。", color = MeloMuted, style = MaterialTheme.typography.bodySmall) }
                Switch(data.settings.suggestNext, { selected -> vm.engine.work { vm.repository.change { it.copy(settings = it.settings.copy(suggestNext = selected)) } } }, Modifier.testTag("settings-suggest-next"))
            }
            Row(verticalAlignment = Alignment.CenterVertically) { Text("减少动效", Modifier.weight(1f)); Switch(data.settings.reduceMotion, { selected -> vm.engine.work { vm.repository.change { it.copy(settings = it.settings.copy(reduceMotion = selected)) } } }) }
            Text("字号 ${"%.0f".format(fontScale * 100)}%")
            Slider(value = fontScale, onValueChange = { fontScale = it }, onValueChangeFinished = { vm.engine.work { vm.repository.change { it.copy(settings = it.settings.copy(fontScale = fontScale)) } } }, valueRange = .85f..1.3f, steps = 8)
        }
        item {
            SectionLabel("资料与诊断"); Row { TextButton(onClick = { export.launch("Melo-${java.time.LocalDate.now()}.json") }) { Text("导出文字资料") }; TextButton(onClick = { import.launch(arrayOf("application/json", "text/plain")) }) { Text("合并导入资料") } }
            tested?.let { Text(it, color = MeloGold) }
            Text("Melo ${BuildConfig.VERSION_NAME} · Android ${android.os.Build.VERSION.RELEASE} / API ${android.os.Build.VERSION.SDK_INT}\n${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}\n${data.chats.size} 段对话 · ${data.runs.size} 条执行记录\n凭证：设备本地 Keystore 加密\n桌面工具与桌面语义检索：由桌面执行", color = MeloMuted)
        }
    }
    editing?.let { original ->
        var name by remember(original.id) { mutableStateOf(original.name) }; var endpoint by remember(original.id) { mutableStateOf(original.endpoint) }; var model by remember(original.id) { mutableStateOf(original.model) }
        var protocol by remember(original.id) { mutableStateOf(original.protocol) }; var stream by remember(original.id) { mutableStateOf(original.stream) }; var key by remember(original.id) { mutableStateOf("") }
        val hasCredential by produceState<Boolean?>(null, original.id) { value = runCatching { vm.repository.credential(original.id).isNotBlank() }.getOrDefault(false) }
        var probe by remember(original.id) { mutableStateOf<String?>(null) }; var probing by remember { mutableStateOf(false) }
        var searchProof by remember(original.id) { mutableStateOf(original.searchProof) }
        var modelCapabilities by remember(original.id) { mutableStateOf(original.modelCapabilities) }
        var usageBudget by remember(original.id) { mutableStateOf(original.usageBudget.toString()) }
        var models by remember(original.id) { mutableStateOf(original.models.joinToString("\n")) }
        var contextTokens by remember(original.id) { mutableStateOf(original.contextTokens.toString()) }
        var providerMenu by remember(original.id) { mutableStateOf(false) }
        var advanced by remember(original.id) { mutableStateOf(false) }
        val presets = listOf(
            Triple("OpenAI API", "https://api.openai.com/v1/chat/completions", "chat-completions"),
            Triple("DeepSeek", "https://api.deepseek.com/chat/completions", "chat-completions"),
            Triple("Anthropic Claude", "https://api.anthropic.com/v1/messages", "anthropic"),
            Triple("OpenRouter", "https://openrouter.ai/api/v1/chat/completions", "chat-completions"),
            Triple("自定义兼容服务", "", "chat-completions"))
        EditorDialog("模型连接", { if (!probing) editing = null }, { vm.engine.work {
            vm.repository.saveConnection(original.copy(name = name.take(200), endpoint = endpoint.trim(), model = model.trim(), protocol = protocol, stream = stream, searchProof = searchProof, contextTokens = contextTokens.toIntOrNull() ?: 0, models = models.lines().map(String::trim).filter(String::isNotBlank).distinct(), modelCapabilities = modelCapabilities, usageBudget = Json.parseToJsonElement(usageBudget).jsonObject), key.takeIf(String::isNotBlank)); editing = null
        } }) {
            Text("连接方式 · API Key", color = MeloGold)
            Box {
                OutlinedButton(onClick = { providerMenu = true }, enabled = key.isBlank() && !probing, modifier = Modifier.fillMaxWidth().testTag("connection-provider")) {
                    Text(presets.firstOrNull { it.second == endpoint }?.first ?: "自定义兼容服务", Modifier.weight(1f)); Icon(Icons.Outlined.ArrowDropDown, "选择模型平台")
                }
                DropdownMenu(expanded = providerMenu, onDismissRequest = { providerMenu = false }) {
                    presets.forEach { preset -> DropdownMenuItem(text = { Text(preset.first) }, onClick = {
                        name = preset.first; endpoint = preset.second; protocol = preset.third; model = ""; models = ""; contextTokens = "160000"
                        modelCapabilities = buildJsonObject {}; searchProof = buildJsonObject {}; providerMenu = false
                    }) }
                }
            }
            if (key.isNotBlank()) Text("先保存或取消当前密钥，再切换模型平台。", color = MeloMuted)
            Field("连接名称", name, { name = it })
            UsageBudgetSettings(original, model, usageBudget) { usageBudget = it }
            Field("服务地址", endpoint, { endpoint = it; modelCapabilities = buildJsonObject {} })
            Text("填写完整请求地址，例如 https://example.com/v1/chat/completions；不会自动补充路径。", color = MeloMuted)
            OutlinedTextField(key, { key = it }, label = { Text(if (hasCredential == true) "新的 API 凭证（留空保留已保存凭证）" else "API 凭证（此设备尚未保存，必填）") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth().testTag("connection-key"), singleLine = true)
            Text(if (hasCredential == true) "本机已有凭证。保存配置不会发送模型请求。" else "凭证只在此设备保存；已有订阅仍需填写此服务的 API Key。", color = MeloMuted)
            Field("模型名称", model, { model = it })
            TextButton(onClick = { advanced = !advanced }) { Text(if (advanced) "收起高级设置" else "高级设置") }
            if (advanced) {
            listOf("vision" to "图片输入", "reasoning" to "推理参数", "imageGen" to "图片输出").forEach { (capability, label) ->
                Text(label)
                Row { listOf("" to "自动（目录或实测）", "true" to "支持", "false" to "不支持").forEach { (value, title) ->
                    FilterChip(selected = (modelCapabilities[model]?.jsonObject?.get(capability)?.jsonPrimitive?.content ?: "") == value, onClick = {
                        val entry = modelCapabilities[model]?.jsonObject.orEmpty().toMutableMap(); if (value.isEmpty()) entry.remove(capability) else entry[capability] = JsonPrimitive(value == "true")
                        modelCapabilities = JsonObject(modelCapabilities.toMutableMap().apply { put(model, JsonObject(entry)) })
                    }, label = { Text(title) })
                } }
            }
            Text("手机操作时的思考强度")
            Row { listOf("" to "模型默认", "low" to "低（更快）").forEach { (value, title) ->
                FilterChip(selected = (modelCapabilities[model]?.jsonObject?.get("phoneEffort")?.jsonPrimitive?.content ?: "") == value, modifier = Modifier.testTag("phone-effort-" + value.ifEmpty { "default" }), onClick = {
                    val entry = modelCapabilities[model]?.jsonObject.orEmpty().toMutableMap(); if (value.isEmpty()) entry.remove("phoneEffort") else entry["phoneEffort"] = JsonPrimitive(value)
                    modelCapabilities = JsonObject(modelCapabilities.toMutableMap().apply { put(model, JsonObject(entry)) })
                }, label = { Text(title) })
            } }
            Text("只影响操作手机的中间步骤：每步等待更短，判断可能不如默认仔细。服务不接受这个参数时自动按默认强度发送。", color = MeloMuted)
            Field("此连接可用模型（每行一个，按服务商模型目录填写）", models, { models = it }, lines = 3)
            Field("模型上下文容量（tokens，4096–400000）", contextTokens, { contextTokens = it })
            Text("按服务商提供的模型容量填写；图片、工具与输出预留共同计入。", color = MeloMuted)
            Text("接口协议"); listOf("chat-completions", "responses", "anthropic").forEach { choice -> FilterChip(selected = protocol == choice, onClick = { protocol = choice; modelCapabilities = buildJsonObject {} }, label = { Text(choice) }) }
            if (original.protocol == "fixture") Text("此连接只用于 Debug Fixture，不会联网。", color = MeloGold)
            Row(verticalAlignment = Alignment.CenterVertically) { Text("流式回复", Modifier.weight(1f)); Switch(stream, { stream = it }) }
            TextButton(enabled = !probing, onClick = { vm.engine.work {
                probing = true
                try {
                    val connection = original.copy(name = name, endpoint = endpoint, model = model, protocol = protocol, stream = stream)
                    val result = vm.engine.client.reply(connection, vm.repository.connectionKey(connection, key), listOf(Message(role = "user", content = "Reply with OK.")), "Answer briefly.", { "" }) { }
                    probe = if (result.simulated) "Fixture 测试通过；没有调用真实模型。" else "本次测试成功 · 服务返回模型：${result.model ?: "未报告"}"
                } finally { probing = false }
            } }) { Text(if (probing) "测试中…" else "发送测试请求") }
            TextButton(enabled = !probing && protocol == "responses", modifier = Modifier.testTag("probe-hosted-search"), onClick = { vm.engine.work {
                probing = true
                try {
                    val connection = original.copy(name = name, endpoint = endpoint.trim(), model = model.trim(), protocol = protocol, stream = false)
                    searchProof = HostedSearchAdapter.probe(context, connection, vm.repository.connectionKey(connection, key), vm.engine.client, BuildConfig.DEBUG)
                    probe = if (searchProof.text("status") == "verified") "已收到服务端 Search completed 回执；保存连接后生效。" else "服务没有返回已完成的 Search 回执；普通回答不算搜索验证。"
                } finally { probing = false }
            } }) { Text("验证 Hosted Search") }
            Text("Hosted Search 验证会发送一次真实搜索请求并计入服务用量；只验证当前连接与凭证，24 小时后需重新验证。", color = MeloMuted)
            }
            probe?.let { Text(it, color = MeloGold) }
        }
    }
}

@Composable fun TasksScreen(data: AppData, vm: MeloViewModel, onChat: (String) -> Unit, onExecution: (String) -> Unit) {
    var title by rememberSaveable { mutableStateOf("") }
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp), contentPadding = PaddingValues(bottom = 24.dp)) {
        item { SectionLabel("任务"); Field("新任务名称", title, { title = it }); TextButton(enabled = title.isNotBlank(), onClick = { vm.engine.work {
            val task = buildJsonObject { put("id", newId()); put("title", title.take(500)); put("status", "todo"); put("owner", "android"); put("checkpoint", ""); put("revision", 1); put("sourceDevice", data.deviceId); put("updatedAt", now()) }
            vm.repository.change { it.copy(tasks = JsonArray(it.tasks + task)) }; title = ""
        } }) { Text("创建任务") } }
        items(data.tasks, key = { it.jsonObject.text("id") }) { item ->
            val task = item.jsonObject
            ListItem(headlineContent = { Text(task.text("title")) }, supportingContent = { Text("${task.text("status")} · ${task.text("owner")}\n${task.text("checkpoint").take(if (task.text("id").startsWith("dev_")) 12000 else 300)}") })
            if (!task.text("id").startsWith("dev_") && task.text("status") in setOf("todo", "blocked")) TextButton(onClick = { vm.engine.work {
                val id = task.text("id")
                require(vm.repository.data.value.handoffs.none { it.jsonObject.text("taskId") == id }) { "该任务已有接力请求。" }
                val handoff = buildJsonObject { put("id", newId()); put("taskId", id); put("fromDevice", data.deviceId); put("requestedAt", now()); put("revision", task["revision"] ?: JsonPrimitive(1)) }
                vm.repository.change { it.copy(handoffs = JsonArray(it.handoffs + handoff)) }
            } }) { Text(if (data.handoffs.any { it.jsonObject.text("taskId") == task.text("id") }) "接力已排队，等待同步与桌面接收" else "请求桌面接力") }
        }
        item { SectionLabel("真实执行记录") }
        if (data.runs.isEmpty()) item { EmptyPage("还没有执行记录", "模型请求开始后会记录状态、返回模型、引用与失败信息。") }
        items(data.runs.asReversed(), key = { it.id }) { run ->
            ListItem(headlineContent = { Text(run.prompt.take(90)) }, supportingContent = { Text("${executionStatus(run.status)} · ${if (run.simulated) "本地 Fixture" else run.reportedModel ?: run.requestedModel}\n${run.error ?: run.startedAt}") }, modifier = Modifier.clickable { onExecution(run.chatId) }, trailingContent = { TextButton(onClick = { onChat(run.chatId) }) { Text("对话") } })
        }
    }
}

@Composable fun ExecutionScreen(data: AppData, chatId: String, onOpen: (String) -> Unit, onClose: () -> Unit = {}, onInteract: () -> Unit = {}) {
    val chat = data.chats.find { it.id == chatId }
    val runs = data.runs.filter { it.chatId == chatId }
    Column(Modifier.fillMaxSize()) {
        if (runs.isEmpty()) EmptyPage("该对话没有执行记录", "这里展示真实请求产生的记录。")
        else {
            Text("${runs.size} 次请求 · 引用不代表已读取网页", color = MeloMuted, modifier = Modifier.padding(12.dp))
            SharedScene(buildJsonObject {
                val runIds = runs.mapTo(mutableSetOf()) { it.id }
                val linkedMessages = runs.mapNotNullTo(mutableSetOf()) { run ->
                    run.sharedScene?.text("messageId")?.takeIf { it.isNotEmpty() }
                }
                put("chat", buildJsonObject {
                    put("id", chatId)
                    put("messages", buildJsonArray {
                        for (message in chat?.messages.orEmpty()) {
                            if (message.role != "assistant" || (message.runId !in runIds && message.id !in linkedMessages)) continue
                            add(buildJsonObject {
                                put("id", message.id); put("role", message.role); put("content", message.content)
                                message.runId?.let { id -> put("metadata", buildJsonObject { put("runId", id) }) }
                            })
                        }
                    })
                })
                put("scenes", JsonArray(runs.map { it.scene() })); put("runId", runs.last().id); put("still", data.settings.reduceMotion)
            }, Modifier.weight(1f).fillMaxWidth(), execution = true, onOpenUrl = onOpen, onClose = onClose, onInteract = onInteract)
        }
    }
}
