package com.melo.android

import android.app.UiAutomation
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*
import java.util.concurrent.TimeUnit

/** Local HTTP model + the real enabled Accessibility service, never a personal device. */
class ChatPhoneUseFlowTest {
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private lateinit var automation: UiAutomation
    private var before: AppData? = null
    private var enabledBefore = ""
    private val serviceName = "com.melo.android/com.melo.android.device.MeloAccessibilityService"
    private fun shell(command: String) = automation.executeShellCommand(command).use { android.os.ParcelFileDescriptor.AutoCloseInputStream(it).bufferedReader().use { r -> r.readText().trim() } }
    private fun waitFor(check: () -> Boolean) = waitUntil(15_000, check = check)

    @Before fun setup() {
        Assume.assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        automation = InstrumentationRegistry.getInstrumentation().getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        enabledBefore = shell("settings get secure enabled_accessibility_services").takeUnless { it == "null" }.orEmpty()
        shell("settings put secure enabled_accessibility_services " + (enabledBefore.split(':').filter(String::isNotBlank) + serviceName).distinct().joinToString(":"))
        shell("settings put secure accessibility_enabled 1")
        runBlocking {
            app.engine.initialize().join()
            withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
            withContext(Dispatchers.Main) { app.engine.dismissError(); app.deviceAgent.dismissError() }
            before = app.repository.data.value
            app.repository.change { it.copy(deviceScripts = emptyList()) }
        }
        waitFor { DeviceAccess.service != null }
        app.startActivity(Intent(app, DeviceFixtureActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        SystemClock.sleep(1000)
    }
    @After fun restore() {
        if (!::automation.isInitialized) return
        runBlocking {
            withContext(Dispatchers.Main) { app.engine.cancel(); app.deviceAgent.cancel(); app.engine.dismissError(); app.deviceAgent.dismissError() }
            withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty() || app.deviceAgent.runtime.value.running) delay(40) }
            before?.let { snapshot -> app.repository.change { snapshot } }
        }
        if (enabledBefore.isBlank()) shell("settings delete secure enabled_accessibility_services") else shell("settings put secure enabled_accessibility_services $enabledBefore")
        if (serviceName !in enabledBefore.split(':')) waitFor { DeviceAccess.service == null }
    }
    private fun call(name: String, id: String, args: JsonObject) = MockResponse().setBody(buildJsonObject {
        put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "tool_calls"); put("message", buildJsonObject {
            put("role", "assistant"); put("tool_calls", buildJsonArray { add(buildJsonObject {
                put("id", id); put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", args.toString()) })
            }) })
        }) }) })
    }.toString())
    private fun final() = MockResponse().setBody("""{"model":"captured-model","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Fixture 页面 Count 0，未查询真实餐厅。","tool_calls":null}}]}""")
    private suspend fun chat(server: MockWebServer, enabled: Boolean = true, stream: Boolean = false): String {
        val connection = Connection(name = "Chat phone local fixture", endpoint = server.url("/chat").toString(), model = "captured-model", stream = stream)
        app.repository.saveConnection(connection, "local-fixture-key")
        val agent = Agent(name = "Phone skill fixture", instructions = "captured-agent-marker")
        val project = Project(name = "Phone project fixture", instructions = "captured-project-marker")
        app.repository.saveAgent(agent); app.repository.saveProject(project)
        return app.repository.newChat(agent.id, project.id).also { id -> app.repository.editChat(id) { it.copy(connectionId = connection.id, phoneUseEnabled = enabled) } }
    }
    private suspend fun complete(id: String) { withTimeout(25_000) { while (app.engine.runtime.value.turns.containsKey(id)) delay(40) } }

    private val shellPrefs get() = app.getSharedPreferences("melo.shell", android.content.Context.MODE_PRIVATE)

    private fun assertPhoneCatalog(body: JsonObject, granted: Boolean, shell: Boolean = shellPrefs.getBoolean("enabled", false)) {
        val functions = body.getValue("tools").jsonArray.map { it.jsonObject.getValue("function").jsonObject }
        val names = functions.map { it.text("name") }
        val workflowNames = setOf("phone_workflow", "run_workflow")
        val visible = names.filter { it.startsWith("phone_") || it in workflowNames || it == "android_shell" }
        val allowed = if (shell) PhoneTools.names else PhoneTools.names - "android_shell"
        assertEquals(names.toString(), if (granted) allowed + workflowNames else emptySet(), visible.toSet())
        assertEquals(visible.toSet().size, visible.size)
        assertEquals(granted && shell, "android_shell" in names)
        assertFalse("phone_action" in names || "phone_use" in names || "android_device" in names)
        assertTrue("todo_list" in names && "calendar_list_events" in names)
        if (!granted) return
        fun params(tool: String) = functions.single { it.text("name") == tool }.getValue("parameters").jsonObject
        val intent = params("phone_intent").getValue("properties").jsonObject
        assertTrue(intent.getValue("kind").jsonObject.getValue("enum").jsonArray.contains(JsonPrimitive("browser")))
        assertEquals("string", intent.getValue("url").jsonObject.text("type"))
        val type = params("phone_type")
        assertTrue(type.getValue("properties").jsonObject.containsKey("id"))
        assertEquals(setOf("screen"), type.getValue("required").jsonArray.map { it.jsonPrimitive.content }.toSet())
        assertEquals(setOf("name", "params"), params("run_workflow").getValue("required").jsonArray.map { it.jsonPrimitive.content }.toSet())
        assertEquals(setOf("workflow_id", "revision", "parameters"), params("phone_workflow").getValue("required").jsonArray.map { it.jsonPrimitive.content }.toSet())
    }

    @Test fun shellSettingAndConversationGrantConstrainTheActualWireCatalog() = runBlocking {
        val previous = if (shellPrefs.contains("enabled")) shellPrefs.getBoolean("enabled", false) else null
        try {
            for (grant in listOf(true, false)) for (shell in listOf(false, true)) MockWebServer().use { server ->
                // Only inspect the catalog. No tool call or shell command is issued.
                assertTrue(shellPrefs.edit().putBoolean("enabled", shell).commit())
                server.dispatcher = object : Dispatcher() {
                    override fun dispatch(request: RecordedRequest): MockResponse {
                        return PhoneLoopFixture.answer("本轮没有操作设备。")
                    }
                }
                server.start()
                val id = chat(server, enabled = grant)
                withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "说明可用的帮助功能")) }
                complete(id)
                val request = withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) }!!
                assertPhoneCatalog(MeloJson.parseToJsonElement(request.body.readUtf8()).jsonObject, grant, shell)
                assertTrue(app.repository.data.value.deviceRuns.none { it.taskContext?.chatId == id })
                assertFalse(app.deviceAgent.runtime.value.running)
            }
        } finally {
            val restore = shellPrefs.edit()
            if (previous == null) restore.remove("enabled") else restore.putBoolean("enabled", previous)
            assertTrue(restore.commit())
        }
    }

    private fun device(id: String, args: JsonObject) = call("phone_action", id, args)

    @Test fun fiveSavedApiKeysUseTheGlobalOrChatAccountOnTheWire() = runBlocking {
        MockWebServer().use { server ->
            val received = java.util.concurrent.CopyOnWriteArrayList<String>()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    received += request.getHeader("Authorization").orEmpty()
                    return MockResponse().setBody("""{"model":"same-model","choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"Hello!"}}]}""")
                }
            }
            server.start()
            val accounts = (1..5).map { n -> Connection(id="key-"+newId(),name="QA "+n,endpoint=server.url("/v1/chat/completions").toString(),model="same-model",stream=false) }
            try {
                accounts.forEachIndexed { i, connection -> app.repository.saveConnection(connection,"fixture-"+(i+1)) }
                app.repository.change { it.copy(settings=it.settings.copy(activeConnection=accounts[1].id)) }
                val id = app.repository.newChat()
                suspend fun verify(expected: String) {
                    received.clear()
                    withContext(Dispatchers.Main) { assertTrue(app.engine.send(id,"Hello")) }
                    complete(id)
                    assertTrue(received.isNotEmpty()); assertTrue(received.all { it == expected })
                }
                verify("Bearer fixture-2")
                app.repository.editChat(id) { it.copy(connectionId=accounts[3].id,model="same-model",modelMode="fixed") }
                verify("Bearer fixture-4")
                assertEquals(accounts[1].id,app.repository.data.value.settings.activeConnection)
                assertTrue(runCatching { app.repository.connectionKey(accounts[3].copy(endpoint="https://different.invalid/v1"),null) }.isFailure)
            } finally { accounts.forEach { app.repository.saveCredential(it.id,"") } }
        }
    }

    @Test fun internalCalculationIsIsolatedAndReturnsToSelectedPersona() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(call("route_task","route",buildJsonObject { put("role","calculate"); put("task","Convert 20 Celsius to Fahrenheit"); put("scope", "step"); put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Isolate the source-reading context for this fixture task.") }) }))
            server.enqueue(call("calendar_list_events","denied",buildJsonObject {}))
            server.enqueue(call("calculator","actual",buildJsonObject { put("action","convert"); put("value",20); put("from","celsius"); put("to","fahrenheit") }))
            fun text(answer: String) = MockResponse().setBody(buildJsonObject {
                put("model","captured-model"); put("choices",buildJsonArray { add(buildJsonObject {
                    put("finish_reason","stop"); put("message",buildJsonObject { put("role","assistant"); put("content",answer) })
                }) })
            }.toString())
            server.enqueue(text("The calculation gives 68 F."))
            server.enqueue(text("At 20 C the equivalent is 68 F."))
            server.start()
            val id = chat(server,enabled=false)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id,"Convert the fixture forecast of 20 Celsius to Fahrenheit and explain the result.")) }
            complete(id)
            assertTrue(app.repository.data.value.chats.first { it.id == id }.messages.last().content.contains("68 F"))
            val wires = (1..5).map { Json.parseToJsonElement(server.takeRequest(5,TimeUnit.SECONDS)!!.body.readUtf8()).jsonObject }
            fun names(body: JsonObject) = body["tools"]?.jsonArray.orEmpty().map { it.jsonObject["function"]!!.jsonObject["name"]!!.jsonPrimitive.content }
            assertTrue("route_task" in names(wires.first()))
            assertEquals(listOf("calculator"),names(wires[1]))
            assertFalse(wires[1].toString().contains("captured-agent-marker"))
            assertTrue(wires[2].toString().contains("CAPABILITY_DENIED"))
            assertTrue(wires[4].toString().contains("job-1:actual") && wires[4].toString().contains("captured-agent-marker"))
            // Plan C: the task space attributes the member by its stable role and round limit.
            val scene = app.repository.data.value.runs.last { it.chatId == id }.sharedScene!!
            val member = scene["pipeline"]!!.jsonArray.map { it.jsonObject }.first { it.text("id") == "internal:1" }
            assertEquals("calculate", member.text("role"))
            assertTrue((member["limits"]?.jsonObject?.get("rounds")?.jsonPrimitive?.intOrNull ?: 0) > 0)
        }
    }

    @CoreFlow @Test fun ordinaryChatUsesOneLoopWithRealNativeReceiptsAndNoChildModel() = runBlocking {
        MockWebServer().use { server ->
            var round = 0
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val body = MeloJson.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                    val offered = body["tools"]!!.jsonArray.map { it.jsonObject["function"]!!.jsonObject.text("name") }
                    // 2026-11-14: the model is offered one tool per kind of phone step; phone_action is what the loop calls each of them.
                    assertPhoneCatalog(body, granted = true); assertFalse("phone_action" in offered); assertTrue("todo_list" in offered); assertTrue("calendar_list_events" in offered)
                    assertFalse("phone_use" in offered); assertFalse("android_device" in offered)
                    return when (++round) {
                        1 -> MockResponse().setHeader("Content-Type", "text/event-stream").setBody(
                            "data: " + """{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"observed","function":{"name":"phone_screen","arguments":"{}"}}]},"finish_reason":null}]}""" + "\n\n" +
                            "data: " + """{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}""" + "\n\ndata: [DONE]\n\n"
                        ).setBodyDelay(1, TimeUnit.SECONDS)
                        2 -> {
                            val receipt = body["messages"]!!.jsonArray.map { it.jsonObject }.last { it.text("role") == "tool" }
                            val screen = ModelScreen.parse(receipt.text("content"))
                            assertTrue(screen.toString().contains("Count 0"))
                            call("phone_finish", "finished", buildJsonObject { put("outcome", "achieved"); put("summary", "Fixture Count 0")
                                put("screen", screen.text("screen_id")); put("expected_package", "com.melo.android"); put("visible_text", "Count 0") })
                        }
                        else -> final()
                    }
                }
            }
            server.start(); val id = chat(server, stream = true)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "请查看当前测试页面")) }
            val first = withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) }!!
            assertTrue(first.body.clone().readUtf8().contains("phone_screen"))
            assertTrue(first.body.clone().readUtf8().contains("\"stream\":true"))
            app.repository.draft(id, "next-message-draft-must-survive")
            val moveError = runCatching { app.repository.editChat(id) { it.copy(projectId = null) } }.exceptionOrNull()
            assertTrue(moveError is IllegalArgumentException)
            complete(id)
            val saved = app.repository.data.value
            val run = saved.deviceRuns.single { it.taskContext?.chatId == id }
            assertEquals("achieved", run.status); assertEquals("unified", run.executionMode); assertEquals(0, run.modelRequests)
            assertEquals(listOf("observe", "finish"), run.steps.map { it.action })
            assertEquals(saved.runs.last { it.chatId == id }.id, run.parentRunId)
            assertEquals("completed", saved.runs.last { it.chatId == id }.status)
            assertTrue(saved.chats.first { it.id == id }.messages.last().content.contains("Count 0"))
            repeat(2) {
                val body = withContext(Dispatchers.IO) { server.takeRequest(5, TimeUnit.SECONDS) }!!.body.readUtf8()
                assertTrue(body.contains("captured-model")); assertTrue(body.contains("captured-agent-marker")); assertTrue(body.contains("captured-project-marker"))
                assertFalse(body.contains("local-fixture-key"))
            }
            // 2026-11-14: the finish named the app and a text the host found on the screen; the task space says so.
            assertNull(withContext(Dispatchers.IO) { server.takeRequest(1, TimeUnit.SECONDS) })
            assertEquals(3, server.requestCount); assertFalse(app.deviceAgent.runtime.value.running)
            val proof = saved.runs.last { it.chatId == id }.sharedScene!!["pipeline"]!!.jsonArray.map { it.jsonObject }.single { it.text("id") == "goal-proof" }
            assertTrue(proof.text("output"), proof.text("output").contains("宿主已对照屏幕核实"))
            assertTrue(saved.runs.last { it.chatId == id }.sharedScene!!["pipeline"]!!.jsonArray.none { it.jsonObject.text("id").startsWith("goal-check") })
            assertEquals("next-message-draft-must-survive", saved.drafts[id])
        }
    }
    @Test fun cancellingChatBeforeTheFirstNativeActionDoesNotAcquireADeviceLease() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(device("late", buildJsonObject { put("action", "observe") }).setBodyDelay(3, TimeUnit.SECONDS))
            server.start(); val id = chat(server)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "查看取消测试页面")) }
            withContext(Dispatchers.IO) { assertNotNull(server.takeRequest(5, TimeUnit.SECONDS)) }
            withContext(Dispatchers.Main) { app.engine.cancel(id) }
            complete(id)
            val saved = app.repository.data.value
            assertTrue(saved.deviceRuns.none { it.taskContext?.chatId == id })
            assertFalse(app.deviceAgent.runtime.value.running)
            assertEquals(1, saved.chats.first { it.id == id }.messages.size)
            assertEquals("cancelled", saved.runs.last { it.chatId == id }.status)
            assertEquals(1, server.requestCount)
        }
    }
    @Test fun blockedDeviceWorkReturnsToTheSameLoopForAnHonestExplanation() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(device("blocked", buildJsonObject { put("action", "finish"); put("outcome", "blocked"); put("summary", "Fixture 需要登录，未继续") }))
            server.enqueue(final()); server.start(); val id = chat(server)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "查看测试页面")) }; complete(id)
            assertEquals(2, server.requestCount)
            assertEquals("blocked", app.repository.data.value.deviceRuns.last { it.taskContext?.chatId == id }.status)
            assertFalse(app.deviceAgent.runtime.value.running)
        }
    }
    // 2026-12-26: after a search the user is asked once, on the real card, before the phone is touched.
    @CoreFlow @Test fun afterASearchTheCardIsShownOnceAndItsAnswerDecides() = runBlocking {
        for (agrees in listOf(true, false)) MockWebServer().use { server -> MockWebServer().use { backend ->
            backend.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest) = MockResponse().setHeader("Content-Type", "application/json")
                .setBody("""{"results":[{"title":"Fixture","url":"https://fixture.invalid/a","snippet":"Fixture text"}]}""") }
            server.enqueue(call("web_search", "search", buildJsonObject { put("query", "fixture") }))
            server.enqueue(device("look", buildJsonObject { put("action", "observe") }))
            if (agrees) server.enqueue(device("again", buildJsonObject { put("action", "observe"); put("detail", true) }))
            server.enqueue(final()); server.start(); backend.start()
            app.repository.change { it.copy(settings = it.settings.copy(agentRuntime = buildJsonObject { put("search", buildJsonObject { put("backend", "http"); put("endpoint", backend.url("/search").toString()) }) })) }
            val id = chat(server)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "查一下这家店，再看看手机上的页面")) }
            val pending = withTimeout(20_000) { app.deviceAgent.runtime.first { it.approval != null }.approval!! }
            assertEquals("use", pending.kind); assertEquals(1, backend.requestCount); assertEquals(2, server.requestCount)
            assertTrue("nothing is done before the answer", app.repository.data.value.deviceRuns.single { it.taskContext?.chatId == id }.steps.isEmpty())
            withContext(Dispatchers.Main) { app.deviceAgent.confirmApproval(pending.id, agrees) }
            complete(id)
            val state = app.repository.data.value; val run = state.deviceRuns.single { it.taskContext?.chatId == id }
            assertEquals(if (agrees) listOf("observe", "observe") else emptyList<String>(), run.steps.map { it.action })
            assertEquals(!agrees, state.runs.last { it.chatId == id }.sharedScene.toString().contains("user_declined"))
            assertFalse(app.deviceAgent.runtime.value.running)
        } }
    }
    @Test fun feedbackAboutNavigationNeverStartsAnotherDeviceTask() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"choices":[{"message":{"role":"assistant","content":"收到，这里应在验证导航开始后停止设备操作。"},"finish_reason":"stop"}]}""")); server.start(); val id = chat(server)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "明明已经开始了导航，你这里还在一直找")) }; complete(id)
            assertEquals(1, server.requestCount)
            assertEquals("completed", app.repository.data.value.runs.last { it.chatId == id }.status)
            assertEquals("answer", app.repository.data.value.runs.last { it.chatId == id }.sharedScene!!.getValue("completion").jsonObject.text("kind"))
            assertTrue(app.repository.data.value.deviceRuns.none { it.taskContext?.chatId == id })
        }
    }
    @Test fun disabledPhoneSkillKeepsNativeOrganizerButCannotStartDeviceSession() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(final()); server.start(); val id = chat(server, false)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "普通问答")) }; complete(id)
            val body = server.takeRequest(2, TimeUnit.SECONDS)!!.body.readUtf8()
            val names = MeloJson.parseToJsonElement(body).jsonObject.getValue("tools").jsonArray.map { it.jsonObject.getValue("function").jsonObject.text("name") }
            assertPhoneCatalog(MeloJson.parseToJsonElement(body).jsonObject, granted = false)
            assertFalse(names.contains("phone_action")); assertTrue(names.none { it in PhoneTools.names }); assertFalse(names.contains("phone_use")); assertFalse(names.contains("android_device")); assertTrue(names.contains("todo_list"))
            assertEquals(1, server.requestCount); assertTrue(app.repository.data.value.deviceRuns.none { it.taskContext?.chatId == id })
        }
    }
    @Test fun deletingChatDuringPlanningCannotStartADeviceTaskOrRestoreItsMessages() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(device("deleted", buildJsonObject { put("action", "observe") }).setBodyDelay(1, TimeUnit.SECONDS)); server.start()
            val id = chat(server)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "查看测试页面")) }
            withContext(Dispatchers.IO) { assertNotNull(server.takeRequest(5, TimeUnit.SECONDS)) }
            val snapshot = app.repository.snapshot()
            app.repository.acceptSnapshot(snapshot.copy(chats = snapshot.chats.filterNot { it.id == id }, deletedChats = snapshot.deletedChats + Deletion(id, java.time.Instant.now().plusSeconds(2).toString())))
            complete(id)
            assertTrue(app.repository.data.value.chats.none { it.id == id })
            assertTrue(app.repository.data.value.deviceRuns.none { it.taskContext?.chatId == id }); assertEquals(1, server.requestCount)
        }
    }
    @Test fun gatewayFailurePersistsItsActualCauseAndNeverStartsADeviceTask() = runBlocking {
        // Shared modelRetry allows two more attempts after a temporary 504.
        checkGatewayFailure(retryAfter = null, attempts = 3)
    }
    @Test fun gatewayAskingForTooLongAWaitIsNotRetried() = runBlocking {
        checkGatewayFailure(retryAfter = "120", attempts = 1)
    }
    private suspend fun checkGatewayFailure(retryAfter: String?, attempts: Int) {
        MockWebServer().use { server ->
            // Answer even unexpected retries so a policy regression fails on the count, not a blocked socket.
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest) = MockResponse()
                    .setResponseCode(504).setHeader("x-request-id", "gateway-fixture-1")
                    .apply { if (retryAfter != null) setHeader("Retry-After", retryAfter) }
                    .setBody("private-upstream-error-body")
            }
            server.start()
            val id = chat(server, stream = true)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "搜索 Surry Hills brunch 然后导航开车过去")) }; complete(id)
            val saved = app.repository.data.value; val run = saved.runs.last { it.chatId == id }
            assertTrue(run.error.orEmpty().contains("HTTP 504")); assertFalse(run.error.orEmpty().contains("private-upstream-error-body"))
            assertEquals("MODEL_HTTP_504", run.sharedScene!!.text("stopReason"))
            val steps = run.sharedScene!!.getValue("pipeline").jsonArray.map { it.jsonObject }
            val model = steps.single { it.text("id") == "model:1" }
            assertEquals("failed", model.text("status")); assertTrue(model.text("output").contains("MODEL_HTTP_504"))
            assertEquals(attempts, server.requestCount)
            val requests = List(attempts) { server.takeRequest(2, TimeUnit.SECONDS)!!.body.readUtf8() }
            assertTrue("only the same model request may be retried", requests.all { it == requests.first() })
            assertTrue(saved.deviceRuns.none { it.taskContext?.chatId == id })
            assertEquals(1, saved.chats.first { it.id == id }.messages.size)
        }
    }
    @Test fun followupValidationFailurePreservesHistoryCatalogAndSafeDiagnostic() = runBlocking {
        MockWebServer().use { server ->
            val previousTraceIds = java.io.File(app.filesDir, "traces").listFiles().orEmpty().map { it.name }.toSet()
            server.enqueue(MockResponse().setBody("""{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"可以，请告诉我要搜索的区域。"}}]}"""))
            server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":{"type":"invalid_request_error","code":"unsupported_parameter","param":"messages[1].content","message":"private-provider-echo local-fixture-key"}}""")); server.start()
            val id = chat(server, stream = true)
            app.repository.change { state -> state.copy(settings = state.settings.copy(agentRuntime = buildJsonObject {
                put("search", buildJsonObject { put("backend", "http"); put("endpoint", server.url("/unused-search").toString()) })
            })) }
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "你能帮我解释上一次的操作吗")) }; complete(id)
            assertEquals("completed", app.repository.data.value.runs.last { it.chatId == id }.status)
            withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, "请搜索 Surry Hills brunch")) }; complete(id)
            val saved = app.repository.data.value
            val run = saved.runs.last { it.chatId == id }
            assertEquals("MODEL_HTTP_400", run.sharedScene!!.text("stopReason"))
            assertTrue(run.error.orEmpty().contains("messages[1].content")); assertTrue(run.error.orEmpty().contains("unsupported_parameter"))
            assertFalse(run.error.orEmpty().contains("private-provider-echo")); assertFalse(run.error.orEmpty().contains("local-fixture-key"))
            assertEquals(listOf("user", "assistant", "user"), saved.chats.first { it.id == id }.messages.map { it.role })
            val requests = (1..2).map { withContext(Dispatchers.IO) { server.takeRequest(2, TimeUnit.SECONDS)!! } }
            val first = MeloJson.parseToJsonElement(requests.first().body.readUtf8()).jsonObject
            val followup = MeloJson.parseToJsonElement(requests.last().body.readUtf8()).jsonObject
            assertEquals(first["tools"], followup["tools"])
            val catalog = followup["tools"]!!.jsonArray.map { it.jsonObject["function"]!!.jsonObject.text("name") }
            // A configured search backend remains available to the lead alongside optional delegation.
            assertTrue(catalog.toString(), catalog.containsAll(listOf("route_task", "todo_list", "calendar_list_events")))
            assertPhoneCatalog(first, granted = true)
            assertPhoneCatalog(followup, granted = true)
            assertTrue("web_search" in catalog); assertTrue("fetch_url" in catalog)
            assertEquals(listOf("system", "user", "assistant", "user"), followup["messages"]!!.jsonArray.map { it.jsonObject.text("role") })
            assertTrue(saved.deviceRuns.none { it.taskContext?.chatId == id }); assertEquals(2, server.requestCount)
            val trace = java.io.File(app.filesDir, "traces").listFiles()!!.filter { it.name !in previousTraceIds }.single { directory ->
                val manifest = java.io.File(directory, "manifest.json")
                manifest.exists() && MeloJson.parseToJsonElement(manifest.readText()).jsonObject.text("runId") == run.id
            }
            val events = java.io.File(trace, "events.jsonl").readLines().map { MeloJson.parseToJsonElement(it).jsonObject }
            val ref = events.single { it.text("type") == "model.provider.receipt" }.getValue("data").jsonObject.text("contentRef")
            val receipt = MeloJson.parseToJsonElement(java.io.File(trace, ref).readText()).jsonObject
            assertEquals("messages[1].content", receipt["diagnostic"]!!.jsonObject.text("param"))
            assertTrue(receipt["diagnostic"]!!.jsonObject.text("providerMessageLocalOnly").contains("private-provider-echo"))
            assertTrue(receipt["errorBodyOmitted"]!!.jsonPrimitive.boolean)
            val captured = trace.walkTopDown().filter { it.isFile }.joinToString("\n") { it.readText() }
            assertFalse(captured.contains("local-fixture-key"))
            // The provider's detailed reason exists only in Trace, never the persisted
            // conversation/scene (which can later be sent as model context).
            assertFalse(saved.chats.first { it.id == id }.toString().contains("private-provider-echo"))
            assertFalse(run.sharedScene.toString().contains("private-provider-echo"))
        }
    }
}
