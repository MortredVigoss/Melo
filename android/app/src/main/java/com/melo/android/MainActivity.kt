package com.melo.android

import android.Manifest
import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.speech.RecognizerIntent
import android.speech.tts.TextToSpeech
import androidx.activity.ComponentActivity
import androidx.activity.compose.*
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.Saver
import androidx.compose.ui.*
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.*
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.melo.android.chat.*
import com.melo.android.camera.CameraCaptureDialog
import com.melo.android.data.*
import com.melo.android.device.*
import com.melo.android.pet.*
import com.melo.android.organizer.*
import kotlinx.coroutines.launch
import com.melo.android.ui.*
import kotlinx.coroutines.delay
import kotlinx.serialization.json.*
import java.util.Locale

class MainActivity : ComponentActivity() {
    private var chatRequest by mutableStateOf<Pair<String, Int>?>(null)
    private var pageRequest by mutableStateOf<Pair<String, Int>?>(null)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState); enableEdgeToEdge(statusBarStyle = androidx.activity.SystemBarStyle.dark(android.graphics.Color.TRANSPARENT), navigationBarStyle = androidx.activity.SystemBarStyle.dark(android.graphics.Color.TRANSPARENT))
        // A screen that is built again (rotation, a return from Recents) keeps its own place. The intent it was first opened
        // with is still there, and reading it again would jump back to that conversation. Only a request nobody acted on yet is kept.
        if (savedInstanceState != null) {
            chatRequest = savedInstanceState.getString("melo_chat_id")?.let { it to 1 }
            pageRequest = savedInstanceState.getString("melo_page")?.let { it to 1 }
        } else if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) readChatRequest(intent)
        setContent { MeloTheme { MeloApp(requestedChat = chatRequest, requestedPage = pageRequest, onChatOpened = { chatRequest = null }, onPageOpened = { pageRequest = null }) } }
    }
    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("melo_chat_id", chatRequest?.first); outState.putString("melo_page", pageRequest?.first)
    }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); readChatRequest(intent) }
    override fun onResume() {
        super.onResume()
        // The pet stays enabled across process restarts; bring it back from the foreground where starting a service is always allowed.
        (application as MeloApplication).organizer.work { (application as MeloApplication).organizer.reminders.reconcile() }
        val pet = (application as MeloApplication).petPreferences.value
        if (pet.enabled && PetOverlayService.canDraw(this) && !PetOverlayService.state.value.attached) runCatching { PetOverlayService.start(this) }
    }
    private fun readChatRequest(intent: Intent) {
        chatRequest = intent.getStringExtra("melo_chat_id")?.let { it to ((chatRequest?.second ?: 0) + 1) }
        pageRequest = intent.getStringExtra("melo_page")?.let { it to ((pageRequest?.second ?: 0) + 1) }
    }
}
class MeloViewModel(application: Application) : AndroidViewModel(application) {
    val engine = (application as MeloApplication).engine
    val repository = engine.repository
}

