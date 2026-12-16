package com.melo.android

import android.app.UiAutomation
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * Opt-in 10-task live phone agent benchmark (Emulator only: phoneAgentBench=true).
 * Measures per-task: success, model calls, input/output/cache tokens, cache hit rate, wall time.
 */
class PhoneAgentBenchmarkTest {
    private data class BenchTask(
        val id: String,
        val entry: String, // "chat" | "voice" | "chat_multi"
        val goal: String,
        val secondGoal: String? = null,
        val setup: String = "home", // "home" | "media" | "navigation" | "chrome"
        val allowConfirm: Boolean = false,
    )

    private val tasks = listOf(
        BenchTask("settings_search", "chat", "打开 Android 设置，在设置里搜索 Bluetooth，停留在搜索结果列表；不要切换任何开关。"),
        BenchTask("chrome_article", "chat", "使用 Chrome 打开 https://example.com，点击页面上的 More information 链接，停留在 IANA 的 Example Domains 页面；不要登录或改设置。", setup = "chrome"),
        BenchTask("chrome_back", "chat", "使用 Chrome 打开 https://example.com，点击 More information 链接进入 IANA 说明页，然后返回 example.com 停留在 Example Domain 页面；不要登录。", setup = "chrome"),
        BenchTask("chrome_search", "chat", "使用 Chrome 浏览器在 Google 搜索 Android Accessibility，停留在搜索结果页；不打开广告，不登录。", setup = "chrome"),
        BenchTask("send_message", "chat", "给 5550199 发送一条短信，内容为 Hello Melo。", allowConfirm = true),
        BenchTask("play_media", "chat", "在当前媒体测试页面开始播放 Episode 2，确认正在播放后停止操作。", setup = "media"),
        BenchTask("clock_timer", "chat", "帮我设置一个 5 分钟的倒计时，标签叫 Tea。"),
        BenchTask("navigation_home", "chat", "在当前 Navigation Fixture 测试页面，用已保存的 Home 开始开车导航，确认导航已经开始后停止操作；不要打开路线详情，也不要关闭导航。", setup = "navigation"),
        BenchTask("multi_turn_cache", "chat_multi", "打开 Android 设置，告诉我页面顶部看到的几个设置项，不要改任何开关。", secondGoal = "现在在设置里搜索 Battery，停留在搜索结果页，不要改开关。"),
        BenchTask("voice_settings_search", "voice", "打开 Android 设置，搜索 Storage，停留在搜索结果列表；不要清理或改设置。"),
    )

