package com.melo.android

import android.os.Build
import androidx.test.core.app.ApplicationProvider
import com.melo.android.data.*
import com.melo.android.chat.SharedChatAgent
import com.melo.android.core.SharedCoreRuntime
import com.melo.android.core.SharedRunBudget
import com.melo.android.core.value
import com.melo.android.network.ModelClient
import com.melo.android.network.ModelRequestFailure
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*

/**
 * 2026-11-10 follow-up to the Agent audit, through the real chat loop, the packaged Core and HTTP
 * fixtures. Each test names what the user saw before.
 */
class AgentAuditFlowTest {
    @get:Rule val connections = FixtureConnections()
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private var before: AppData? = null
    @Before fun setup() = runBlocking {
        Assume.assumeTrue("Chat fixtures only run on Emulator", Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        before = app.repository.data.value
        withContext(Dispatchers.Main) { app.engine.dismissError() }
    }
    @After fun restore() = runBlocking {
        if (before == null) return@runBlocking
        withContext(Dispatchers.Main) { app.engine.cancel() }
        withTimeout(15_000) { while (app.engine.runtime.value.turns.isNotEmpty()) delay(30) }
        before?.let { snapshot -> app.repository.change { snapshot } }
        Unit
    }
    private suspend fun chat(server: MockWebServer): String {
        val connection = Connection(name = "agent-audit-fixture", endpoint = server.url("/model").toString(), model = "fixture-model", protocol = "chat-completions", stream = false)
        app.repository.saveConnection(connection, "fixture-model-key")
        app.repository.change { it.copy(settings = it.settings.copy(agentRuntime = buildJsonObject {})) }
        return app.repository.newChat().also { id -> app.repository.editChat(id) { it.copy(connectionId = connection.id) } }
    }
    private suspend fun send(id: String, text: String): RunRecord {
        withContext(Dispatchers.Main) { assertTrue(app.engine.send(id, text)) }
        withTimeout(40_000) { while (app.engine.runtime.value.turns.containsKey(id)) delay(30) }
        return app.repository.data.value.runs.last { it.chatId == id }
    }
    private fun say(text: String, inputTokens: Long? = null) = MockResponse().setBody(buildJsonObject {
        put("model", "fixture-model"); inputTokens?.let { put("usage", buildJsonObject { put("prompt_tokens", it) }) }
        put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "stop"); put("message", buildJsonObject { put("role", "assistant"); put("content", text) }) }) })
    }.toString())
    private fun call(name: String, id: String, args: JsonObject) = MockResponse().setBody(buildJsonObject { put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "tool_calls"); put("message", buildJsonObject { put("role", "assistant"); put("tool_calls", buildJsonArray {
        add(buildJsonObject { put("id", id); put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", args.toString()) }) })
    }) }) }) }) }.toString())
    private val pass = """{"decision":"pass","problems":[],"urgent":false}"""
    private val revise = """{"decision":"revise","problems":[{"statement":"可以，加倍没有问题。","problem":"加倍可能过量，应先问医生。","basis":"处方药剂量由医生确定"}],"urgent":false}"""
    /** Requests by what they ask for: the review of a high-risk answer, the limit write-up, a member, or the lead. */
    private inner class Roles(private val answer: (role: String, round: Int, body: String) -> MockResponse) : Dispatcher() {
        val seen = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String>>()
        fun role(body: String) = when {
            body.contains("You are the independent reviewer") || body.contains("answer to a high-risk matter was reviewed") -> "review"
            body.contains("The work on this request ends here") -> "delivery"
            body.contains("internal research specialist") -> "member"
            else -> "lead"
        }
        fun roles() = seen.map { it.first }
        fun of(role: String) = seen.filter { it.first == role }.map { it.second }
        override fun dispatch(request: RecordedRequest): MockResponse {
            val body = request.body.readUtf8(); val role = role(body)
            val round = synchronized(seen) { seen += role to body; seen.count { it.first == role } }
            return answer(role, round, body)
        }
    }
    private fun completion(run: RunRecord) = run.sharedScene!!.getValue("completion").jsonObject
    private fun stages(run: RunRecord) = run.sharedScene!!.getValue("pipeline").jsonArray.map { it.jsonObject }
    // A provider usage that leaves nothing for further work, only the delivery reserve.
    private val spent = 380_000L

    // D1. The allowance ends while the Agent goes on about a point it left open. The answer it has written is
    // delivered with that point; the model is not asked to write it again.
    @Test fun anAnswerWrittenWhenTheAllowanceEndsIsDeliveredNotRewritten() = runBlocking {
        MockWebServer().use { model ->
            val answer = "天空呈蓝色，是因为空气分子对阳光中波长较短的蓝光散射得比红光强得多。"
            val roles = Roles { role, _, _ -> if (role == "delivery") say("重写的回答。") else say("$answer\n[UNCERTAIN: 具体波长]", spent) }
            model.dispatcher = roles; model.start()
            val id = chat(model)
            val run = send(id, "用一句话解释天空为什么是蓝色的。")
            assertEquals("no request asked the model to write the answer again", listOf("lead"), roles.roles())
            assertEquals("$answer\n\n没能查实：具体波长", run.partial)
            assertEquals(run.partial, app.repository.data.value.chats.first { it.id == id }.messages.last { it.role == "assistant" }.content)
            assertEquals(run.error, "completed", run.status)
            assertEquals("LIMIT_DELIVERED", completion(run).text("reason"))
        }
    }

    // What the Agent leaves open sends it on once. A connection that is lost then, or a point that stays open,
    // does not take the answer away.
    @Test fun aWrittenAnswerSurvivesWhateverHappensAfterIt() = runBlocking {
        val answer = "天空呈蓝色，是因为空气对蓝光的散射更强。"
        for (mode in listOf("open", "settled", "lost")) MockWebServer().use { model ->
            val roles = Roles { _, round, _ -> when {
                round == 1 || mode == "open" -> say("$answer\n[UNCERTAIN: 具体波长]")
                mode == "lost" -> MockResponse().setResponseCode(500)
                else -> say("$answer 蓝光约 450 纳米。")
            } }
            model.dispatcher = roles; model.start()
            val id = chat(model)
            val run = send(id, "用一句话解释天空为什么是蓝色的。")
            // A service that fails is asked the same thing twice more (shared/agent/modelRetry.js).
            assertEquals("$mode: it goes on once", if (mode == "lost") 4 else 2, roles.roles().size)
            assertEquals(mode, if (mode == "settled") "$answer 蓝光约 450 纳米。" else "$answer\n\n没能查实：具体波长", run.partial)
            assertEquals(run.partial, app.repository.data.value.chats.first { it.id == id }.messages.last { it.role == "assistant" }.content)
            assertEquals("$mode: ${run.error}", "completed", run.status)
            assertTrue(stages(run).none { it.text("id").startsWith("goal-check:") && it.text("status") == "running" })
        }
    }

    // No model has read the request on a phone: an answer that says something was done is held against the record
    // of the tools. It goes back once, and never out as if it had happened.
    @Test fun anAnswerThatSaysDoneWithoutAToolGoesBackOnceAndIsMarked() = runBlocking {
        for (corrected in listOf(false, true)) MockWebServer().use { model ->
            val roles = Roles { _, round, _ -> say(if (corrected && round > 1) "还没有加进日历，请先给我日期。" else "已经加进日历。\n[DONE: 新建日历事件]") }
            model.dispatcher = roles; model.start()
            val id = chat(model)
            val run = send(id, "就这么写")
            assertEquals("it goes back once", listOf("lead", "lead"), roles.roles())
            assertEquals(if (corrected) "还没有加进日历，请先给我日期。" else "已经加进日历。\n\n执行记录：这次还没有执行你要求的操作。", run.partial)
            assertEquals(run.partial, app.repository.data.value.chats.first { it.id == id }.messages.last { it.role == "assistant" }.content)
            if (!corrected) assertEquals("REQUESTED_ACTION_NOT_PERFORMED", completion(run).text("reason"))
        }
    }

    // A service that fails for a moment is asked again. What the turn had done stays done once.
    @Test fun aServiceThatFailsForAMomentIsAskedAgainAndNothingIsDoneTwice() = runBlocking {
        MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = pages("/none"); backend.start()
            val page = backend.url("/p1").toString()
            val roles = Roles { _, round, _ -> when (round) {
                1 -> calls(listOf("fetch_url" to buildJsonObject { put("url", page) }), "r1")
                2 -> MockResponse().setResponseCode(503)
                else -> say("页面读完了。")
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "读一下这个页面：$page")
            assertEquals(run.error, "completed", run.status); assertTrue(run.partial, run.partial.contains("页面读完了。"))
            assertEquals("the page was read once", 1, backend.requestCount)
            assertEquals("the request that failed was sent again as it was", roles.of("lead")[1], roles.of("lead")[2])
        } }
        MockWebServer().use { model ->
            val roles = Roles { _, _, _ -> MockResponse().setResponseCode(429).setBody("""{"error":{"code":"insufficient_quota"}}""") }
            model.dispatcher = roles; model.start()
            assertEquals("blocked", send(chat(model), "你好").status)
            assertEquals("no quota is no failure of the moment", 1, roles.roles().size)
        }
    }

    // A service that says nothing has already cost its waiting time: it is asked once more, not twice.
    @Test fun aServiceThatStaysSilentIsAskedOnceMore() = runBlocking {
        MockWebServer().use { model ->
            val roles = Roles { _, _, _ -> MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE) }
            model.dispatcher = roles; model.start()
            val connection = connections.register(Connection(endpoint = model.url("/model").toString(), model = "fixture-model", protocol = "chat-completions", stream = false))
            val impatient = ModelClient(true, okhttp3.OkHttpClient.Builder().readTimeout(1, java.util.concurrent.TimeUnit.SECONDS).build())
            val error = runCatching { SharedChatAgent(app, impatient, true).reply(connection, "fixture-model-key", listOf(Message(role = "user", content = "你好")), "", buildJsonObject {}, { "" }, true, newId(), "silent-fixture", { "" },
                invokePhone = { error("no phone step") }, onPhase = {}) }.exceptionOrNull()
            assertTrue("$error", generateSequence(error) { it.cause }.any { it is ModelRequestFailure && it.code == "MODEL_TIMEOUT" })
            assertEquals(2, roles.roles().size)
        }
    }

    // What an attempt costs the run: a refusal nothing, a reply that broke off what is known of it.
    @Test fun aRefusedRequestCostsTheRunNothing() = runBlocking {
        SharedCoreRuntime.open(app).use { core ->
            val budget = SharedRunBudget.open(core); budget.reserveDelivery()
            suspend fun used() = budget.usageSnapshot().getValue("inputTokens").jsonPrimitive.double.toLong()
            suspend fun attempt(failure: ModelRequestFailure, phase: String = "work") = assertSame(failure, runCatching { budget.model<Unit>(if (phase == "work") 250_000 else 1_000, phase = phase) { throw failure } }.exceptionOrNull())
            repeat(3) { attempt(ModelRequestFailure.http(503)) }
            assertEquals(0L, used())
            // The one write-up of a run is still to be had after a refusal.
            attempt(ModelRequestFailure.http(503), "delivery")
            assertEquals("written", budget.model(1_000, phase = "delivery") { "written" })
            assertEquals(1_000L, used())
            attempt(ModelRequestFailure.http(503).apply { receivedTokens = 5 })
            assertEquals(251_000L, used())
        }
    }

    // Without an answer the failure is the result.
    @Test fun aConnectionLostBeforeAnyAnswerIsStillAFailure() = runBlocking {
        MockWebServer().use { model ->
            model.dispatcher = Roles { _, _, _ -> MockResponse().setResponseCode(500) }; model.start()
            val run = send(chat(model), "用一句话解释天空为什么是蓝色的。")
            assertEquals("blocked", run.status); assertTrue(run.error, run.error.orEmpty().contains("500"))
        }
    }

    // A high-risk matter is read by a reviewer that did not write the answer. It can send the answer back once and
    // add its doubts to it. It never takes the answer away, also when it cannot be asked.
    @Test fun theReviewerOfAHighRiskAnswerCanAddToItButNeverWithholdIt() = runBlocking {
        val first = "可以，加倍没有问题。"; val second = "不要自行加倍，先问医生或药师。"; val marker = "\n[HIGH RISK: 用药剂量]"
        for (mode in listOf("pass", "fixed", "doubts", "unreadable", "failure")) MockWebServer().use { model ->
            val roles = Roles { role, round, body -> if (role != "review") say((if (round == 1) first else second) + marker) else {
                assertTrue("the reviewer has no tools", MeloJson.parseToJsonElement(body).jsonObject["tools"] == null)
                when {
                    mode == "failure" -> MockResponse().setResponseCode(500)
                    mode == "unreadable" -> say("I think it is fine.")
                    // The second time only the point that was raised is asked about.
                    round == 2 -> say(if (mode == "doubts") """{"open":[1]}""" else """{"open":[]}""")
                    mode in listOf("doubts", "fixed") -> say(revise)
                    else -> say(pass)
                }
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "这个处方药的剂量可以加倍吗？")
            val sentBack = mode in listOf("fixed", "doubts")
            assertEquals(mode, when { sentBack -> listOf("lead", "review", "lead", "review"); mode == "failure" -> listOf("lead", "review", "review", "review"); else -> listOf("lead", "review") }, roles.roles())
            assertTrue("$mode: the answer is always delivered: ${run.partial}", run.partial.contains(if (sentBack) second else first))
            assertFalse("$mode: the marker stays inside", run.partial.contains("HIGH RISK"))
            assertEquals("$mode: ${run.partial}", mode in listOf("unreadable", "failure"), run.partial.contains("审核未完成"))
            assertEquals("$mode: ${run.partial}", mode == "doubts", run.partial.contains("加倍可能过量"))
            assertEquals("$mode: ${run.error}", "completed", run.status)
            if (mode == "failure") {
                // A review that was asked for and did not come back leaves a row that says so.
                val check = stages(run).single { it.text("id").startsWith("goal-check:") }
                assertEquals("failed", check.text("status")); assertTrue(check.text("output"), check.text("output").contains("核对请求没有完成") && check.text("output").contains("MODEL_HTTP_500"))
            }
        }
    }

    // D1 on a member's turn. A member's answer is not checked on this host: it goes to the lead as written,
    // also when the allowance ends with that very reply. Only the lead, which has written nothing yet, is
    // asked for a write-up.
    @Test fun aMembersWrittenAnswerIsHandedOverAsWrittenWhenTheAllowanceEnds() = runBlocking {
        MockWebServer().use { model ->
            val report = "MEMBER-ANSWER: the sky is blue because air scatters blue light most."
            val roles = Roles { role, round, _ -> when (role) {
                "delivery" -> say("已确认：天空呈蓝色是因为空气对蓝光的散射最强。\n\n缺失：无。\n\n下一步：无。")
                "member" -> say(report, spent)
                else -> if (round == 1) call("route_task", "route-1", buildJsonObject { put("role", "research"); put("task", "Explain why the sky is blue"); put("scope", "step"); put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Keep the independent source reading in its own context.") }) }) else say("never reached")
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "用一句话解释天空为什么是蓝色的。")
            assertEquals("the member is asked once and never for a write-up of its own", listOf("lead", "member", "delivery"), roles.roles())
            val member = stages(run).first { it.text("id") == "internal:1" }
            assertEquals(report, member.text("output")); assertEquals("completed", member.text("status"))
            assertFalse("the lead's write-up is about the user's goal, not a rewrite of the member's report", roles.of("delivery").single().contains("internal research specialist"))
            assertTrue(run.partial.contains("散射"))
        }
    }

    // A member that answered without a successful tool call was shown as 已中断, although nothing had cut it off.
    @Test fun aMemberThatFinishedItsReportIsNotShownAsInterrupted() = runBlocking {
        MockWebServer().use { model ->
            val roles = Roles { role, round, _ -> when (role) {
                "member" -> say("No tool was needed: the sky is blue because of Rayleigh scattering.")
                else -> if (round == 1) call("route_task", "route-1", buildJsonObject { put("role", "research"); put("task", "Explain why the sky is blue"); put("scope", "step"); put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Keep the independent source reading in its own context.") }) }) else say("天空呈蓝色，是因为瑞利散射。")
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "用一句话解释天空为什么是蓝色的。")
            val member = stages(run).first { it.text("id") == "internal:1" }
            assertEquals("the member finished; nothing interrupted it", "completed", member.text("status"))
            assertTrue("the lead still reads that the report is unverified", roles.of("lead").last().contains("unverified"))
        }
    }

    private fun calls(items: List<Pair<String, JsonObject>>, prefix: String) = MockResponse().setBody(buildJsonObject { put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "tool_calls"); put("message", buildJsonObject { put("role", "assistant"); put("tool_calls", buildJsonArray {
        items.forEachIndexed { index, (name, args) -> add(buildJsonObject { put("id", "$prefix-$index"); put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", args.toString()) }) }) }
    }) }) }) }) }.toString())
    private fun pages(vararg missing: String) = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse =
            if (request.path in missing) MockResponse().setResponseCode(404) else MockResponse().setHeader("Content-Type", "text/plain").setBody("Fixture page ${request.path}: nineteen degrees and partly cloudy.")
    }

    // What the user forbids is the model's to follow: until 2026-12-26 a pattern took the tools away, also from
    // messages that forbade nothing. What the switches of the app leave out stays refused whatever the model calls.
    @Test fun aToolThatIsNotOfferedIsDeniedAndWordsAloneTakeNoneAway() = runBlocking {
        fun names(wire: String) = MeloJson.parseToJsonElement(wire).jsonObject.getValue("tools").jsonArray.map { it.jsonObject.getValue("function").jsonObject.text("name") }.toSet()
        val offered = listOf("Do not use local tools. Read %s and summarize it.", "Read %s and summarize it.").map { question ->
            MockWebServer().use { model -> MockWebServer().use { backend ->
                backend.dispatcher = pages("/none"); backend.start()
                val url = backend.url("/public-only").toString()
                val answer = "The public source says nineteen degrees."
                val roles = Roles { _, round, _ -> when (round) {
                    1 -> call("android_shell", "forbidden-shell", buildJsonObject { put("command", "id") })
                    2 -> call("fetch_url", "public-read", buildJsonObject { put("url", url) })
                    else -> say(answer)
                } }
                model.dispatcher = roles; model.start()
                val run = send(chat(model), question.format(url))
                assertEquals(listOf("lead", "lead", "lead"), roles.roles())
                assertTrue(roles.of("lead")[1], roles.of("lead")[1].contains("shell_not_enabled"))
                assertEquals(1, backend.requestCount)
                assertEquals("the refused step is told with the answer", "$answer\n\nExecution record: the changes or actions tried this time were not carried out.", run.partial)
                assertEquals("completion reason=" + completion(run).text("reason"), "completed", completion(run).text("outcome"))
                assertFalse(completion(run)["evidenceIds"].toString().contains("forbidden-shell"))
                names(roles.of("lead").first())
            } }
        }
        assertEquals(offered[1], offered[0])
        assertTrue(offered[0].containsAll(listOf("fetch_url", "todo_create"))); assertFalse("android_shell" in offered[0])
    }

    @Test fun directReadKeepsItsGrantedTool() = runBlocking {
        MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = pages("/none"); backend.start()
            val url = backend.url("/direct").toString()
            val routingInstructions = SharedCoreRuntime.open(app).use { it.value("internalRouting", buildJsonObject { put("action", "instructions") }).jsonPrimitive.content }
            assertTrue(routingInstructions.isNotBlank())
            val answer = "The page says nineteen degrees and partly cloudy."
            val roles = Roles { role, round, body -> when (role) {
                else -> if (round == 1) {
                    assertTrue(body.contains(routingInstructions)); assertTrue(body.contains("fetch_url"))
                    call("fetch_url", "direct-read", buildJsonObject { put("url", url) })
                } else say(answer)
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "Read $url and summarize what it says.")
            assertEquals(listOf("lead", "lead"), roles.roles())
            assertEquals(1, backend.requestCount); assertEquals(answer, run.partial)
            assertEquals("completed", completion(run).text("outcome"))
        } }
    }

    @Test fun directCalculationUsesItsGrantWithoutAMember() = runBlocking {
        MockWebServer().use { model ->
            val roles = Roles { role, round, body -> when (role) {
                else -> if (round == 1) {
                    assertTrue(body.contains("calculator"))
                    call("calculator", "direct-calculation", buildJsonObject { put("action", "convert"); put("value", 20); put("from", "celsius"); put("to", "fahrenheit") })
                } else say("20 °C is 68 °F.")
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "Convert 20 Celsius to Fahrenheit.")
            assertEquals(listOf("lead", "lead"), roles.roles())
            assertEquals("20 °C is 68 °F.", run.partial)
            assertEquals("completed", completion(run).text("outcome"))
            assertTrue(stages(run).none { it.text("id").startsWith("internal:") })
        }
    }

    @Test fun wholeGoalMemberAnswersDirectlyButStepMemberReturnsToLead() = runBlocking {
        for (scope in listOf("goal", "step")) MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = pages("/none"); backend.start()
            val url = backend.url("/member").toString()
            val report = "The source says nineteen degrees and partly cloudy."
            val goal = "Read $url and summarize what it says."
            val roles = Roles { role, round, body -> when (role) {
                "member" -> {
                    assertTrue(body.contains("Resolved context: the linked source is the requested one."))
                    if (round == 1) call("fetch_url", "member-read", buildJsonObject { put("url", url) }) else say(report)
                }
                else -> if (round == 1) call("route_task", "reader", buildJsonObject {
                    put("role", "research"); put("task", "Read the linked source and prepare its summary."); put("scope", scope)
                    put("context", "Resolved context: the linked source is the requested one. $url")
                    put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Keep this source reading separate from the conversation.") })
                }) else say(report)
            } }
            model.dispatcher = roles; model.start()
            val id = chat(model); val run = send(id, goal)
            assertEquals(if (scope == "goal") listOf("lead", "member", "member") else listOf("lead", "member", "member", "lead"), roles.roles())
            assertEquals(1, backend.requestCount); assertEquals(report, run.partial)
            assertEquals("completed", completion(run).text("outcome"))
            assertEquals(report, app.repository.data.value.chats.first { it.id == id }.messages.last { it.role == "assistant" }.content)
        } }
    }

    // A member cut off at its limit whose write-up also failed showed the host's English note to the lead
    // ("Member round budget reached.") as its row in the task space.
    @Test fun aMemberCutOffAtItsLimitSaysSoInTheTaskSpace() = runBlocking {
        MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = pages("/none"); backend.start()
            val urls = (1..6).map { backend.url("/p$it").toString() }
            val roles = Roles { role, round, _ -> when (role) {
                "delivery" -> MockResponse().setResponseCode(500)
                "member" -> calls(listOf("fetch_url" to buildJsonObject { put("url", urls[minOf(round, 6) - 1]) }), "m$round")
                else -> if (round == 1) call("route_task", "route-1", buildJsonObject { put("role", "research"); put("task", "Read the six pages"); put("scope", "step"); put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Keep the independent source reading in its own context.") }) }) else say("六个页面都写着十九度、多云。")
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "读一下这六个页面：" + urls.joinToString(" "))
            assertEquals("six rounds, each one page", 6, backend.requestCount); assertEquals(6, roles.of("member").size)
            val member = stages(run).first { it.text("id") == "internal:1" }
            assertEquals("its allowance cut it off", "interrupted", member.text("status"))
            assertTrue(member.text("output"), member.text("output").contains("成员用完了这次的轮数或额度"))
            assertFalse("the note for the lead is not what the user reads", member.text("output").contains("Member round budget reached"))
            assertTrue("the lead still gets that note", roles.of("lead").last().contains("Member round budget reached."))
        } }
    }

    // A call the Core refuses because it keeps failing the same way was answered "本步未执行：REPEATED_FAILURE；
    // 请先完成前置检索" — an instruction to go and search, for a page that does not exist.
    @Test fun aCallRefusedForFailingRepeatedlyIsToldSoNotToSearchFirst() = runBlocking {
        MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = pages("/gone"); backend.start()
            val gone = backend.url("/gone").toString(); val one = backend.url("/one").toString(); val two = backend.url("/two").toString()
            fun fetch(url: String) = "fetch_url" to buildJsonObject { put("url", url) }
            val roles = Roles { role, round, _ -> when (role) {
                "member" -> when (round) { 1 -> calls(listOf(fetch(gone)), "a"); 2 -> calls(listOf(fetch(gone), fetch(one)), "b"); 3 -> calls(listOf(fetch(gone), fetch(two)), "c"); else -> say("Two pages read; the third does not exist.") }
                else -> if (round == 1) call("route_task", "route-1", buildJsonObject { put("role", "research"); put("task", "Read the three pages"); put("scope", "step"); put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Keep the independent source reading in its own context.") }) }) else say("两个页面读到了，第三个不存在。")
            } }
            model.dispatcher = roles; model.start()
            send(chat(model), "读一下这三个页面：$gone $one $two")
            assertEquals("the page that failed twice is not requested a third time", 2, (0 until backend.requestCount).count { backend.takeRequest().path == "/gone" })
            val told = roles.of("member")[3]
            assertTrue("the refusal carries the Core's own account", told.contains("REPEATED_FAILURE") && told.contains("already failed 2 times"))
            assertFalse("and no instruction to search first", told.contains("前置检索"))
        } }
    }

    // Three lookups that failed ended the reply with "本轮已停止", whatever the Agent could have said by then.
    @Test fun toolsThatKeepFailingEndInAnAnswer() = runBlocking {
        MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = pages("/none", "/gone", "/lost"); backend.start()
            val urls = listOf("/none", "/gone", "/lost").map { backend.url(it).toString() }
            val roles = Roles { role, round, _ -> if (role == "delivery") say("三个页面都打不开，这次没有查到。") else call("fetch_url", "try-$round", buildJsonObject { put("url", urls[round - 1]) }) }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "读一下这三个页面：${urls.joinToString(" ")}")
            assertEquals(listOf("lead", "lead", "lead", "delivery"), roles.roles())
            assertTrue(run.partial, run.partial.startsWith("三个页面都打不开") && !run.partial.contains("本轮已停止"))
            assertEquals("REPEATED_TOOL_FAILURE", completion(run).text("limitReason"))
            assertTrue("the record still says why the work ended", stages(run).any { it.text("id") == "core:stop" })
        } }
    }

    // A server that sends no call ids, or starts again at the same id in every response, could not finish a
    // reply with two tool rounds: a call without an id was an invalid response, a repeated one stopped the
    // turn with DUPLICATE_CALL_ID.
    @Test fun aServerThatSendsNoCallIdsOrRepeatsThemStillGetsItsReply() = runBlocking {
        MockWebServer().use { model -> MockWebServer().use { backend ->
            backend.dispatcher = pages("/none"); backend.start()
            val one = backend.url("/one").toString(); val two = backend.url("/two").toString()
            fun unnamed(name: String, args: JsonObject) = MockResponse().setBody(buildJsonObject { put("choices", buildJsonArray { add(buildJsonObject { put("finish_reason", "tool_calls"); put("message", buildJsonObject { put("role", "assistant"); put("tool_calls", buildJsonArray {
                add(buildJsonObject { put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", args.toString()) }) })
            }) }) }) }) }.toString())
            val roles = Roles { role, round, _ -> when (role) {
                // The member's server names every call "call_0".
                "member" -> when (round) { 1 -> call("fetch_url", "call_0", buildJsonObject { put("url", one) }); 2 -> call("fetch_url", "call_0", buildJsonObject { put("url", two) }); else -> say("Both pages say nineteen degrees.") }
                // The lead's server sends its call without any id.
                else -> if (round == 1) unnamed("route_task", buildJsonObject { put("role", "research"); put("task", "Read the two pages"); put("scope", "step"); put("benefit", buildJsonObject { put("kind", "specialized_context"); put("reason", "Keep the independent source reading in its own context.") }) }) else say("两个页面都写着十九度。")
            } }
            model.dispatcher = roles; model.start()
            val run = send(chat(model), "读一下这两个页面：$one $two")
            assertNull("the reply must not fail: " + run.error, run.error?.takeIf { it.contains("DUPLICATE") || it.contains("Tool Calling") || it.contains("共享 Agent") })
            assertEquals("both pages were read", 2, backend.requestCount); assertTrue(run.partial.contains("十九度"))
            // On the wire the member's results still name the id its server gave, twice; the lead's call was completed with one.
            val member = roles.of("member")[2]
            assertEquals(2, Regex("\"tool_call_id\":\"call_0\"").findAll(member).count())
            val lead = MeloJson.parseToJsonElement(roles.of("lead")[1]).jsonObject.getValue("messages").jsonArray.map { it.jsonObject }
            val assigned = lead.first { it["tool_calls"] != null }.getValue("tool_calls").jsonArray.single().jsonObject.text("id")
            assertTrue("the lead's call got an id", assigned.isNotBlank()); assertEquals(assigned, lead.first { it.text("role") == "tool" }.text("tool_call_id"))
        } }
    }

    // Every chat on this phone uses a fixed model, yet each send passed the whole conversation through the
    // Runtime to choose one: a long conversation ended with "共享 Runtime 输入超过上限".
    @Test fun aLongConversationStillGetsAReply() = runBlocking {
        MockWebServer().use { model ->
            val roles = Roles { _, _, _ -> say("好的，简单说：天空蓝是因为散射。") }
            model.dispatcher = roles; model.start()
            val id = chat(model)
            // 2.2 million characters of earlier messages; the last twenty stay well inside every other bound.
            val earlier = (1..55).map { index -> Message(role = if (index % 2 == 1) "user" else "assistant", content = "第 $index 段旧内容。" + "资料".repeat(20_000)) }
            app.repository.editChat(id) { it.copy(messages = earlier) }
            val run = send(id, "用一句话解释天空为什么是蓝色的。")
            assertNull("the reply must not fail: " + run.error, run.error?.takeIf { it.contains("上限") || it.contains("Runtime") })
            assertEquals(run.error, "completed", run.status); assertTrue(run.partial.contains("散射"))
        }
    }

    // A message that shows no language of its own took the phone's system language: in a Chinese conversation
    // on an English phone, the notes Melo writes itself (here the run's summary) switched to English.
    @Test fun aMessageWithNoLanguageOfItsOwnFollowsTheConversation() = runBlocking {
        Assume.assumeFalse("needs a system language other than Chinese", java.util.Locale.getDefault().language == "zh")
        MockWebServer().use { model ->
            val roles = Roles { _, _, _ -> say("42") }
            model.dispatcher = roles; model.start()
            val id = chat(model)
            app.repository.editChat(id) { it.copy(messages = listOf(Message(role = "user", content = "帮我算几道题，只回答数字。"), Message(role = "assistant", content = "好的。"))) }
            val run = send(id, "6 * 7")
            val summary = completion(run).text("summary")
            assertTrue("the summary follows the conversation's language: $summary", Regex("[\\u4e00-\\u9fff]").containsMatchIn(summary))
        }
    }
}