private enum class Page { Home, Chats, Agents, Workspace, Settings, Tasks, Device, Pet, Todo, Calendar }
private data class NavItem(val page: Page, val label: String, val icon: ImageVector)
private val navigation = listOf(NavItem(Page.Home, "总览", Icons.Outlined.Hub), NavItem(Page.Chats, "对话", Icons.AutoMirrored.Outlined.Chat), NavItem(Page.Agents, "Agent", Icons.Outlined.PersonOutline), NavItem(Page.Workspace, "项目与知识", Icons.Outlined.FolderOpen), NavItem(Page.Todo, "待办", Icons.Outlined.Checklist), NavItem(Page.Calendar, "日历", Icons.Outlined.CalendarMonth), NavItem(Page.Settings, "系统", Icons.Outlined.Tune))
private data class ChatTimelineItem(val id: String, val at: String, val message: Message? = null, val device: DeviceRun? = null, val run: RunRecord? = null)

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun MeloApp(vm: MeloViewModel = viewModel(), requestedChat: Pair<String, Int>? = null, requestedPage: Pair<String, Int>? = null, onChatOpened: () -> Unit = {}, onPageOpened: () -> Unit = {}) {
    val data by vm.repository.data.collectAsStateWithLifecycle()
    val runtime by vm.engine.runtime.collectAsStateWithLifecycle()
    val organizer = (LocalContext.current.applicationContext as MeloApplication).organizer
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val navScope = rememberCoroutineScope()
    val deviceAgent = (LocalContext.current.applicationContext as MeloApplication).deviceAgent
    val deviceRuntime by deviceAgent.runtime.collectAsStateWithLifecycle()
    var pageName by rememberSaveable { mutableStateOf(Page.Home.name) }
    val page = Page.valueOf(pageName)
    var chatId by rememberSaveable { mutableStateOf<String?>(null) }
    var showHistory by rememberSaveable { mutableStateOf(false) }
    var executionChat by rememberSaveable { mutableStateOf<String?>(null) }
    val inspectedRun = data.runs.lastOrNull { executionChat != null && it.chatId == executionChat }
    LaunchedEffect(executionChat, inspectedRun) {
        if (WarRoomPresentation.needsUser(inspectedRun)) executionChat = null
    }
    LaunchedEffect(requestedChat, runtime.initialized) {
        val target = requestedChat?.first
        if (runtime.initialized && target != null) {
            if (vm.repository.data.value.chats.any { it.id == target }) { chatId = target; pageName = Page.Chats.name; showHistory = false; executionChat = null }
            onChatOpened()
        }
    }
    LaunchedEffect(requestedPage) { when (requestedPage?.first) { "pet" -> pageName = Page.Pet.name; "todo" -> pageName = Page.Todo.name; "calendar" -> pageName = Page.Calendar.name; "device" -> pageName = Page.Device.name }; if (requestedPage != null) { executionChat = null; onPageOpened() } }
    val context = LocalContext.current
    // Opening a conversation takes back what was announced about it, whether it was opened from the notification or from
    // Melo's icon. While it is in front, the engine does not announce its replies.
    val chatOnScreen = if (!runtime.initialized) null else executionChat ?: chatId.takeIf { page == Page.Chats && !showHistory && data.chats.any { chat -> chat.id == it } }
    val devicePage = runtime.initialized && executionChat == null && page == Page.Device
    androidx.lifecycle.compose.LifecycleStartEffect(chatOnScreen, devicePage) {
        val app = context.applicationContext as MeloApplication
        app.chatOnScreen = chatOnScreen
        if (chatOnScreen != null) PhoneResult.seen(app, chatOnScreen)
        if (devicePage) PhoneResult.seen(app, null)
        onStopOrDispose { if (app.chatOnScreen == chatOnScreen) app.chatOnScreen = null }
    }
    val notifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    fun newChat(agentId: String = "main", projectId: String? = null) { vm.engine.work { chatId = vm.repository.newChat(agentId, projectId); pageName = Page.Chats.name; showHistory = false } }
    BackHandler(enabled = page != Page.Home || executionChat != null || showHistory) {
        when { executionChat != null -> executionChat = null; showHistory -> showHistory = false; page == Page.Pet -> pageName = Page.Settings.name; else -> pageName = Page.Home.name }
    }
    val keyboard = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val expanded = LocalConfiguration.current.screenWidthDp >= 600
    ModalNavigationDrawer(drawerState = drawer, gesturesEnabled = !expanded, drawerContent = {
        if (!expanded) ModalDrawerSheet(modifier = if (drawer.isClosed) Modifier.clearAndSetSemantics {} else Modifier) { Column(Modifier.verticalScroll(rememberScrollState())) { Text("Melo", Modifier.padding(20.dp), style = MaterialTheme.typography.headlineMedium)
            navigation.forEach { item -> NavigationDrawerItem(label = { Text(item.label) }, icon = { Icon(item.icon, null) }, selected = page == item.page, onClick = { pageName = item.page.name; navScope.launch { drawer.close() } }) }
        } }
    }) {
    Row(Modifier.fillMaxSize().background(MeloBackground)) {
    if (expanded) NavigationRail(containerColor = MeloBackground, modifier = Modifier.fillMaxHeight().verticalScroll(rememberScrollState())) {
        Spacer(Modifier.height(24.dp))
        navigation.forEach { item -> NavigationRailItem(selected = page == item.page, onClick = { pageName = item.page.name }, icon = { Icon(item.icon, null) }, label = { Text(item.label, maxLines = 1, overflow = TextOverflow.Ellipsis) }) }
    }
    Scaffold(modifier = Modifier.weight(1f), containerColor = MeloBackground, contentWindowInsets = WindowInsets.systemBars,
        bottomBar = { if (!keyboard && !expanded) NavigationBar(containerColor = MeloBackground) {
            navigation.filter { it.page !in setOf(Page.Todo, Page.Calendar) }.forEach { item -> NavigationBarItem(selected = page == item.page, onClick = { pageName = item.page.name }, icon = { Icon(item.icon, null) }, label = { Text(item.label, maxLines = 1, overflow = TextOverflow.Ellipsis) }) }
        } },
        topBar = { TopAppBar(title = { Text(if (executionChat != null) "任务空间" else when (page) {
            Page.Chats -> data.chats.find { it.id == chatId }?.title ?: "对话"; Page.Agents -> "Agent"; Page.Workspace -> "项目与知识"; Page.Settings -> "系统"; Page.Tasks -> "任务与执行"; Page.Device -> "手机助手"; Page.Pet -> "桌宠"; Page.Todo -> "待办"; Page.Calendar -> "日历"; else -> "Melo"
        }, maxLines = 1, overflow = TextOverflow.Ellipsis) }, colors = TopAppBarDefaults.topAppBarColors(containerColor = MeloBackground), navigationIcon = {
            IconButton(onClick = { if (executionChat != null) executionChat = null else if (page == Page.Chats) showHistory = !showHistory else pageName = if (page == Page.Pet) Page.Settings.name else Page.Home.name }) {
                Icon(if (page == Page.Chats && executionChat == null) Icons.Outlined.History else Icons.AutoMirrored.Outlined.ArrowBack, "返回或历史")
            }
        }, actions = { if (!expanded) IconButton(onClick = { navScope.launch { drawer.open() } }) { Icon(Icons.Outlined.Menu, "打开侧边栏") }; if (page == Page.Chats) { IconButton(onClick = { newChat() }) { Icon(Icons.Outlined.Add, "新对话") }; IconButton(onClick = { executionChat = chatId }) { Icon(Icons.Outlined.Hub, "任务空间") } } }) }
    ) { padding ->
        CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, LocalDensity.current.fontScale * data.settings.fontScale)) {
            Box(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding).imePadding(), contentAlignment = Alignment.TopCenter) {
            Box(Modifier.fillMaxHeight().widthIn(max = 1040.dp).fillMaxWidth()) {
                if (!runtime.initialized) Column(Modifier.align(Alignment.Center), horizontalAlignment = Alignment.CenterHorizontally) { CircularProgressIndicator(); Text("载入本机资料…") }
                else if (executionChat != null) ExecutionScreen(data, executionChat!!, onOpen = { openUrl(context, it) }, onClose = { executionChat = null })
                else when (page) {
                    Page.Todo -> TodoScreen(organizer)
                    Page.Calendar -> CalendarScreen(organizer)
                    Page.Home -> HomeScreen(data, runtime, onNewChat = { newChat() }, onPage = { pageName = it.name })
                    Page.Chats -> {
                        val selected = data.chats.find { it.id == chatId }
                        if (showHistory || selected == null) HistoryScreen(data, onSelect = { chatId = it; showHistory = false }, onNew = { newChat() }, onArchive = { id -> vm.engine.work { vm.repository.editChat(id) { it.copy(archived = !it.archived) } } }, onDelete = { id -> vm.engine.work { vm.repository.deleteChat(id); PhoneResult.seen(context, id) } })
                        else ChatScreen(selected, data, runtime, vm, onSend = { text, images, typed ->
                            if (android.os.Build.VERSION.SDK_INT >= 33) notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
                            vm.engine.send(selected.id, text, images, keepDraft = !typed)
                        }, onExecution = { executionChat = selected.id })
                    }
                    Page.Agents -> AgentsScreen(data, vm, onChat = { newChat(it) })
                    Page.Workspace -> WorkspaceScreen(data, vm, onChat = { newChat(projectId = it) })
                    Page.Settings -> SettingsScreen(data, runtime, vm, onPhoneSettings = { pageName = Page.Device.name }, onPetSettings = { pageName = Page.Pet.name })
                    Page.Device -> DeviceAgentScreen(data)
                    Page.Pet -> PetSettingsScreen(data, onChat = { chatId = it; pageName = Page.Chats.name; showHistory = false; executionChat = null })
                    Page.Tasks -> TasksScreen(data, vm, onChat = { chatId = it; pageName = Page.Chats.name }, onExecution = { executionChat = it })
                }
                runtime.error?.let { message -> AlertDialog(onDismissRequest = vm.engine::dismissError, title = { Text("未完成") }, text = { Text(message) }, confirmButton = { TextButton(onClick = vm.engine::dismissError) { Text("知道了") } }) }
                deviceRuntime.error?.let { message -> AlertDialog(onDismissRequest = deviceAgent::dismissError, title = { Text("手机助手未完成") }, text = { Text(message) }, confirmButton = { TextButton(onClick = deviceAgent::dismissError) { Text("知道了") } }) }
                deviceRuntime.approval?.takeIf { it.kind == "handoff" }?.let { pending -> AlertDialog(onDismissRequest = {}, title = { Text("这一步需要你来做") }, text = { Text("${pending.action}\n\n请在目标 App 里完成这一步，然后点「我已完成，继续」；也可以在目标 App 上点 Melo 悬浮按钮。") }, confirmButton = { TextButton(onClick = { deviceAgent.confirmApproval(pending.id, true) }) { Text("我已完成，继续") } }, dismissButton = { TextButton(onClick = { deviceAgent.confirmApproval(pending.id, false) }) { Text("停止任务") } }) }
                deviceRuntime.approval?.takeIf { it.kind == "use" }?.let { pending -> AlertDialog(onDismissRequest = { deviceAgent.confirmApproval(pending.id, false) }, title = { Text("要继续操作手机吗？") }, text = { Text("${pending.action}？这次回答只问这一次；发送、付款等步骤仍会单独确认。") }, confirmButton = { TextButton(onClick = { deviceAgent.confirmApproval(pending.id, true) }) { Text("允许") } }, dismissButton = { TextButton(onClick = { deviceAgent.confirmApproval(pending.id, false) }) { Text("拒绝") } }) }
                deviceRuntime.approval?.takeIf { it.kind !in setOf("handoff", "use") }?.let { pending -> AlertDialog(onDismissRequest = { deviceAgent.confirmApproval(pending.id, false) }, title = { Text("确认本步${pending.action}") }, text = { Text("请核对当前屏幕和你的目标。允许只用于这一步；屏幕或目标改变后需要重新观察。也可在目标 App 上使用 Melo 悬浮按钮确认。") }, confirmButton = { TextButton(onClick = { deviceAgent.confirmApproval(pending.id, true) }) { Text("允许本步") } }, dismissButton = { TextButton(onClick = { deviceAgent.confirmApproval(pending.id, false) }) { Text("拒绝并停止") } }) }
            }
            }
        }
    }
    }
}
}