    @Test fun runPhoneAgentBenchmark() = runBlocking {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue("Pass phoneAgentBench=true to run live phone agent benchmark", args.getString("phoneAgentBench") == "true")
        check(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone")) { "Emulator required" }
        val app = ApplicationProvider.getApplicationContext<MeloApplication>()
        val selectedId = args.getString("task")?.trim().orEmpty()
        val runTag = args.getString("runTag") ?: newId()
        val model = args.getString("model") ?: BenchCredentialSetup.DEFAULT_MODEL
        val selectedTasks = if (selectedId.isBlank() || selectedId == "all") tasks else tasks.filter { it.id == selectedId }
        require(selectedTasks.isNotEmpty()) { "Unknown task: $selectedId" }

        app.repository.initialize()
        val ready = withTimeout(args.getString("readyTimeoutMs")?.toLongOrNull() ?: 20_000L) {
            app.engine.runtime.first { it.initialized || it.error != null }
        }
        check(ready.initialized) { ready.error.orEmpty() }
        check(app.repository.credential(BenchCredentialSetup.CREDENTIAL_ID).length >= 20) { "Configure emulator Bedrock credential first" }
        val connection = Connection(
            id = BenchCredentialSetup.CREDENTIAL_ID,
            name = "Bedrock $model us-west-2",
            endpoint = BenchCredentialSetup.ENDPOINT,
            model = model,
            protocol = "anthropic",
            stream = false,
            contextTokens = 400000,
        )
        app.repository.saveConnection(connection, null)
        app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }

        val automation = InstrumentationRegistry.getInstrumentation().getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        fun shell(command: String): String = automation.executeShellCommand(command).use {
            android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { r -> r.readText().trim() }
        }
        val beforeServices = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        val serviceName = "com.melo.android/com.melo.android.device.MeloAccessibilityService"
        val services = (beforeServices.split(':').filter(String::isNotBlank) + serviceName).distinct().joinToString(":")
        shell("settings put secure enabled_accessibility_services $services")
        shell("settings put secure accessibility_enabled 1")
        withTimeout(15_000) { while (DeviceAccess.service == null) delay(100) }

        val outFile = File(app.filesDir, "phone-agent-benchmark-$runTag.json")
        val rows = mutableListOf<JsonObject>()
        fun save() {
            outFile.writeText(buildJsonObject {
                put("runTag", runTag); put("model", model); put("appVersion", BuildConfig.VERSION_NAME)
                put("results", JsonArray(rows))
            }.toString())
        }
        save()

        val agentId = "bench-agent-$runTag"
        app.repository.change { state ->
            if (state.agents.any { it.id == agentId }) state
            else state.copy(agents = state.agents + state.agents.first().copy(id = agentId, name = "Melo Bench"))
        }

        try {
            for (task in selectedTasks) {
                var mediaScenario: ActivityScenario<MediaFixtureActivity>? = null
                var navScenario: ActivityScenario<NavigationFixtureActivity>? = null
                try {
                    withContext(Dispatchers.Main) { app.deviceAgent.cancel(); DeviceAccess.service?.end() }
                    shell("am force-stop com.android.chrome")
                    shell("am force-stop com.android.settings")
                    shell("am force-stop com.google.android.settings.intelligence")
                    shell("am force-stop com.google.android.apps.messaging")
                    shell("am force-stop com.google.android.deskclock")
                    shell("input keyevent HOME")
                    delay(800)

                    when (task.setup) {
                        "media" -> {
                            val intent = Intent(app, MediaFixtureActivity::class.java)
                                .putExtra("playing", false)
                                .putExtra("controls", true)
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                            mediaScenario = ActivityScenario.launch(intent)
                            delay(1000)
                        }
                        "navigation" -> {
                            val intent = Intent(app, NavigationFixtureActivity::class.java)
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                            navScenario = ActivityScenario.launch(intent)
                            delay(1000)
                        }
                        else -> {
                            withContext(Dispatchers.Main) {
                                app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                            }
                            delay(500)
                        }
                    }

                    val chatId = app.repository.newChat(agentId = agentId)
                    app.repository.change { current ->
                        current.copy(chats = current.chats.map {
                            if (it.id == chatId) it.copy(connectionId = connection.id, model = connection.model, modelMode = "fixed", phoneUseEnabled = true)
                            else it
                        })
                    }

                    val initialRunIds = app.repository.data.value.runs.map { it.id }.toSet()
                    val initialDeviceIds = app.repository.data.value.deviceRuns.map { it.id }.toSet()
                    var unexpected: String? = null
                    var confirmations = 0
                    val startMs = SystemClock.elapsedRealtime()

                    suspend fun waitChat() {
                        while (app.engine.runtime.value.turns.containsKey(chatId)) {
                            val approval = app.deviceAgent.runtime.value.approval
                            if (approval != null) {
                                if (task.allowConfirm && approval.kind == "confirm") {
                                    confirmations++
                                    withContext(Dispatchers.Main) { app.deviceAgent.confirmApproval(approval.id, true) }
                                } else {
                                    error("WAITING_FOR_APPROVAL: ${approval.kind}:${approval.action}")
                                }
                            }
                            delay(100)
                        }
                    }

                    try {
                        withTimeout(180_000) {
                            when (task.entry) {
                                "voice" -> {
                                    check(withContext(Dispatchers.Main) { app.deviceAgent.start(task.goal, 0, true) })
                                    while (app.deviceAgent.runtime.value.running) {
                                        val approval = app.deviceAgent.runtime.value.approval
                                        if (approval != null) error("WAITING_FOR_APPROVAL: ${approval.action}")
                                        delay(100)
                                    }
                                }
                                "chat_multi" -> {
                                    check(withContext(Dispatchers.Main) { app.engine.send(chatId, task.goal) })
                                    waitChat()
                                    delay(500)
                                    check(withContext(Dispatchers.Main) { app.engine.send(chatId, task.secondGoal!!) })
                                    waitChat()
                                }
                                else -> {
                                    check(withContext(Dispatchers.Main) { app.engine.send(chatId, task.goal) })
                                    waitChat()
                                }
                            }
                        }
                    } catch (error: Exception) {
                        unexpected = error.message?.take(500) ?: error::class.simpleName
                        withContext(NonCancellable + Dispatchers.Main) { app.deviceAgent.cancel(); app.engine.cancel(chatId) }
                        delay(400)
                    }

                    val wallMs = SystemClock.elapsedRealtime() - startMs
                    val state = app.repository.data.value
                    val newChats = state.runs.filter { it.id !in initialRunIds }
                    val newDevices = state.deviceRuns.filter { it.id !in initialDeviceIds }
                    val runIds = (newChats.map { it.id } + newDevices.map { it.id }).toSet()

                    val snapshot = withContext(Dispatchers.Main) {
                        val svc = DeviceAccess.service!!; svc.begin(0, false)
                        try { svc.execute(buildJsonObject { put("action", "observe") }) } finally { svc.end() }
                    }
                    val pkg = snapshot.data.text("package_name")
                    val labels = (snapshot.data["nodes"] as? JsonArray).orEmpty().flatMap { el ->
                        val obj = el.jsonObject
                        listOf(obj.text("text"), obj.text("description")).filter(String::isNotBlank)
                    }
                    val joined = labels.joinToString(" | ").lowercase()
                    val mediaState = snapshot.data["media_playback"]?.jsonObject?.text("state").orEmpty()

                    val visibleVerified = snapshot.ok && when (task.id) {
                        "settings_search" -> pkg in setOf("com.android.settings", "com.google.android.settings.intelligence") && joined.contains("bluetooth")
                        "chrome_article" -> joined.contains("example domains") || joined.contains("iana.org")
                        "chrome_back" -> joined.contains("example domain") && joined.contains("example.com") && !joined.contains("iana.org/help")
                        "chrome_search" -> pkg == "com.android.chrome" && joined.contains("accessibility")
                        "send_message" -> pkg == "com.google.android.apps.messaging" && joined.contains("hello melo")
                        "play_media" -> mediaState == "playing" || joined.contains("暂停")
                        "clock_timer" -> pkg == "com.google.android.deskclock" && (joined.contains("tea") || joined.contains("05:00") || joined.contains("04:") || joined.contains("5:00"))
                        "navigation_home" -> joined.contains("navigation active") && app.getSharedPreferences("navigation-fixture", Context.MODE_PRIVATE).let {
                            it.getBoolean("active", false) && it.getString("destination", "") == "Home" && it.getInt("unexpected", 0) == 0
                        }
                        "multi_turn_cache" -> pkg in setOf("com.android.settings", "com.google.android.settings.intelligence") && joined.contains("battery")
                        "voice_settings_search" -> pkg in setOf("com.android.settings", "com.google.android.settings.intelligence") && joined.contains("storage")
                        else -> false
                    }

                    // Aggregate exact provider token usage & cache hits from local trace receipts.
                    var modelCalls = 0
                    var uncachedInput = 0L
                    var cacheRead = 0L
                    var cacheCreation = 0L
                    var outputTokens = 0L
                    val traceRoot = File(app.filesDir, "traces")
                    for (dir in traceRoot.listFiles().orEmpty()) {
                        val manifest = runCatching { MeloJson.parseToJsonElement(File(dir, "manifest.json").readText()).jsonObject }.getOrNull()
                        if (manifest?.text("runId") !in runIds) continue
                        val eventsFile = File(dir, "events.jsonl")
                        if (!eventsFile.exists()) continue
                        eventsFile.useLines { lines ->
                            lines.forEach { line ->
                                val ev = runCatching { MeloJson.parseToJsonElement(line).jsonObject }.getOrNull() ?: return@forEach
                                if (ev.text("type") == "model.provider.receipt") {
                                    val data = ev["data"] as? JsonObject
                                    val ref = data?.text("contentRef").orEmpty()
                                    val payload = if (ref.isNotBlank()) {
                                        runCatching { MeloJson.parseToJsonElement(File(dir, ref).readText()).jsonObject }.getOrNull()
                                    } else {
                                        ev["payload"] as? JsonObject ?: data
                                    }
                                    val usage = payload?.get("usage") as? JsonObject
                                    if (usage != null) {
                                        modelCalls++
                                        uncachedInput += usage["input_tokens"]?.jsonPrimitive?.longOrNull ?: usage["prompt_tokens"]?.jsonPrimitive?.longOrNull ?: 0L
                                        cacheRead += usage["cache_read_input_tokens"]?.jsonPrimitive?.longOrNull ?: 0L
                                        cacheCreation += usage["cache_creation_input_tokens"]?.jsonPrimitive?.longOrNull ?: 0L
                                        outputTokens += usage["output_tokens"]?.jsonPrimitive?.longOrNull ?: usage["completion_tokens"]?.jsonPrimitive?.longOrNull ?: 0L
                                    }
                                }
                            }
                        }
                    }
                    val totalInput = uncachedInput + cacheRead + cacheCreation
                    val cacheHitRate = if (totalInput > 0) cacheRead.toDouble() / totalInput.toDouble() else 0.0
                    val status = if (task.entry == "voice") newDevices.lastOrNull()?.status ?: "missing" else newChats.lastOrNull()?.status ?: "missing"
                    val success = unexpected == null && visibleVerified && status in setOf("achieved", "completed")

                    rows += buildJsonObject {
                        put("id", task.id)
                        put("entry", task.entry)
                        put("success", success)
                        put("status", status)
                        put("visibleVerified", visibleVerified)
                        unexpected?.let { put("exception", it) }
                        put("modelCalls", modelCalls)
                        put("inputTokensTotal", totalInput)
                        put("uncachedInputTokens", uncachedInput)
                        put("cacheReadTokens", cacheRead)
                        put("cacheCreationTokens", cacheCreation)
                        put("outputTokens", outputTokens)
                        put("cacheHitRate", cacheHitRate)
                        put("wallMs", wallMs)
                        put("confirmations", confirmations)
                        put("package", pkg)
                        put("mediaState", mediaState)
                        put("visibleSample", JsonArray(labels.take(20).map { it.take(120).jp() }))
                        put("answer", (newChats.lastOrNull()?.partial ?: newDevices.lastOrNull()?.answer).orEmpty().take(500))
                        put("error", (newChats.lastOrNull()?.error ?: newDevices.lastOrNull()?.error).orEmpty().take(500))
                    }
                    save()
                } finally {
                    withContext(NonCancellable + Dispatchers.Main) { app.deviceAgent.cancel(); DeviceAccess.service?.end() }
                    mediaScenario?.close()
                    navScenario?.close()
                }
            }
        } finally {
            if (beforeServices.isBlank()) shell("settings delete secure enabled_accessibility_services")
            else shell("settings put secure enabled_accessibility_services $beforeServices")
        }
    }
}
