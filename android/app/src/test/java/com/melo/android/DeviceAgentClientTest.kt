package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import com.melo.android.network.ModelRequestFailure
import com.melo.android.network.SharedSearchAdapter
import com.melo.android.network.ProviderErrorDiagnostic
import com.melo.android.chat.ChatPhoneUse
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.TimeUnit

class DeviceAgentClientTest {
    @Test fun mediaLinkActionsNeedAConcreteHttpsUrlAndNeverCompileAsAnAppLaunchCache() {
        val url = "https://www.bilibili.com/video/BV13U4y1s7zE/"
        DeviceTools.validate(buildJsonObject { put("action", "open_link"); put("url", url) })
        for (bad in listOf("", "bilibili://video/1", "https://" + "x".repeat(2048))) assertTrue(runCatching {
            DeviceTools.validate(buildJsonObject { put("action", "open_link"); put("url", bad) })
        }.isFailure)
        val recorder = ScriptRecorder("Open sourced media")
        recorder.record(buildJsonObject { put("action", "open_link"); put("url", url) }, DeviceToolResult(buildJsonObject {
            put("ok", true); put("package_name", "tv.danmaku.bili"); put("screen_id", "fixture")
        }))
        assertTrue(recorder.unsupported.isNotBlank()); assertNull(recorder.compile("fixture", "run"))
    }
    @Test fun everyAnthropicStepMarksItsStablePrefixAndItsEndForTheCacheAndNeverTheKeptHistory() {
        val connection = Connection(endpoint = "https://api.anthropic.com/v1/messages", model = "fixture", protocol = "anthropic")
        fun marked(value: JsonElement): Int = when (value) { is JsonObject -> (if ("cache_control" in value) 1 else 0) + value.values.sumOf(::marked); is JsonArray -> value.sumOf(::marked); else -> 0 }
        val history = DeviceAgentClient.initial("anthropic", "打开设置")
        val call = DeviceCall("call-1", "phone_screen", buildJsonObject {})
        history += buildJsonObject { put("role", "assistant"); put("content", buildJsonArray { add(buildJsonObject { put("type", "tool_use"); put("id", "call-1"); put("name", "phone_screen"); put("input", buildJsonObject {}) }) }) }
        // Several steps on: the request still carries three breakpoints, the last on the newest result.
        repeat(6) { step ->
            DeviceAgentClient.appendResult(history, "anthropic", call, DeviceToolResult(buildJsonObject { put("ok", true); put("action", "observe"); put("screen_id", "s$step"); put("outline", "[1] \"Row $step\"") }))
            val kept = history.toString()
            val body = DeviceAgentClient.payload(connection, history, "persona", chatTools = true, toolSpecs = PhoneTools.specs)
            assertEquals(3, marked(body))
            assertEquals(JsonPrimitive("ephemeral"), body["system"]!!.jsonArray.single().jsonObject["cache_control"]!!.jsonObject["type"])
            assertEquals("persona", body["system"]!!.jsonArray.single().jsonObject.text("text"))
            val tools = body["tools"]!!.jsonArray
            assertTrue("cache_control" in tools.last().jsonObject); assertEquals(1, marked(tools))
            val last = body["messages"]!!.jsonArray.last().jsonObject["content"]!!.jsonArray.last().jsonObject
            assertEquals("tool_result", last.text("type")); assertTrue(last.text("content").contains("s$step")); assertTrue("cache_control" in last)
            assertEquals(kept, history.toString()); assertEquals(0, marked(JsonArray(history)))
        }
        // A plain first message is sent as one text block that carries the breakpoint; nothing empty is ever marked.
        val first = DeviceAgentClient.payload(connection, DeviceAgentClient.initial("anthropic", "你好"), "persona", chatTools = true, toolSpecs = emptyList())
        assertEquals("你好", first["messages"]!!.jsonArray.single().jsonObject["content"]!!.jsonArray.single().jsonObject.text("text")); assertEquals(2, marked(first)); assertNull(first["tools"])
        assertEquals(0, marked(DeviceAgentClient.payload(connection, DeviceAgentClient.initial("anthropic", ""), "", chatTools = true, toolSpecs = emptyList())))
        val thinking = listOf(buildJsonObject { put("role", "assistant"); put("content", buildJsonArray { add(buildJsonObject { put("type", "thinking"); put("thinking", "…"); put("signature", "sig") }) }) })
        assertEquals(thinking, DeviceAgentClient.cachedTail(thinking))
    }
    @Test fun dynamicInstructionsStayAfterCachedStaticSystemBlockAndTimestampLandsInUserTurn() {
        val connection = Connection(endpoint = "https://api.anthropic.com/v1/messages", model = "fixture", protocol = "anthropic")
        val history = DeviceAgentClient.initial("anthropic", "打开设置")
        com.melo.android.chat.appendTurnTime(history, "anthropic", "2026-12-06 18:45 +11:00")
        assertTrue(history.single().text("content").endsWith("[Current time: 2026-12-06 18:45 +11:00]"))
        val body = DeviceAgentClient.payload(connection, history, "static-prefix", chatTools = true, toolSpecs = PhoneTools.specs, dynamicInstructions = "dynamic-tail")
        val sys = body["system"]!!.jsonArray
        assertEquals(2, sys.size)
        assertEquals("static-prefix", sys[0].jsonObject.text("text"))
        assertEquals(JsonPrimitive("ephemeral"), sys[0].jsonObject["cache_control"]!!.jsonObject["type"])
        assertEquals("dynamic-tail", sys[1].jsonObject.text("text"))
        assertFalse("cache_control" in sys[1].jsonObject)
        val stripped = DeviceAgentClient.without(body, setOf("cache"))
        assertEquals("static-prefix\n\ndynamic-tail", stripped["system"]!!.jsonPrimitive.content)

        // OpenAI prompt_cache_key hashes static prefix only so dynamic tail doesn't bust cross-turn cache.
        val oai = Connection(endpoint = "https://api.openai.com/v1/responses", model = "fixture", protocol = "responses")
        val key1 = DeviceAgentClient.payload(oai, history, "static-prefix", chatTools = true, toolSpecs = PhoneTools.specs, dynamicInstructions = "tail-a").text("prompt_cache_key")
        val key2 = DeviceAgentClient.payload(oai, history, "static-prefix", chatTools = true, toolSpecs = PhoneTools.specs, dynamicInstructions = "tail-b").text("prompt_cache_key")
        assertEquals(key1, key2)

        // The model gets the last run that used a tool, whatever the words of the new message; it decides whether that matters.
        fun scene(id: String, vararg tools: String) = buildJsonObject { put("runId", id); put("operations", buildJsonArray { tools.forEach { add(buildJsonObject { put("name", it) }) } }) }
        assertEquals("r2", com.melo.android.chat.lastRecordedScene(listOf(scene("r1", "web_search"), scene("r2", "phone_action"), scene("r3"), null))?.text("runId"))
        assertNull(com.melo.android.chat.lastRecordedScene(listOf(scene("r3"), null))); assertNull(com.melo.android.chat.lastRecordedScene(emptyList()))
    }
    @Test fun aServiceThatRefusesTheCacheFieldsIsSentTheSameRequestWithoutThemAndNoneAfterThat() = runBlocking {
        val reply = """{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"""
        fun marks(request: RecordedRequest) = Regex("cache_control").findAll(request.body.readUtf8()).count()
        val history = DeviceAgentClient.initial("anthropic", "你好")
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(400).setBody("""{"type":"error","error":{"type":"invalid_request_error","message":"cache_control: Extra inputs are not permitted"}}"""))
            server.enqueue(MockResponse().setBody(reply)); server.enqueue(MockResponse().setBody(reply)); server.start()
            val connection = Connection(endpoint = server.url("/gateway/v1/messages").toString(), model = "fixture", protocol = "anthropic", stream = false)
            assertEquals("ok", DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs).text)
            assertEquals(3, marks(server.takeRequest())); val resent = server.takeRequest().body.readUtf8()
            assertFalse(resent.contains("cache_control")); assertEquals(JsonPrimitive("persona"), Json.parseToJsonElement(resent).jsonObject["system"]); assertTrue(resent.contains("phone_finish")); assertTrue(resent.contains("你好"))
            // The next request of this process goes without them at once.
            DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs)
            assertEquals(0, marks(server.takeRequest())); assertEquals(3, server.requestCount)
        }
        // A refusal that is not about these fields stays the error it was, and is reported as the first refusal.
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(400).setHeader("x-request-id", "first")); server.enqueue(MockResponse().setResponseCode(400).setHeader("x-request-id", "second")); server.start()
            val connection = Connection(endpoint = server.url("/broken/v1/messages").toString(), model = "fixture", protocol = "anthropic", stream = false)
            val failure = runCatching { DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs) }.exceptionOrNull() as ModelRequestFailure
            assertEquals(400, failure.httpStatus); assertEquals("first", failure.requestId); assertEquals(2, server.requestCount)
        }
        // Once a service has taken the fields, a later refusal is its own matter and is not sent twice; neither is any other failure.
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody(reply)); server.enqueue(MockResponse().setResponseCode(400)); server.start()
            val connection = Connection(endpoint = server.url("/caching/v1/messages").toString(), model = "fixture", protocol = "anthropic", stream = false)
            DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs)
            assertTrue(runCatching { DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs) }.isFailure)
            assertEquals(2, server.requestCount); assertEquals(3, marks(server.takeRequest())); assertEquals(3, marks(server.takeRequest()))
        }
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(429)); server.start()
            val connection = Connection(endpoint = server.url("/limited/v1/messages").toString(), model = "fixture", protocol = "anthropic", stream = false)
            assertTrue(runCatching { DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs) }.isFailure)
            assertEquals(1, server.requestCount)
        }
    }
    private fun afterCall(protocol: String, name: String, result: Boolean = true): MutableList<JsonObject> {
        val history = DeviceAgentClient.initial(protocol, "打开设置并停在蓝牙页")
        history += when (protocol) {
            "responses" -> buildJsonObject { put("type", "function_call"); put("call_id", "call-1"); put("name", name); put("arguments", "{}") }
            "anthropic" -> buildJsonObject { put("role", "assistant"); put("content", buildJsonArray { add(buildJsonObject { put("type", "tool_use"); put("id", "call-1"); put("name", name); put("input", buildJsonObject {}) }) }) }
            else -> buildJsonObject { put("role", "assistant"); put("tool_calls", buildJsonArray { add(buildJsonObject { put("id", "call-1"); put("type", "function"); put("function", buildJsonObject { put("name", name); put("arguments", "{}") }) }) }) }
        }
        if (result) DeviceAgentClient.appendResult(history, protocol, DeviceCall("call-1", name, buildJsonObject {}), DeviceToolResult(buildJsonObject { put("ok", true); put("action", "tap"); put("screen_id", "s2"); put("outline", "[1] \"Bluetooth\"") }, jpeg = "AAAA"))
        return history
    }
    private fun lowEffort(protocol: String, endpoint: String = "https://gateway.example.com/v1/model") =
        Connection(endpoint = endpoint, model = "fixture", protocol = protocol, stream = false, modelCapabilities = buildJsonObject { put("fixture", buildJsonObject { put("phoneEffort", "low") }) })
    @Test fun lowerThinkingEffortIsAskedOnlyWhenTheConnectionChoseItAndOnlyForTheStepAfterAPhoneStep() {
        val field = mapOf("responses" to "reasoning", "anthropic" to "output_config", "chat-completions" to "reasoning_effort")
        for ((protocol, name) in field) {
            val chosen = lowEffort(protocol)
            fun sent(history: List<JsonObject>, connection: Connection = chosen) = DeviceAgentClient.payload(connection, history, "persona", chatTools = true, toolSpecs = PhoneTools.specs)[name]
            // Answering the result of a phone step, with or without its pixels.
            val asked = sent(afterCall(protocol, "phone_tap"))
            assertEquals(protocol, if (protocol == "chat-completions") JsonPrimitive("low") else buildJsonObject { put("effort", "low") }, asked)
            assertNotNull(sent(afterCall(protocol, "phone_open"))); assertNotNull(sent(afterCall(protocol, "phone_action")))
            // The first request of a turn, the answer after phone_finish, a step that was not a phone step, and a later remark of the user.
            assertNull(sent(DeviceAgentClient.initial(protocol, "打开设置")))
            assertNull(sent(afterCall(protocol, "phone_finish"))); assertNull(sent(afterCall(protocol, "calendar_list_events")))
            assertNull(sent(afterCall(protocol, "phone_tap") + buildJsonObject { put("role", "user"); put("content", "等一下，先别点") }))
            // Not chosen, or a value this build does not know.
            assertNull(sent(afterCall(protocol, "phone_tap"), chosen.copy(modelCapabilities = buildJsonObject {})))
            assertNull(sent(afterCall(protocol, "phone_tap"), chosen.copy(modelCapabilities = buildJsonObject { put("fixture", buildJsonObject { put("phoneEffort", "none") }) })))
        }
        // The standalone device loop asks for it in the same place.
        assertNotNull(DeviceAgentClient.payload(lowEffort("anthropic"), afterCall("anthropic", "phone_scroll"))["output_config"])
    }
    @Test fun optionalFieldFallbackRequiresTheOriginalOwnerAtEveryActualAttempt() = runBlocking {
        val accepted = """{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"""
        for (denyAfter in listOf(0,1,2,null)) MockWebServer().use { server ->
            val secret = "fixture-credential"
            val authorized = java.util.concurrent.atomic.AtomicBoolean(denyAfter != 0)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val n = server.requestCount
                    if (n == denyAfter) authorized.set(false)
                    return when (n) {
                        1 -> MockResponse().setResponseCode(422)
                        2 -> MockResponse().setResponseCode(400)
                        else -> MockResponse().setBody(accepted)
                    }
                }
            }
            server.start()
            val connection = lowEffort("anthropic", server.url("/authority-$denyAfter/v1/messages").toString())
            val validate: suspend () -> Unit = { yield(); check(authorized.get()) { "stale owner" } }
            val answer = runCatching {
                DeviceAgentClient(true,validateOwner=validate).next(connection,secret,afterCall("anthropic","phone_tap"),"persona",chatTools=true,toolSpecs=PhoneTools.specs)
            }
            assertEquals("withdrawn after $denyAfter",denyAfter ?: 3,server.requestCount)
            if (denyAfter == null) assertEquals("ok", answer.getOrThrow().text)
            else assertEquals("stale owner",answer.exceptionOrNull()?.message)
            repeat(server.requestCount) { step ->
                val request = server.takeRequest()
                assertEquals(secret,request.getHeader("x-api-key"))
                val body = request.body.readUtf8()
                assertEquals(step == 0,body.contains("output_config"))
                assertEquals(step < 2,body.contains("cache_control"))
            }
        }
    }

    @Test fun bothPlainAndToolRequestsRecheckLiveCredentialsAfterTheHttpQueue() = runBlocking {
        for (tools in listOf(true,false)) for (rotate in listOf(true,false)) MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("""{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"""))
            server.start()
            val secret = "fixture-credential"
            val current = java.util.concurrent.atomic.AtomicReference(secret)
            val started = java.util.concurrent.atomic.AtomicInteger()
            val queued = java.util.concurrent.atomic.AtomicInteger()
            val http = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
                queued.incrementAndGet()
                if (rotate) current.set("rotated")
                chain.proceed(chain.request())
            }.build()
            val check: suspend () -> Unit = { yield(); check(current.get() == secret) }
            val counted: () -> Unit = { started.incrementAndGet() }
            val connection = lowEffort("anthropic",server.url("/queued-$tools-$rotate/v1/messages").toString())
            val history = DeviceAgentClient.initial("anthropic","hello")
            val result = runCatching {
                if (tools) DeviceAgentClient(true,http,check,counted).next(connection,secret,history,"persona",true,PhoneTools.specs).text
                else com.melo.android.network.ModelClient(true,http).replyOwned(connection,secret,listOf(Message(role="user",content="hello")),"persona",{ "" },check,counted) {}.text
            }
            assertEquals(1,queued.get())
            assertEquals(if (rotate) 0 else 1,server.requestCount)
            assertEquals(server.requestCount,started.get())
            if (rotate) assertTrue(result.isFailure) else assertEquals("ok",result.getOrThrow())
        }
    }

    @Test fun cancellationWhileCheckingARetryDoesNotEnterTheHttpQueue() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(400))
            server.enqueue(MockResponse().setResponseCode(422))
            server.start()
            val validating = CompletableDeferred<Unit>()
            val connection = lowEffort("anthropic",server.url("/cancel-retry/v1/messages").toString())
            val queued = java.util.concurrent.atomic.AtomicInteger()
            val http = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
                queued.incrementAndGet()
                chain.proceed(chain.request())
            }.build()
            val owner = launch {
                DeviceAgentClient(true,http,validateOwner={
                    if (server.requestCount > 0) { validating.complete(Unit); awaitCancellation() }
                }).next(connection,"fixture-credential",afterCall("anthropic","phone_tap"),"persona",true,PhoneTools.specs)
            }
            try { withTimeout(5000) { validating.await() } } finally { owner.cancelAndJoin() }
            assertEquals(1,queued.get())
            assertEquals(1,server.requestCount)
        }
    }

    @Test fun providerRetryHeadersMustNotSilentlyRepeatAPaidModelOperation() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(503).setHeader("Retry-After","0"))
            server.enqueue(MockResponse().setBody("""{"content":[{"type":"text","text":"unexpected"}],"stop_reason":"end_turn"}"""))
            server.start()
            val connection = lowEffort("anthropic", server.url("/no-replay/v1/messages").toString())
            val answer = runCatching {
                DeviceAgentClient(true).next(connection,"fixture-credential",afterCall("anthropic","phone_tap"),"persona",chatTools=true,toolSpecs=PhoneTools.specs)
            }
            assertEquals(1,server.requestCount)
            assertEquals(503,(answer.exceptionOrNull() as? ModelRequestFailure)?.httpStatus)
        }
    }
    @Test fun aServiceThatRefusesTheEffortFieldKeepsItsCacheAndIsNotAskedForEffortAgain() = runBlocking {
        val reply = """{"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"""
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(400).setBody("""{"type":"error","error":{"type":"invalid_request_error","message":"output_config: Extra inputs are not permitted"}}"""))
            repeat(2) { server.enqueue(MockResponse().setBody(reply)) }; server.start()
            val connection = lowEffort("anthropic", server.url("/effort/v1/messages").toString())
            val history = afterCall("anthropic", "phone_tap")
            assertEquals("ok", DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs).text)
            val refused = server.takeRequest().body.readUtf8(); val resent = server.takeRequest().body.readUtf8()
            assertTrue(refused.contains("output_config")); assertFalse(resent.contains("output_config")); assertTrue(resent.contains("cache_control"))
            DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", history, "persona", chatTools = true, toolSpecs = PhoneTools.specs)
            val next = server.takeRequest().body.readUtf8()
            assertFalse(next.contains("output_config")); assertTrue(next.contains("cache_control")); assertEquals(3, server.requestCount)
        }
        // A service that takes neither: effort goes first, then the cache fields, and the third request is accepted.
        MockWebServer().use { server ->
            repeat(2) { server.enqueue(MockResponse().setResponseCode(400)) }; server.enqueue(MockResponse().setBody(reply)); server.start()
            val connection = lowEffort("anthropic", server.url("/neither/v1/messages").toString())
            assertEquals("ok", DeviceAgentClient(true).next(connection, "fixture-not-a-real-key", afterCall("anthropic", "phone_tap"), "persona", chatTools = true, toolSpecs = PhoneTools.specs).text)
            server.takeRequest(); val second = server.takeRequest().body.readUtf8(); val third = server.takeRequest().body.readUtf8()
            assertFalse(second.contains("output_config")); assertTrue(second.contains("cache_control")); assertFalse(third.contains("output_config")); assertFalse(third.contains("cache_control"))
        }
    }
    @Test fun onlyAFirstPartyOpenAiHostIsSentACacheKeyAndItIsTheSameForEveryStepOfATask() {
        val history = DeviceAgentClient.initial("responses", "打开设置")
        for (protocol in listOf("responses", "chat-completions")) {
            val own = Connection(endpoint = "https://api.openai.com/v1/" + if (protocol == "responses") "responses" else "chat/completions", model = "fixture", protocol = protocol)
            val first = DeviceAgentClient.payload(own, history, "persona", chatTools = true, toolSpecs = PhoneTools.specs).text("prompt_cache_key")
            assertTrue(first, first.matches(Regex("melo-[0-9a-f]{48}")))
            val later = DeviceAgentClient.payload(own, history + buildJsonObject { put("role", "user"); put("content", "下一步") }, "persona", chatTools = true, toolSpecs = PhoneTools.specs).text("prompt_cache_key")
            assertEquals(first, later)
            assertNotEquals(first, DeviceAgentClient.payload(own, history, "another persona", chatTools = true, toolSpecs = PhoneTools.specs).text("prompt_cache_key"))
            for (other in listOf("https://gateway.example.com/v1/chat/completions", "https://notopenai.com/v1/responses", "http://10.0.2.2:8080/chat"))
                assertNull(other, DeviceAgentClient.payload(own.copy(endpoint = other), history, "persona", chatTools = true, toolSpecs = PhoneTools.specs)["prompt_cache_key"])
        }
        assertNull(DeviceAgentClient.payload(Connection(endpoint = "https://api.anthropic.com/v1/messages", model = "fixture", protocol = "anthropic"), DeviceAgentClient.initial("anthropic", "打开设置"), "persona")["prompt_cache_key"])
    }
    @Test fun oversizedAgentContextIsRejectedBeforeMakingAProviderRequest() {
        val error = runCatching { DeviceAgentClient.payload(Connection(model = "fixture"), DeviceAgentClient.initial("chat-completions", "goal"), "x".repeat(32_001)) }.exceptionOrNull()
        assertNotNull(error); assertTrue(error!!.message.orEmpty().contains("预算"))
    }
    @Test fun anthropicDeviceAndChatTransportsBothAllowBatchedTools() {
        val c = Connection(model = "claude-opus", protocol = "anthropic")
        val device = DeviceAgentClient.payload(c, DeviceAgentClient.initial(c.protocol, "goal"))
        assertNull(device["tool_choice"])
        val chat = DeviceAgentClient.payload(c, emptyList(), chatTools = true)
        assertNull(chat["tool_choice"])
    }
    @Test fun appDiscoveryToolSupportsSearchingAndCompletePagination() {
        val properties = PhoneTools.specs.single { it.text("name") == "phone_apps" }.getValue("parameters").jsonObject.getValue("properties").jsonObject
        for (name in listOf("query", "browse", "offset", "limit")) assertTrue("Missing discovery argument $name", name in properties)
        DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("query", "炉石"); put("offset", 200); put("limit", 10) })
        for (value in listOf(-1, 0, 201)) assertTrue(runCatching {
            DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("limit", value) })
        }.isFailure)
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("offset", -1) }) }.isFailure)
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("query", "x".repeat(161)) }) }.isFailure)
    }
    @Test fun appDiscoveryRequiresTargetedQueryUnlessInventoryBrowsingIsExplicit() {
        for (query in listOf("", "   ")) assertTrue(runCatching {
            DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("query", query); put("limit", 200) })
        }.isFailure)
        for (limit in listOf(1, 10, 20)) DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("query", "Fixture"); put("limit", limit) })
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("query", "Fixture"); put("limit", 200) }) }.isFailure)
        DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("browse", true); put("limit", 200) })
        for (invalid in listOf(JsonPrimitive("true"), JsonPrimitive(1), JsonNull)) assertTrue(runCatching {
            DeviceTools.validate(buildJsonObject { put("action", "list_apps"); put("browse", invalid) })
        }.isFailure)
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "observe"); put("browse", true) }) }.isFailure)
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "open_app") }) }.isFailure)
    }
    @Test fun proxyFinalReplyWithExplicitNullToolCallsIsACompletedAnswer() {
        val value = MeloJson.parseToJsonElement("""{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"已打开设置。","reasoning_content":"","tool_calls":null}}]}""").jsonObject
        val result = DeviceAgentClient.decode(value, "chat-completions")
        assertEquals("已打开设置。", result.text)
        assertTrue(result.calls.isEmpty())
    }
    private val protocols = listOf("chat-completions", "responses", "anthropic")
    private fun call(protocol: String, action: String = "observe") = when (protocol) {
        "responses" -> """{"status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"android_device","arguments":"{\"action\":\"$action\"}"}]}"""
        "anthropic" -> """{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"call_1","name":"android_device","input":{"action":"$action"}}]}"""
        else -> """{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"android_device","arguments":"{\"action\":\"$action\"}"}}]}}]}"""
    }
    private fun final(protocol: String) = when (protocol) {
        "responses" -> """{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"已完成"}]}]}"""
        "anthropic" -> """{"stop_reason":"end_turn","content":[{"type":"text","text":"已完成"}]}"""
        else -> """{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"已完成","tool_calls":null}}]}"""
    }
    @Test fun eachNativeProtocolPerformsARealHttpToolRoundTripWithScreenshot() = runBlocking {
        for (protocol in protocols) MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody(call(protocol)))
            server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody(final(protocol))); server.start()
            val connection = Connection(endpoint = server.url("/tools").toString(), model = "fixture-model", protocol = protocol)
            val history = DeviceAgentClient.initial(protocol, "观察当前屏幕")
            val client = DeviceAgentClient(true)
            val turn = client.next(connection, "fixture-not-a-real-key", history)
            assertEquals("observe", turn.calls.single().arguments.text("action"))
            history += turn.wire
            DeviceAgentClient.appendResult(history, protocol, turn.calls.single(), DeviceToolResult(buildJsonObject { put("ok", true); put("screen_id", "screen-fixture"); put("nodes", JsonArray(emptyList())) }, "aW1hZ2U="))
            assertEquals("已完成", client.next(connection, "fixture-not-a-real-key", history).text)
            val first = MeloJson.parseToJsonElement(server.takeRequest(1, TimeUnit.SECONDS)!!.body.readUtf8()).jsonObject
            assertEquals(connection.stream, first["stream"]!!.jsonPrimitive.boolean)
            // 2026-11-14: a device task is offered one tool per kind of phone step instead of the single android_device.
            val offered = first["tools"]!!.jsonArray.map { tool -> tool.jsonObject.let { it["function"]?.jsonObject ?: it }.text("name") }
            assertEquals(PhoneTools.names, offered.toSet()); assertEquals(PhoneTools.names.size, offered.size)
            val second = server.takeRequest(1, TimeUnit.SECONDS)!!
            val body = second.body.readUtf8()
            assertTrue(body.contains("call_1")); assertTrue(body.contains("screen-fixture")); assertTrue(body.contains("aW1hZ2U="))
            assertFalse(body.contains("fixture-not-a-real-key"))
            when (protocol) {
                "responses" -> assertTrue(body.contains("function_call_output"))
                "anthropic" -> assertTrue(body.contains("tool_use_id"))
                else -> assertTrue(body.contains("tool_call_id"))
            }
        }
    }
    @Test fun missingUsageEstimateDoesNotChargeBase64AsMillionsOfTextTokens() {
        val pixels = "a".repeat(2_000_000)
        for (type in listOf("input_image", "image_url", "image")) {
            val history = listOf(buildJsonObject { put("role", "user"); put("content", buildJsonArray {
                add(buildJsonObject { put("type", "text"); put("text", "观察当前画面") })
                add(buildJsonObject { put("type", type); put("image_url", "data:image/jpeg;base64,$pixels") })
            }) })
            val estimate = com.melo.android.core.SharedRunBudget.estimateInput(history, "instructions")
            assertTrue(estimate in 2000L..4000L)
        }
    }
    @Test fun genericChatLeavesLongBatchesToTheCoreAndDeviceAdmitsShortOnesUpTo6() {
        fun batch(size: Int, toolName: String = "web_search") = buildJsonObject {
            put("status", "completed"); put("usage", buildJsonObject { put("input_tokens", 123) })
            put("output", buildJsonArray { repeat(size) { i -> add(buildJsonObject {
                put("type", "function_call"); put("call_id", "c$i"); put("name", if (i == 0 && toolName == "web_search") "unknown" else toolName); put("arguments", "{\"action\":\"observe\"}")
            }) } })
        }
        val result = DeviceAgentClient.decode(batch(40), "responses", toolNames = setOf("web_search"))
        assertEquals(40, result.calls.size); assertEquals(123L, result.inputTokens)
        val deviceBatch = DeviceAgentClient.decode(batch(3, "android_device"), "responses")
        assertEquals(3, deviceBatch.calls.size)
        assertTrue(runCatching { DeviceAgentClient.decode(batch(7, "android_device"), "responses") }.isFailure)
    }

    @Test fun oldScreenImagesAreRemovedWhileToolReceiptsRemain() {
        for (protocol in protocols) {
            val history = DeviceAgentClient.initial(protocol, "fixture")
            for (i in 1..3) DeviceAgentClient.appendResult(history, protocol, DeviceCall("call_$i", "android_device", buildJsonObject { put("action", "observe") }), DeviceToolResult(buildJsonObject { put("ok", true); put("screen_id", "screen_$i") }, "unique-pixels-$i"))
            val body = history.toString()
            assertFalse(body.contains("unique-pixels-1")); assertFalse(body.contains("unique-pixels-2")); assertTrue(body.contains("unique-pixels-3"))
            for (i in 1..3) assertTrue(body.contains("call_$i"))
            DeviceAgentClient.appendResult(history, protocol, DeviceCall("call_4", "android_device", buildJsonObject { put("action", "observe") }), DeviceToolResult(buildJsonObject { put("ok", true); put("screen_id", "screen_4"); put("screenshot_available", false) }))
            assertFalse(history.toString().contains("unique-pixels-3"))
        }
    }
    @Test fun unknownToolsOversizedBatchesAndIncompleteReceiptsAreRejected() {
        assertTrue(runCatching { DeviceAgentClient.decode(MeloJson.parseToJsonElement(final("chat-completions").replace("\"finish_reason\":\"stop\"", "\"finish_reason\":\"tool_calls\"")).jsonObject, "chat-completions") }.isFailure)
        val unknown = call("chat-completions").replace("android_device", "shell")
        assertTrue(runCatching { DeviceAgentClient.decode(MeloJson.parseToJsonElement(unknown).jsonObject, "chat-completions") }.isFailure)
        val parallel = """{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","tool_calls":[{"id":"a","function":{"name":"android_device","arguments":"{}"}},{"id":"b","function":{"name":"android_device","arguments":"{}"}}]}}]}"""
        assertEquals(2, DeviceAgentClient.decode(MeloJson.parseToJsonElement(parallel).jsonObject, "chat-completions").calls.size)
        for ((protocol, body) in listOf("chat-completions" to final("chat-completions").replace("stop", "length"), "responses" to final("responses").replace("completed", "incomplete"), "anthropic" to final("anthropic").replace("end_turn", "max_tokens"))) {
            assertTrue(runCatching { DeviceAgentClient.decode(MeloJson.parseToJsonElement(body).jsonObject, protocol) }.isFailure)
        }
    }
    @Test fun malformedMutationsNeedAnObservationAndUnknownParametersCannotReachExecutor() {
        for (action in listOf("tap", "type_text", "swipe", "scroll", "collect", "back")) assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", action) }) }.isFailure)
        // 2026-11-14: a system key that leaves the app names no target on the screen, so it needs no observation.
        // It is the way out of an app Melo does not read. back still leaves one particular page and needs its screen.
        for (action in listOf("home", "recents", "notifications")) DeviceTools.validate(buildJsonObject { put("action", action) })
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "shell"); put("command", "") }) }.isFailure)
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "observe"); put("execute", "anything") }) }.isFailure)
        DeviceTools.validate(buildJsonObject { put("action", "type_text"); put("screen_id", "s"); put("node_id", "n1"); put("text", "中文输入") })
    }
    @Test fun cancellationClosesTheActualAgentHttpCall() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody(final("chat-completions")).setBodyDelay(5, TimeUnit.SECONDS)); server.start()
            val work = launch { DeviceAgentClient(true).next(Connection(endpoint = server.url("/tools").toString(), model = "fixture"), "fixture", DeviceAgentClient.initial("chat-completions", "fixture")) }
            withContext(Dispatchers.IO) { server.takeRequest(2, TimeUnit.SECONDS) }
            withTimeout(1000) { work.cancelAndJoin() }; assertTrue(work.isCancelled)
        }
    }
    @Test fun malformedProviderBodiesNeverEnterThePersistedErrorMessage() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setBody("{broken-json private-fixture-value")); server.start()
            val error = runCatching { DeviceAgentClient(true).next(Connection(endpoint = server.url("/tools").toString(), model = "fixture"), "fixture", DeviceAgentClient.initial("chat-completions", "fixture")) }.exceptionOrNull()
            assertNotNull(error); assertFalse(error!!.message.orEmpty().contains("private-fixture-value")); assertTrue(error.message.orEmpty().contains("Tool Calling"))
        }
    }
    @Test fun streamPreferenceIsRespectedForEveryProtocolAndToolCatalog() {
        for (protocol in protocols) for (stream in listOf(true, false)) {
            val value = DeviceAgentClient.payload(Connection(protocol = protocol, model = "fixture", stream = stream), emptyList(), chatTools = true, toolSpecs = emptyList())
            assertEquals(stream, value["stream"]!!.jsonPrimitive.boolean)
        }
    }
    private fun tool(name: String) = buildJsonObject { put("name", name); put("description", "fixture"); put("parameters", buildJsonObject { put("type", "object") }) }
    // 2026-11-10. The completion check and the limit write-up send no tools; such a request carries no tool fields.
    @Test fun aRequestWithoutToolsCarriesNoToolFieldsOnAnyProtocol() {
        for (protocol in protocols) {
            val value = DeviceAgentClient.payload(Connection(protocol = protocol, model = "fixture"), DeviceAgentClient.initial(protocol, "check"), "checker", chatTools = true, toolSpecs = emptyList())
            for (field in listOf("tools", "parallel_tool_calls", "tool_choice")) assertNull("$protocol $field", value[field])
        }
        // Hosted search is a tool: the request still lists it.
        val hosted = DeviceAgentClient.payload(Connection(protocol = "responses", model = "fixture"), emptyList(), chatTools = true, toolSpecs = emptyList(), nativeWebSearch = true)
        assertEquals("web_search", hosted.getValue("tools").jsonArray.single().jsonObject.text("type"))
    }
    // Phase B Item 7: All rounds (including phone rounds) allow batched tool calls on every protocol;
    // PhoneBatchGuard enforces sequential execution and stops early on unexpected screen changes.
    @Test fun roundsIncludingPhoneToolsMayBatchCallsOnEveryProtocol() {
        fun batches(protocol: String, specs: List<JsonObject>?, chat: Boolean = true): Boolean {
            val value = DeviceAgentClient.payload(Connection(protocol = protocol, model = "fixture"), DeviceAgentClient.initial(protocol, "goal"), chatTools = chat, toolSpecs = specs)
            return if (protocol == "anthropic") value["tool_choice"]?.jsonObject?.get("disable_parallel_tool_use")?.jsonPrimitive?.booleanOrNull != true
                else value.getValue("parallel_tool_calls").jsonPrimitive.boolean
        }
        for (protocol in protocols) {
            assertTrue(protocol, batches(protocol, listOf(tool("web_search"), tool("fetch_url"), tool("todo_list"))))
            for (phone in listOf("phone_action", "phone_workflow")) assertTrue("$protocol $phone", batches(protocol, listOf(tool("fetch_url"), tool(phone))))
            assertTrue("$protocol device transport", batches(protocol, null, chat = false))
        }
    }
    // 2026-11-10. The loop is stateless (store: false) and sends reasoning items back; without their
    // encrypted content the service answers "Item with id 'rs_…' not found" on the second request.
    @Test fun everyResponsesRequestAsksForEncryptedReasoningSoItsItemsCanBeSentBack() {
        val connection = Connection(protocol = "responses", model = "fixture")
        fun include(value: JsonObject) = value.getValue("include").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(listOf("reasoning.encrypted_content"), include(DeviceAgentClient.payload(connection, DeviceAgentClient.initial("responses", "goal"), chatTools = true, toolSpecs = listOf(tool("web_search")))))
        assertEquals(listOf("reasoning.encrypted_content"), include(DeviceAgentClient.payload(connection, emptyList(), "checker", chatTools = true, toolSpecs = emptyList())))
        assertEquals(listOf("reasoning.encrypted_content"), include(DeviceAgentClient.payload(connection, DeviceAgentClient.initial("responses", "goal"))))
        assertEquals(listOf("reasoning.encrypted_content", "web_search_call.action.sources"), include(DeviceAgentClient.payload(connection, emptyList(), chatTools = true, toolSpecs = emptyList(), nativeWebSearch = true)))
        assertEquals(false, DeviceAgentClient.payload(connection, emptyList()).getValue("store").jsonPrimitive.boolean)
        // The reasoning item of a response travels back unchanged, encrypted content included.
        val response = MeloJson.parseToJsonElement("""{"status":"completed","output":[{"type":"reasoning","id":"rs_1","encrypted_content":"opaque","summary":[]},{"type":"function_call","call_id":"c1","name":"web_search","arguments":"{\"query\":\"x\"}"}]}""").jsonObject
        val turn = DeviceAgentClient.decode(response, "responses", toolNames = setOf("web_search"))
        val next = DeviceAgentClient.payload(connection, DeviceAgentClient.initial("responses", "goal") + turn.wire, chatTools = true, toolSpecs = listOf(tool("web_search")))
        assertTrue(next.getValue("input").jsonArray.any { it.jsonObject.text("type") == "reasoning" && it.jsonObject.text("encrypted_content") == "opaque" })
        // The other protocols carry no such field.
        for (protocol in listOf("chat-completions", "anthropic")) assertNull(DeviceAgentClient.payload(Connection(protocol = protocol, model = "fixture"), emptyList(), chatTools = true, toolSpecs = listOf(tool("web_search")))["include"])
    }
    // Phase B Item 10: Raised Anthropic output limits (16384 chat, 8192 standalone device, bounded by contextTokens / 3).
    @Test fun aChatAnswerOnAnthropicMayUseTheSameLengthAsOtherHosts() {
        val connection = Connection(protocol = "anthropic", model = "fixture", contextTokens = 200_000)
        assertEquals(16384, DeviceAgentClient.payload(connection, emptyList(), chatTools = true, toolSpecs = listOf(tool("web_search"))).getValue("max_tokens").jsonPrimitive.int)
        assertEquals(8192, DeviceAgentClient.payload(connection, DeviceAgentClient.initial("anthropic", "goal")).getValue("max_tokens").jsonPrimitive.int)
        assertEquals(4000, DeviceAgentClient.payload(connection.copy(contextTokens = 12_000), emptyList(), chatTools = true, toolSpecs = emptyList()).getValue("max_tokens").jsonPrimitive.int)
    }
    // A picture sent without words: Anthropic rejects an empty text block, and the message stays in the chat.
    @Test fun anImageOnlyMessageCarriesNoEmptyTextPart() {
        val image = Attachment(name = "fixture.jpg", mime = "image/jpeg", file = "fixture.jpg")
        for (protocol in protocols) {
            val lone = com.melo.android.chat.ChatPhoneUse.history(listOf(Message(role = "user", content = "", attachments = listOf(image))), protocol) { "aW1hZ2U=" }.single().getValue("content").jsonArray
            assertEquals(protocol, 1, lone.size); assertTrue(lone.none { it.jsonObject.text("type") in setOf("text", "input_text") })
            val captioned = com.melo.android.chat.ChatPhoneUse.history(listOf(Message(role = "user", content = "这是什么？", attachments = listOf(image))), protocol) { "aW1hZ2U=" }.single().getValue("content").jsonArray
            assertEquals(2, captioned.size); assertEquals("这是什么？", captioned.first().jsonObject.text("text"))
            val blank = com.melo.android.chat.ChatPhoneUse.history(listOf(Message(role = "user", content = "  \n", attachments = listOf(image))), protocol) { "aW1hZ2U=" }.single().getValue("content").jsonArray
            assertEquals(1, blank.size)
        }
    }

    @Test fun aPageReadFailsAloneOnAnAddressThisBuildMayNotOpenAndALoadedPageIsReused() = runBlocking {
        val adapter = SharedSearchAdapter(true, okhttp3.OkHttpClient())
        fun args(url: String) = buildJsonObject { put("url", url) }
        // Plain http outside the debug fixture hosts: one failed read, not an exception that ends the reply.
        for (address in listOf("http://example.invalid/page", "https://user:secret@example.invalid/page")) {
            val refused = adapter.load(args(address), listOf(address))
            assertFalse(refused.ok); assertEquals(address, "FETCH_URL_UNSUPPORTED", refused.data.text("code"))
        }
        assertEquals("FETCH_URL_NOT_IN_EVIDENCE", adapter.load(args("https://example.invalid/other"), emptyList()).data.text("code"))
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("page body")); server.start()
            val page = server.url("/page").toString()
            assertEquals("page body", adapter.load(args(page), listOf(page)).data.text("body"))
            // Reading on (another offset) uses the body already loaded for this reply.
            assertEquals("page body", adapter.load(buildJsonObject { put("url", page); put("offset", 7000) }, listOf(page)).data.text("body"))
            assertEquals(1, server.requestCount)
            // A failed load is not kept: the next read asks again.
            server.enqueue(MockResponse().setResponseCode(503)); server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("recovered"))
            val flaky = server.url("/flaky").toString()
            assertEquals("SEARCH_HTTP_503", adapter.load(args(flaky), listOf(flaky)).data.text("code"))
            assertEquals("recovered", adapter.load(args(flaky), listOf(flaky)).data.text("body"))
            assertEquals(3, server.requestCount)
        }
    }
    @Test fun pageLoadsRunSideBySideAndCancellingOneClosesItsRequest() = runBlocking {
        // The network half of a read never touches the shared Runtime, so several may be in flight together.
        MockWebServer().use { server ->
            val inFlight = java.util.concurrent.atomic.AtomicInteger(); val peak = java.util.concurrent.atomic.AtomicInteger()
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    peak.accumulateAndGet(inFlight.incrementAndGet(), ::maxOf)
                    try { Thread.sleep(400) } finally { inFlight.decrementAndGet() }
                    return MockResponse().setHeader("Content-Type", "text/plain").setBody("body of " + request.path)
                }
            }
            server.start()
            val adapter = SharedSearchAdapter(true, okhttp3.OkHttpClient())
            val urls = (1..3).map { server.url("/p$it").toString() }
            val started = System.nanoTime()
            val bodies = urls.map { url -> async(Dispatchers.IO) { adapter.load(buildJsonObject { put("url", url) }, urls) } }.awaitAll().map { it.data.text("body") }
            val elapsed = (System.nanoTime() - started) / 1_000_000
            assertEquals(listOf("body of /p1", "body of /p2", "body of /p3"), bodies)
            assertEquals("all three requests were in flight together", 3, peak.get())
            assertTrue("three 400 ms pages took $elapsed ms", elapsed < 1000)
        }
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("late").setBodyDelay(5, TimeUnit.SECONDS)); server.start()
            val url = server.url("/slow").toString()
            val read = async(Dispatchers.IO) { SharedSearchAdapter(true, okhttp3.OkHttpClient()).load(buildJsonObject { put("url", url) }, listOf(url)) }
            withContext(Dispatchers.IO) { assertNotNull(server.takeRequest(2, TimeUnit.SECONDS)) }
            withTimeout(1000) { read.cancelAndJoin() }; assertTrue(read.isCancelled)
        }
    }
    @Test fun httpGatewayErrorsKeepSafeStatusAndRequestIdWithoutProviderBody() = runBlocking {
        for (status in listOf(400, 401, 429, 504)) MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(status).setHeader("x-request-id", "fixture-request-1").setBody("private-provider-body fixture-not-a-real-key")); server.start()
            val error = runCatching { DeviceAgentClient(true).next(Connection(endpoint = server.url("/model").toString(), model = "fixture"), "fixture-not-a-real-key", emptyList()) }.exceptionOrNull()
            assertTrue(error is ModelRequestFailure); val failure = error as ModelRequestFailure
            assertEquals(status, failure.httpStatus); assertEquals("MODEL_HTTP_$status", failure.code); assertEquals("fixture-request-1", failure.requestId)
            assertTrue(failure.message!!.contains("HTTP $status")); assertFalse(failure.message!!.contains("private-provider-body")); assertFalse(failure.message!!.contains("fixture-not-a-real-key"))
            assertEquals(1, server.requestCount)
        }
    }
    @Test fun missingHeadersAndStalledBodiesHaveDifferentSafeTimeoutDiagnostics() = runBlocking {
        for (headers in listOf(false, true)) MockWebServer().use { server ->
            server.enqueue(if (headers) MockResponse().setBody("{}").setBodyDelay(600, TimeUnit.MILLISECONDS) else MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)); server.start()
            val http = okhttp3.OkHttpClient.Builder().retryOnConnectionFailure(false).readTimeout(100, TimeUnit.MILLISECONDS).build()
            val error = runCatching { DeviceAgentClient(true, http).next(Connection(endpoint = server.url("/model").toString(), model = "fixture"), "fixture", emptyList()) }.exceptionOrNull() as ModelRequestFailure
            assertEquals("MODEL_TIMEOUT", error.code); assertEquals(if (headers) "reading-response" else "waiting-headers", error.phase)
            assertEquals(1, server.requestCount)
        }
    }
    @Test fun definitiveHttpErrorDoesNotWaitForAStalledProviderErrorBody() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(504).setBody("private-error-body").setBodyDelay(1, TimeUnit.SECONDS)); server.start()
            val http = okhttp3.OkHttpClient.Builder().readTimeout(100, TimeUnit.MILLISECONDS).build()
            val error = runCatching { DeviceAgentClient(true, http).next(Connection(endpoint = server.url("/model").toString(), model = "fixture"), "fixture", emptyList()) }.exceptionOrNull() as ModelRequestFailure
            assertEquals("MODEL_HTTP_504", error.code); assertEquals("http-response", error.phase)
        }
    }
    @Test fun validationErrorsExposeOnlySafeProtocolFieldsAndNeverEchoPrivateMessages() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":{"type":"invalid_request_error","code":"unsupported_parameter","param":"messages[1].content","message":"private-user-text fixture-secret"}}""")); server.start()
            val error = runCatching { DeviceAgentClient(true).next(Connection(endpoint = server.url("/model").toString(), model = "fixture"), "fixture-secret", emptyList()) }.exceptionOrNull() as ModelRequestFailure
            assertEquals("MODEL_HTTP_400", error.code)
            assertTrue(error.message!!.contains("unsupported_parameter")); assertTrue(error.message!!.contains("messages[1].content"))
            assertFalse(error.message!!.contains("private-user-text")); assertFalse(error.message!!.contains("fixture-secret"))
            assertEquals(1, server.requestCount)
        }
    }
    @Test fun diagnosticLimitsRejectOversizedUnknownAndCredentialFields() {
        fun read(raw: String) = ProviderErrorDiagnostic.read(raw.toResponseBody(), "fixture-secret")
        val unknown = read("""{"error":{"code":"private-user-text","type":"fixture-secret","param":"messages.fixture-secret","message":"private-user-text"}}""").json().toString()
        assertFalse(unknown.contains("private-user-text")); assertFalse(unknown.contains("fixture-secret"))
        val diagnostic = read("""{"error":{"code":"unknown_future_code","message":"private-local-reason fixture-secret"}}""")
        assertFalse(diagnostic.summary().contains("private-local-reason")); assertFalse(diagnostic.json().toString().contains("private-local-reason"))
        assertTrue(diagnostic.traceJson().text("providerMessageLocalOnly").contains("private-local-reason"))
        assertFalse(diagnostic.traceJson().toString().contains("fixture-secret"))
        assertEquals("oversized", read("x".repeat(16_385)).state)
        assertEquals("unstructured", read("<html>private-user-text</html>").state)
        assertEquals("upstream_disconnected", read("modal-http: ServerDisconnectedError('private-value')").code)
        assertFalse(read("modal-http: ServerDisconnectedError('private-value')").json().toString().contains("private-value"))
    }
    @Test fun slowTrickledErrorBodyKeepsHttpStatusWithinADiagnosticDeadline() = runBlocking {
        MockWebServer().use { server ->
            // QueueDispatcher.peek also throttles request upload. Return the response
            // only after dispatch so this fixture measures error-body reading alone.
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest) = MockResponse().setResponseCode(400).setBody("x".repeat(80)).throttleBody(1, 80, TimeUnit.MILLISECONDS)
            }
            server.start()
            val start = System.nanoTime()
            val error = runCatching { withTimeout(2000) { DeviceAgentClient(true).next(Connection(endpoint = server.url("/model").toString(), model = "fixture"), "fixture", emptyList()) } }.exceptionOrNull() as ModelRequestFailure
            assertEquals("MODEL_HTTP_400", error.code)
            assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start) < 1800)
            assertEquals(1, server.requestCount)
        }
    }
    @Test fun multiTurnStreamKeepsPriorAssistantAndContinuesThroughToolReceipt() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(
                "data: " + """{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"search-1","function":{"name":"web_search","arguments":"{\"query\":\"synthetic brunch\"}"}}]},"finish_reason":null}]}""" + "\n\n" +
                "data: " + """{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""" + "\n\ndata: [DONE]\n\n"))
            server.enqueue(MockResponse().setBody(final("chat-completions"))); server.start()
            val c = Connection(endpoint = server.url("/model").toString(), model = "fixture", stream = true)
            val messages = listOf(Message(role = "user", content = "Find brunch"), Message(role = "assistant", content = "Which suburb?"), Message(role = "user", content = "Surry Hills"))
            val history = ChatPhoneUse.history(messages, c.protocol) { error("No images") }
            val specs = listOf(buildJsonObject { put("name", "web_search"); put("description", "Search fixture"); put("parameters", buildJsonObject { put("type", "object") }) })
            val client = DeviceAgentClient(true)
            val turn = client.next(c, "fixture", history, chatTools = true, toolSpecs = specs)
            assertEquals("web_search", turn.calls.single().name); history += turn.wire
            DeviceAgentClient.appendResult(history, c.protocol, turn.calls.single(), DeviceToolResult(buildJsonObject { put("ok", true); put("results", JsonArray(emptyList())) }))
            assertEquals("已完成", client.next(c, "fixture", history, chatTools = true, toolSpecs = specs).text)
            val first = MeloJson.parseToJsonElement(server.takeRequest(1, TimeUnit.SECONDS)!!.body.readUtf8()).jsonObject
            val second = MeloJson.parseToJsonElement(server.takeRequest(1, TimeUnit.SECONDS)!!.body.readUtf8()).jsonObject
            assertEquals(listOf("system", "user", "assistant", "user"), first["messages"]!!.jsonArray.map { it.jsonObject.text("role") })
            assertEquals("Which suburb?", first["messages"]!!.jsonArray[2].jsonObject.text("content"))
            assertEquals(listOf("system", "user", "assistant", "user", "assistant", "tool"), second["messages"]!!.jsonArray.map { it.jsonObject.text("role") })
            assertEquals("search-1", second["messages"]!!.jsonArray.last().jsonObject.text("tool_call_id"))
            assertEquals(first["tools"], second["tools"]); assertTrue(first["stream"]!!.jsonPrimitive.boolean); assertEquals(2, server.requestCount)
        }
    }
}