@Composable private fun HomeScreen(data: AppData, runtime: ChatRuntime, onNewChat: () -> Unit, onPage: (Page) -> Unit) {
    LazyColumn(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally, contentPadding = PaddingValues(20.dp)) {
        item { Spacer(Modifier.height(20.dp)); Text("Melo", style = MaterialTheme.typography.headlineLarge, color = MeloGold); Text("想法在这里连接", color = MeloMuted) }
        item { SharedScene(buildJsonObject { put("selected", 0); put("compact", false); put("still", data.settings.reduceMotion); put("transmitting", runtime.busyChatId != null) }, Modifier.fillMaxWidth().height(300.dp), onSelect = { id -> onPage(when (id) { 1 -> Page.Chats; 4 -> Page.Agents; 2 -> Page.Workspace; 5 -> Page.Tasks; else -> Page.Settings }) }) }
        item { FilledTonalButton(onClick = onNewChat, modifier = Modifier.fillMaxWidth().widthIn(max = 500.dp)) { Icon(Icons.Outlined.Add, null); Spacer(Modifier.width(8.dp)); Text("开始新对话") }; Spacer(Modifier.height(16.dp)) }
        item { FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) { TextButton(onClick = { onPage(Page.Agents) }) { Text("Agent") }; TextButton(onClick = { onPage(Page.Workspace) }) { Text("项目与知识") }; TextButton(onClick = { onPage(Page.Tasks) }) { Text("任务空间") }; TextButton(onClick = { onPage(Page.Settings) }) { Text("系统") } } }
        item { Text("${data.chats.size} 段对话 · ${data.agents.size} 个 Agent · 保存在本机", color = MeloMuted, style = MaterialTheme.typography.bodySmall) }
        if (data.settings.connections.isEmpty()) item { TextButton(onClick = { onPage(Page.Settings) }) { Text("配置模型连接") } }
    }
}

@Composable private fun HistoryScreen(data: AppData, onSelect: (String) -> Unit, onNew: () -> Unit, onArchive: (String) -> Unit, onDelete: (String) -> Unit) {
    var query by rememberSaveable { mutableStateOf("") }
    var archived by rememberSaveable { mutableStateOf(false) }
    var deleting by remember { mutableStateOf<Conversation?>(null) }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        OutlinedTextField(query, { query = it }, label = { Text("搜索对话与正文") }, modifier = Modifier.fillMaxWidth(), singleLine = true)
        Row(verticalAlignment = Alignment.CenterVertically) { FilterChip(selected = archived, onClick = { archived = !archived }, label = { Text(if (archived) "已归档" else "当前对话") }); Spacer(Modifier.weight(1f)); TextButton(onClick = onNew) { Text("新建") } }
        val rows = data.chats.filter { it.archived == archived && (query.isBlank() || it.title.contains(query, true) || it.messages.any { m -> m.content.contains(query, true) }) }.sortedWith(compareByDescending<Conversation> { it.pinned }.thenByDescending { it.updatedAt })
        if (rows.isEmpty()) EmptyPage(if (data.chats.isEmpty()) "还没有对话" else "没有匹配的对话", "从新对话开始，或调整搜索条件。")
        LazyColumn { items(rows, key = { it.id }) { chat ->
            ListItem(headlineContent = { Text(chat.title, maxLines = 1, overflow = TextOverflow.Ellipsis) }, supportingContent = { Text(chat.messages.lastOrNull()?.content.orEmpty().take(100), maxLines = 2) }, modifier = Modifier.clickable { onSelect(chat.id) }, trailingContent = {
                Row { IconButton(onClick = { onArchive(chat.id) }) { Icon(Icons.Outlined.Archive, "归档或恢复") }; IconButton(onClick = { deleting = chat }) { Icon(Icons.Outlined.DeleteOutline, "删除对话") } }
            }); HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        } }
    }
    deleting?.let { chat -> AlertDialog(onDismissRequest = { deleting = null }, title = { Text("删除「${chat.title}」？") }, text = { Text("删除标记会参与同步，其他设备的旧副本不会恢复它。") }, confirmButton = { TextButton(onClick = { onDelete(chat.id); deleting = null }) { Text("删除") } }, dismissButton = { TextButton(onClick = { deleting = null }) { Text("保留") } }) }
}

@Composable private fun ChatScreen(chat: Conversation, data: AppData, runtime: ChatRuntime, vm: MeloViewModel, onSend: (String, List<Attachment>, typed: Boolean) -> Unit, onExecution: () -> Unit) {
    var draft by rememberSaveable(chat.id) { mutableStateOf(data.drafts[chat.id].orEmpty()) }
    val composerFocus = remember { androidx.compose.ui.focus.FocusRequester() }
    // The draft with its cursor. Text the page itself put there (an answer's number, a dictation) has the cursor at its end.
    var typed by remember(chat.id) { mutableStateOf(androidx.compose.ui.text.input.TextFieldValue()) }
    var images by rememberSaveable(chat.id, stateSaver = Saver<List<Attachment>, String>(
        save = { MeloJson.encodeToString(it) }, restore = { MeloJson.decodeFromString<List<Attachment>>(it) }
    )) { mutableStateOf<List<Attachment>>(emptyList()) }
    var options by remember { mutableStateOf(false) }
    var photoMenu by remember(chat.id) { mutableStateOf(false) }
    var camera by remember(chat.id) { mutableStateOf(false) }
    var importingPhoto by remember(chat.id) { mutableStateOf(false) }
    val draftActive = remember(chat.id) { java.util.concurrent.atomic.AtomicBoolean(true) }
    DisposableEffect(chat.id) { onDispose { draftActive.set(false) } }
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val turn = runtime.turns[chat.id]
    var handledRun by rememberSaveable(chat.id) { mutableStateOf(turn?.runId) }
    val deviceAgent = (context.applicationContext as MeloApplication).deviceAgent
    val deviceRuntime by deviceAgent.runtime.collectAsStateWithLifecycle()
    val deviceRuns = data.deviceRuns.filter { it.taskContext?.chatId == chat.id }
    val chatRuns = data.runs.filter { it.chatId == chat.id }
    val timeline = remember(chat.messages, deviceRuns, chatRuns) {
        (chat.messages.map { ChatTimelineItem("message-${it.id}", it.createdAt, message = it) } + deviceRuns.map { ChatTimelineItem("device-${it.id}", it.startedAt, device = it) } + chatRuns.map { ChatTimelineItem("run-${it.id}", it.startedAt, run = it) })
            .sortedWith(compareBy<ChatTimelineItem> { runCatching { java.time.Instant.parse(it.at) }.getOrDefault(java.time.Instant.EPOCH) }
                .thenBy { if (it.message?.role == "user") 0 else if (it.run != null) 1 else 2 })
    }
    val deviceBusy = deviceRuntime.running && deviceRuntime.chatId == chat.id
    val busy = turn != null || deviceBusy
    var scriptLibrary by remember { mutableStateOf(false) }
    val list = rememberLazyListState()
    var speech by remember { mutableStateOf<TextToSpeech?>(null) }
    DisposableEffect(context) { val instance = TextToSpeech(context) { }; speech = instance; onDispose { instance.stop(); instance.shutdown() } }
    val dictation = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == android.app.Activity.RESULT_OK) result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.let { draft = if (draft.isBlank()) it else "$draft $it" }
    }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(4)) { uris -> vm.engine.work { images = (images + uris.map { vm.repository.importImage(it) }).take(4) } }
    LaunchedEffect(chat.id, draft) { delay(350); vm.engine.work { vm.repository.draft(chat.id, draft) } }
    LaunchedEffect(turn?.runId) {
        if (turn?.runId != null && handledRun != turn.runId) {
            val submitted = chat.messages.lastOrNull { it.role == "user" }
            if (draft.trim() == submitted?.content?.trim()) draft = ""
            // A tapped answer is sent as it is: what the user has prepared below stays.
            images = images - submitted?.attachments.orEmpty().toSet(); focus.clearFocus()
        }
        handledRun = turn?.runId
    }
    // The page follows the conversation until the user moves away from its end, and again once they are back or send something.
    var following by remember(chat.id) { mutableStateOf(true) }
    LaunchedEffect(list) { list.interactionSource.interactions.collect { if (it is androidx.compose.foundation.interaction.DragInteraction.Start) following = false } }
    LaunchedEffect(list) { snapshotFlow { !list.isScrollInProgress && !list.canScrollForward }.collect { if (it) following = true } }
    LaunchedEffect(chat.messages.size) { if (chat.messages.lastOrNull()?.role == "user") following = true }
    LaunchedEffect(chat.messages.size, turn?.visibleDraft?.length, deviceRuns.lastOrNull()?.steps?.size) { if (following && list.layoutInfo.totalItemsCount > 0) list.animateScrollToItem(list.layoutInfo.totalItemsCount - 1) }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            val agent = data.agents.find { it.id == chat.agentId }
            Text(agent?.name ?: "Melo", Modifier.widthIn(max = 140.dp), color = MeloGold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val selectedConnection = data.settings.connections.find { it.id == (chat.connectionId ?: data.settings.activeConnection.takeIf { chat.portableModel == null }) }
            val modelLabel = (if (chat.modelMode == "smart") agent?.model?.takeIf(String::isNotBlank) else null) ?: chat.model?.takeIf(String::isNotBlank) ?: agent?.model?.takeIf(String::isNotBlank) ?: selectedConnection?.model?.takeIf(String::isNotBlank) ?: "未配置模型"
            TextButton(onClick = { options = true }, enabled = !busy, modifier = Modifier.weight(1f)) {
                Text(listOfNotNull(selectedConnection?.name, modelLabel).joinToString(" · "), color = MeloMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            IconButton(onClick = { scriptLibrary = true }, enabled = !busy, modifier = Modifier.testTag("chat-cache-open")) { Icon(Icons.Outlined.History, "操作缓存") }
            IconButton(onClick = { options = true }, enabled = !busy) { Icon(Icons.Outlined.Tune, "对话设置") }
        }
        val open = chat.messages.lastOrNull()?.takeIf { !busy && it.role == "assistant" && it.choices != null && (it.question != null || data.settings.suggestNext) }
        LazyColumn(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 16.dp).testTag("chat-timeline"), state = list, verticalArrangement = Arrangement.spacedBy(14.dp), contentPadding = PaddingValues(vertical = 12.dp)) {
            if (chat.messages.isEmpty() && deviceRuns.isEmpty()) item { EmptyPage("开始这段对话", "消息与草稿保存在这台设备；模型服务需要网络。") }
            items(timeline, key = { it.id }) { row ->
                val deviceRun = row.device
                if (row.run != null) ExecutionCard(row.run, phase = if (turn?.runId == row.run.id) turn.phase else "", onDetails = onExecution)
                else if (deviceRun != null) DeviceTaskCard(deviceRun, active = deviceRuntime.running && deviceRuntime.runId == deviceRun.id, phase = deviceRuntime.phase, onCancel = deviceAgent::cancel)
                else {
                val message = row.message!!
                Column(Modifier.fillMaxWidth(), horizontalAlignment = if (message.role == "user") Alignment.End else Alignment.Start) {
                    Text(if (message.role == "user") "你" else agentName(data, chat), color = MeloMuted, style = MaterialTheme.typography.labelSmall)
                    Surface(color = if (message.role == "user") MeloGold.copy(alpha = .10f) else MeloSurface, shape = RoundedCornerShape(16.dp), modifier = Modifier.widthIn(max = 760.dp)) {
                        Column(Modifier.padding(14.dp)) { SelectionContainer { if (message.role == "assistant") ReplyContent(message.content) else Text(message.content, style = MaterialTheme.typography.bodyLarge) }; if (message.attachments.isNotEmpty()) Text("${message.attachments.size} 张参考图片", color = MeloGold) }
                    }
                    // Right below what the answer says; what can be done with it follows.
                    if (message.id == open?.id) MessageChoices(message, reveal = { following },
                        onExtend = { label, labels -> draft = draftWithOption(draft, label, labels); composerFocus.requestFocus() }) { onSend(it, emptyList(), false) }
                    if (message.role == "assistant") Row {
                        TextButton(onClick = { speech?.language = Locale.getDefault(); speech?.speak(message.content, TextToSpeech.QUEUE_FLUSH, null, message.id) }) { Text("朗读") }
                        TextButton(onClick = { context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, message.content), "分享回复")) }) { Text("分享") }
                        if (message.runId != null) TextButton(onClick = onExecution) { Text("执行记录") }
                    }
                }
                }
            }
            if (turn != null) item { Column { if (turn.visibleDraft.isNotBlank()) ReplyContent(turn.visibleDraft); Text(if (turn.phase.isBlank()) "生成中 · 尚未保存为完整回复" else turn.phase, color = MeloMuted, style = MaterialTheme.typography.labelSmall) } }
            // The question is unanswered when the last message is the user's and the chat's last run has ended,
            // whatever it ended as. A failed model request ends as "blocked" or "partial" (its receipt), which
            // the old filter skipped: no retry was offered, or an older cancelled run's text was shown instead.
            val failed = data.runs.lastOrNull { it.chatId == chat.id }?.takeIf { it.status != "running" }
            if (!busy && failed != null && chat.messages.lastOrNull()?.role == "user") item {
                Column { Text(failed.error ?: "上次请求未完成。", color = MaterialTheme.colorScheme.error); if (failed.partial.isNotBlank()) Text(failed.partial, color = MeloMuted); TextButton(onClick = { vm.engine.send(chat.id, "", retry = true) }) { Text("重试这次提问") } }
            }
        }
        if (images.isNotEmpty()) Row(Modifier.padding(horizontal = 12.dp)) { Text("已选 ${images.size} 张图片", color = MeloGold); TextButton(onClick = { images = emptyList() }) { Text("移除") } }
        Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.Bottom) {
            Box {
                IconButton(onClick = { photoMenu = true }, enabled = !busy && !importingPhoto) { Icon(Icons.Outlined.AddPhotoAlternate, "添加图片") }
                DropdownMenu(expanded = photoMenu, onDismissRequest = { photoMenu = false }) {
                    DropdownMenuItem(text = { Text("拍照") }, enabled = images.size < 4, onClick = { photoMenu = false; camera = true })
                    DropdownMenuItem(text = { Text("从相册选择") }, onClick = { photoMenu = false; photos.launch(androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) })
                }
            }
            OutlinedTextField(if (typed.text == draft) typed else androidx.compose.ui.text.input.TextFieldValue(draft, androidx.compose.ui.text.TextRange(draft.length)),
                { typed = it; draft = it.text }, placeholder = { Text("输入消息…") }, modifier = Modifier.weight(1f).focusRequester(composerFocus).testTag("composer"), maxLines = 6, shape = RoundedCornerShape(20.dp))
            IconButton(onClick = { try { dictation.launch(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM).putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)) } catch (_: Exception) { vm.engine.work { error("此设备没有可用的系统语音输入服务，可使用键盘麦克风。") } } }, enabled = !busy) { Icon(Icons.Outlined.MicNone, "语音输入") }
            IconButton(onClick = {
                when {
                    deviceBusy -> { vm.engine.cancel(chat.id); deviceAgent.cancel() }
                    turn != null -> vm.engine.cancel(chat.id)
                    else -> onSend(draft, images, true)
                }
            }, enabled = !importingPhoto && (busy || draft.isNotBlank() || images.isNotEmpty())) { Icon(if (busy) Icons.Outlined.StopCircle else Icons.AutoMirrored.Outlined.Send, if (busy) "停止生成" else "发送", tint = MeloGold) }
        }
    }
    if (options) ChatOptions(chat, data, vm) { options = false }
    if (camera) CameraCaptureDialog(onDismiss = { camera = false }, onConfirm = { file ->
        camera = false; importingPhoto = true
        vm.engine.work {
            try {
                val attachment = vm.repository.importCameraPhoto(file)
                if (draftActive.get() && images.size < 4) images = images + attachment
                else vm.repository.discardUnattachedCameraPhoto(attachment)
            } finally { file.delete(); importingPhoto = false }
        }
    })
    if (scriptLibrary) DeviceScriptLibrary(data, deviceAgent, { scriptLibrary = false }) { script, values ->
        deviceAgent.start(script.goalTemplate, 0, true, chatId = chat.id, scriptId = script.id, parameters = values)
    }
}

private fun agentName(data: AppData, chat: Conversation) = data.agents.find { it.id == chat.agentId }?.name ?: "Melo"
@Composable fun EmptyPage(title: String, detail: String) { Column(Modifier.fillMaxWidth().padding(vertical = 36.dp), horizontalAlignment = Alignment.CenterHorizontally) { Text(title, style = MaterialTheme.typography.titleMedium); Spacer(Modifier.height(8.dp)); Text(detail, color = MeloMuted, modifier = Modifier.padding(horizontal = 12.dp)) } }
fun openUrl(context: android.content.Context, url: String) {
    val uri = Uri.parse(url)
    if (uri.scheme in setOf("https", "http") && uri.userInfo == null) runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, uri)) }
}
