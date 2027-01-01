package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import com.melo.android.network.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.TimeUnit

class ToolStreamDecoderTest {
    @Test fun portableReceiptMatrix() {
        val fixtures = MeloJson.parseToJsonElement(java.io.File("../../shared/protocol/tool-receipt-cases.json").readText()).jsonArray
        assertEquals(28, fixtures.size)
        val failures = mutableListOf<String>()
        for (entry in fixtures) {
            val row = entry.jsonObject
            val protocol = row.text("protocol")
            val expected = row.getValue("expected").jsonArray.map { it.jsonPrimitive.content }
            val result = runCatching {
                val value = row["body"]?.jsonObject ?: ToolStreamDecoder(protocol).run {
                    row.getValue("frames").jsonArray.forEach { accept(if (it is JsonPrimitive) it.content else it.toString()) }
                    finish()
                }
                DeviceAgentClient.decode(value, protocol, toolNames = setOf("phone_action"), callIds = mutableSetOf())
                    .calls.map { it.arguments.text("action").ifBlank { "empty" } }
            }
            val actual = result.getOrNull().orEmpty()
            if (actual != expected) failures += row.text("id") + " got " + actual + " " + result.exceptionOrNull()?.message
        }
        assertEquals(emptyList<String>(), failures)
    }

    @Test fun emptyTerminalRestoresHostedEvidenceButNeverAWithdrawnLocalCall() {
        val search = """{"type":"web_search_call","id":"s","status":"completed"}"""
        val call = """{"type":"function_call","call_id":"a","name":"phone_action","arguments":"{}"}"""
        val answer = """{"type":"message","phase":"final_answer","content":[{"type":"output_text","text":"sent"}]}"""
        val items = listOf(search, call, answer).mapIndexed { index, item ->
            """{"type":"response.output_item.done","output_index":$index,"item":$item}"""
        }
        fun decode(events: List<String>, listed: Boolean): DeviceTurn {
            val decoder = ToolStreamDecoder("responses")
            events.forEach(decoder::accept)
            val output = if (listed) ""","output":[]""" else ""
            decoder.accept("""{"type":"response.completed","response":{"status":"completed"$output}}""")
            return DeviceAgentClient.decode(decoder.finish(), "responses", toolNames = setOf("phone_action"))
        }
        val answerOnly = decode(items, true)
        assertEquals("sent", answerOnly.text)
        assertTrue(answerOnly.calls.isEmpty())
        assertEquals(listOf("web_search_call","message"), answerOnly.wire.map { it.text("type") })
        assertEquals("a", decode(items, false).calls.single().id)
        val reopened = items + """{"type":"response.output_item.added","output_index":1,"item":$call}"""
        assertTrue(runCatching { decode(reopened, false) }.isFailure)
    }

    @Test fun conflictingFragmentsAndInvalidIdsAreRejectedBeforeNamingAChatCall() {
        val (start, end, seal) = frames("chat-completions")
        for (change in listOf(""""id":"different"""", """"id":8""", """"function":{"name":"different"}""")) {
            val decoder = ToolStreamDecoder("chat-completions")
            decoder.accept(start)
            assertTrue(runCatching {
                decoder.accept("""{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,$change}]}}]}""")
                decoder.accept(end)
                decoder.accept(seal)
                decoder.finish()
            }.isFailure)
        }
    }

    private val protocols = listOf("chat-completions", "responses", "anthropic")
    private fun frames(protocol: String): List<String> = when (protocol) {
        "responses" -> listOf(
            """{"type":"response.function_call_arguments.delta","delta":"{\"action\":\"observe\"}"}""",
            """{"type":"response.completed","response":{"model":"fixture-returned","status":"completed","usage":{"input_tokens":42},"output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"phone_action","arguments":"{\"action\":\"observe\"}"}]}}""",
        )
        "anthropic" -> listOf(
            """{"type":"message_start","message":{"model":"fixture-returned","usage":{"input_tokens":42}}}""",
            """{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_1","name":"phone_action","input":{}}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"action\":"}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\"observe\"}"}}""",
            """{"type":"content_block_stop","index":0}""",
            """{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":8}}""",
            """{"type":"message_stop"}""",
        )
        else -> listOf(
            """{"model":"fixture-returned","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"phone_action","arguments":"{\"action\":"}}]},"finish_reason":null}]}""",
            """{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"observe\"}"}}]},"finish_reason":null}]}""",
            """{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":42}}""",
            "[DONE]",
        )
    }
    private fun spec() = buildJsonObject { put("name", "phone_action"); put("description", "fixture"); put("parameters", buildJsonObject { put("type", "object") }) }

    @Test fun fragmentedToolsBecomeDispatchableOnlyAfterTheTerminalReceipt() {
        for (protocol in protocols) {
            val progress = mutableListOf<String>(); val decoder = ToolStreamDecoder(protocol, progress::add)
            val frames = frames(protocol)
            frames.dropLast(if (protocol == "chat-completions") 2 else 1).forEach(decoder::accept)
            assertTrue(runCatching { decoder.finish() }.isFailure)
            frames.takeLast(if (protocol == "chat-completions") 2 else 1).forEach(decoder::accept)
            val result = DeviceAgentClient.decode(decoder.finish(), protocol, toolNames = setOf("phone_action"))
            assertEquals("call_1", result.calls.single().id); assertEquals("observe", result.calls.single().arguments.text("action")); assertEquals(42L, result.inputTokens)
            assertTrue(progress.any { it.contains("工具参数") })
        }
    }
    @Test fun choiceSealsBeforeUsageTrailersAndTransportClosure() = runBlocking {
        val protocol = "chat-completions"
        val (start, end, seal, done) = frames(protocol)
        val stop = seal.replace("tool_calls", "stop")
        val trailer = """{"choices":[],"usage":{"prompt_tokens":53}}"""
        val complete = listOf(start, end, seal)
        val after = """{"choices":[{"index":0,"delta":{"content":"late"}}]}"""
        val invalid = listOf(
            listOf(start, end, done), listOf(start, end, stop, done),
            listOf(start, end, seal.replace("tool_calls", "length")), listOf(seal, done),
            listOf(seal, start, end, done), listOf(start, seal, end, done),
            listOf(stop, start, end, seal), complete + listOf(seal, done), complete + after,
            complete + listOf(trailer, start, end, done),
        )
        MockWebServer().use { server ->
            server.start()
            val connection = Connection(endpoint = server.url("/model").toString(), model = "fixture", protocol = protocol, stream = true)
            var dispatched = 0
            for (events in invalid + listOf(complete + trailer, complete + listOf(trailer, done))) {
                server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream")
                    .setBody(events.joinToString("") { "data: $it\n\n" }))
                val result = runCatching {
                    DeviceAgentClient(true).next(connection, "fixture", emptyList(), chatTools = true, toolSpecs = listOf(spec())).also {
                        dispatched += it.calls.size
                    }
                }
                if (events in invalid) {
                    assertEquals(events.toString(), 0, dispatched)
                    assertTrue(events.toString(), result.exceptionOrNull() is ModelRequestFailure)
                } else {
                    assertEquals(53L, result.getOrThrow().inputTokens)
                    assertEquals("observe", result.getOrThrow().calls.single().arguments.text("action"))
                }
            }
            assertEquals(2, dispatched)
            assertEquals(invalid.size + 2, server.requestCount)
        }
    }

    @Test fun responsesItemStateIsCheckedBeforeChatApprovalOrDeviceAdmission() = runBlocking {
        val arguments = buildJsonObject { put("purpose", "research"); put("goal", "read a page") }
        fun item(id: String, status: JsonElement?) = buildJsonObject {
            put("type", "function_call"); put("call_id", id); put("name", "phone_use"); put("arguments", arguments.toString())
            if (status != null) put("status", status)
        }
        val finished = item("valid", JsonPrimitive("completed"))
        val text = MeloJson.parseToJsonElement("""{"type":"message","content":[{"type":"output_text","text":"done"}]}""")
        val mixed = buildJsonObject { put("status", "completed"); put("output", JsonArray(listOf(text, finished))) }
        assertTrue(runCatching { ModelClient.decodeResponse(mixed, "responses") }.isFailure)
        for (stream in listOf(false, true)) MockWebServer().use { server ->
            server.start()
            val c = Connection(endpoint = server.url("/model").toString(), model = "fixture", protocol = "responses", stream = stream)
            fun enqueue(vararg output: JsonElement) {
                val receipt = buildJsonObject { put("status", "completed"); put("output", JsonArray(output.toList())) }
                server.enqueue(if (stream) MockResponse().setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"type\":\"response.completed\",\"response\":$receipt}\n\n")
                else MockResponse().setBody(receipt.toString()))
            }
            val approvals = mutableListOf<JsonObject>()
            val executions = mutableListOf<JsonObject>()
            val handedOff = mutableListOf<String>()
            suspend fun runTurn() = com.melo.android.chat.ChatToolLoop(c.protocol, {
                DeviceAgentClient(true).next(c, "fixture", it, chatTools = true).also { turn -> handedOff += turn.calls.map { call -> call.id } }
            }, { args ->
                approvals += args
                check(args == arguments)
                executions += args
                DeviceToolResult(buildJsonObject { put("ok", true) })
            }).run(mutableListOf())
            for (status in listOf(JsonPrimitive("incomplete"), JsonPrimitive("failed"), JsonPrimitive("in_progress"),
                    JsonPrimitive("cancelled"), JsonPrimitive(""), JsonNull, JsonPrimitive(false))) {
                for (mix in listOf(false, true)) {
                    if (mix) enqueue(finished, text, item("rejected", status)) else enqueue(item("rejected", status))
                    enqueue(text)
                    val error = runCatching { runTurn() }.exceptionOrNull()
                    assertEquals("stream=$stream status=$status mixed=$mix", emptyList<String>(), handedOff)
                    assertTrue(error is ModelRequestFailure)
                    assertTrue(approvals.isEmpty() && executions.isEmpty())
                    assertEquals("done", runTurn().text)
                }
            }
            for (allowed in listOf(finished, item("legacy", null))) {
                enqueue(allowed); enqueue(text)
                assertEquals("done", runTurn().text)
            }
            assertEquals(listOf("valid", "legacy"), handedOff)
            assertEquals(listOf(arguments, arguments), executions)
            assertEquals(executions, approvals)
        }
    }

    @Test fun anthropicStreamCannotReplaceAnAlreadySuppliedArgumentObject() = runBlocking {
        val good = buildJsonObject { put("purpose", "research"); put("goal", "read the label") }
        val replacement = JsonObject(good + ("goal" to JsonPrimitive("read the price")))
        MockWebServer().use { server ->
            server.start()
            val c = Connection(endpoint = server.url("/model").toString(), model = "fixture", protocol = "anthropic", stream = true)
            val approvals = mutableListOf<JsonObject>()
            val calls = mutableListOf<JsonObject>()
            fun enqueue(initial: JsonElement, vararg fragments: String) {
                val frames = buildList {
                    add("""{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call","name":"phone_use","input":$initial}}""")
                    for (part in fragments) add("""{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":${JsonPrimitive(part)}}}""")
                    add("""{"type":"content_block_stop","index":0}""")
                    add("""{"type":"message_delta","delta":{"stop_reason":"tool_use"}}""")
                    add("""{"type":"message_stop"}""")
                }
                server.enqueue(MockResponse().setHeader("Content-Type","text/event-stream").setBody(frames.joinToString("") { "data: $it\n\n" }))
                server.enqueue(MockResponse().setBody("""{"stop_reason":"end_turn","content":[{"type":"text","text":"done"}]}"""))
            }
            suspend fun runTurn() = com.melo.android.chat.ChatToolLoop(c.protocol, {
                DeviceAgentClient(true).next(c, "fixture", it, chatTools = true)
            }, { args ->
                approvals += args
                check(args.text("purpose") == "research")
                calls += args
                DeviceToolResult(buildJsonObject { put("ok", true) })
            }).run(mutableListOf())
            for ((initial, delta) in listOf(good to replacement.toString(), good to good.toString(), good to "",
                     JsonNull to good.toString(), buildJsonObject {} to "{")) {
                enqueue(initial, delta)
                val error = runCatching { runTurn() }.exceptionOrNull()
                assertTrue(approvals.isEmpty() && calls.isEmpty())
                assertTrue(error is ModelRequestFailure)
                assertEquals("done", runTurn().text)
            }
            enqueue(good)
            assertEquals("done", runTurn().text)
            enqueue(buildJsonObject {}, *replacement.toString().chunked(2).toTypedArray())
            assertEquals("done", runTurn().text)
            assertEquals(listOf(good, replacement), calls)
            assertEquals(calls, approvals)
        }
    }

    @Test fun anthropicTerminalsBindApprovalAndDispatchToCompleteBlocks() = runBlocking {
        val protocol = "anthropic"
        val input = """{"purpose":"research","goal":"read a page"}"""
        val block = """{"type":"tool_use","id":"a","name":"phone_use","input":$input}"""
        val text = """{"type":"text","text":"done"}"""
        for (stream in listOf(false, true)) MockWebServer().use { server ->
            server.start()
            val c = Connection(endpoint = server.url("/model").toString(), model = "fixture", protocol = protocol, stream = stream)
            fun response(content: String, reason: String): MockResponse {
                if (!stream) return MockResponse().setBody("""{"stop_reason":"$reason","content":[$content],"usage":{"input_tokens":51}}""")
                return MockResponse().setHeader("Content-Type", "text/event-stream").setBody(listOf(
                    """{"type":"content_block_start","index":0,"content_block":$content}""",
                    """{"type":"content_block_stop","index":0}""",
                    """{"type":"message_delta","delta":{"stop_reason":"$reason"}}""",
                    """{"type":"message_delta","delta":{},"usage":{"input_tokens":51}}""",
                    """{"type":"message_stop"}"""
                ).joinToString("") { "data: $it\n\n" })
            }
            var approvals = 0
            var effects = 0
            fun requestApproval(args: JsonObject): Boolean {
                approvals++
                return args.text("purpose") == "research"
            }
            suspend fun runTurn() = com.melo.android.chat.ChatToolLoop(protocol, {
                DeviceAgentClient(true).next(c, "fixture", it, chatTools = true).also { turn -> assertEquals(51L, turn.inputTokens) }
            }, { args ->
                check(requestApproval(args))
                effects++
                DeviceToolResult(buildJsonObject { put("ok", true) })
            }).run(mutableListOf())
            for ((content, reason) in listOf(block to "end_turn", text to "tool_use", block.replace(input, "null") to "tool_use")) {
                server.enqueue(response(content, reason))
                server.enqueue(response(text, "end_turn"))
                val result = runCatching { runTurn() }
                assertEquals(0, approvals)
                assertEquals(0, effects)
                assertTrue(result.exceptionOrNull() is ModelRequestFailure)
                assertEquals("done", runTurn().text)
            }
            server.enqueue(response(block, "tool_use"))
            server.enqueue(response(text, "end_turn"))
            assertEquals("done", runTurn().text)
            assertEquals(1, approvals)
            assertEquals(1, effects)
            assertEquals(8, server.requestCount)
        }
    }

    @Test fun anthropicToolContractAlsoAppliesToBareDecodersAndTextOnlyRequests() {
        val decoder = ToolStreamDecoder("anthropic")
        frames("anthropic").map { it.replace(""""stop_reason":"tool_use"""", """"stop_reason":"end_turn"""") }.forEach(decoder::accept)
        assertTrue(runCatching { decoder.finish() }.isFailure)
        val text = """{"type":"text","text":"answer"}"""
        val call = """{"type":"tool_use","id":"a","name":"todo_list","input":{}}"""
        val json = MeloJson.parseToJsonElement("""{"content":[$text,$call],"stop_reason":"end_turn"}""").jsonObject
        assertTrue(runCatching { ModelClient.decodeResponse(json, "anthropic") }.isFailure)
        val stream = StreamDecoder("anthropic")
        assertTrue(runCatching {
            stream.accept("""{"type":"content_block_start","index":0,"content_block":$call}""")
        }.isFailure)
    }

    @Test fun closedMessagesCannotStartAnotherBlockOrReplaceTheStopReason() {
        val events = frames("anthropic")
        for (extra in listOf(events[1], events[5])) {
            val decoder = ToolStreamDecoder("anthropic")
            events.dropLast(1).forEach(decoder::accept)
            assertTrue(runCatching { decoder.accept(extra) }.isFailure)
        }
        val stream = ToolStreamDecoder("chat-completions")
        frames("chat-completions").forEach(stream::accept)
        assertTrue(runCatching { stream.accept("[DONE]") }.isFailure)
    }

    @Test fun actualHttpSseIsParsedForAllProtocolsAndJsonFallbackStillWorks() = runBlocking {
        for (protocol in protocols) MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream; charset=utf-8").setBody(": heartbeat\n\n" + frames(protocol).joinToString("") { "data: $it\n\n" })); server.start()
            val progress = mutableListOf<String>()
            val result = DeviceAgentClient(true).next(Connection(endpoint = server.url("/model").toString(), model = "fixture", protocol = protocol, stream = true), "fixture", emptyList(), chatTools = true, toolSpecs = listOf(spec()), onProgress = progress::add)
            assertEquals("observe", result.calls.single().arguments.text("action")); assertTrue(progress.isNotEmpty())
            val req = server.takeRequest(1, TimeUnit.SECONDS)!!
            assertTrue(req.getHeader("Accept")!!.contains("text/event-stream")); assertEquals(true, MeloJson.parseToJsonElement(req.body.readUtf8()).jsonObject["stream"]!!.jsonPrimitive.boolean)
        }
    }
    @Test fun aDroppedOrInvalidStreamNeverReturnsAReadyToolCall() = runBlocking {
        for (protocol in protocols) MockWebServer().use { server ->
            val partial = frames(protocol).take(1).joinToString("") { "data: $it\n\n" }
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(partial)); server.start()
            val error = runCatching { DeviceAgentClient(true).next(Connection(endpoint = server.url("/model").toString(), model = "fixture", protocol = protocol), "fixture", emptyList(), toolSpecs = listOf(spec())) }.exceptionOrNull()
            assertTrue(error is ModelRequestFailure); assertEquals("MODEL_RESPONSE_INVALID", (error as ModelRequestFailure).code); assertEquals(1, server.requestCount)
        }
    }
    @Test fun signedThinkingIsPreservedOnTheWireWithoutBeingShownAsProgress() {
        val phases = mutableListOf<String>(); val decoder = ToolStreamDecoder("anthropic", phases::add)
        listOf(
            """{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private-thinking-marker"}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"opaque-signature"}}""",
            """{"type":"content_block_stop","index":0}""",
            """{"type":"content_block_start","index":1,"content_block":{"type":"text","text":"answer"}}""",
            """{"type":"content_block_stop","index":1}""",
            """{"type":"message_delta","delta":{"stop_reason":"end_turn"}}""",
            """{"type":"message_stop"}""",
        ).forEach(decoder::accept)
        val value = decoder.finish(); assertTrue(value.toString().contains("opaque-signature")); assertTrue(value.toString().contains("private-thinking-marker"))
        assertFalse(phases.toString().contains("private-thinking-marker")); assertEquals("answer", DeviceAgentClient.decode(value, "anthropic").text)
    }
    @Test fun terminalErrorAndOversizedArgumentsFailClosed() {
        for (protocol in protocols) assertTrue(runCatching { ToolStreamDecoder(protocol).accept("""{"error":{"message":"private-provider-data"}}""") }.isFailure)
        // The stream holds one call's arguments up to the desktop bound (a device step's own 12 000 is
        // applied when the call is decoded; see ModelTransportLimitsTest).
        fun fragment(size: Int) = buildJsonObject { put("choices", buildJsonArray { add(buildJsonObject {
            put("index", 0); put("delta", buildJsonObject { put("tool_calls", buildJsonArray { add(buildJsonObject { put("index", 0); put("function", buildJsonObject { put("arguments", "x".repeat(size)) }) }) }) })
        }) }) }.toString()
        ToolStreamDecoder("chat-completions").accept(fragment(12_001))
        assertTrue(runCatching { ToolStreamDecoder("chat-completions").accept(fragment(ToolStreamDecoder.MAX_ARGUMENT_CHARS + 1)) }.isFailure)
    }
    @Test fun compatiblePrivateReasoningIsRetainedForTheNextWireRequestAndNeverDisplayed() {
        val phases = mutableListOf<String>(); val decoder = ToolStreamDecoder("chat-completions", phases::add)
        decoder.accept("""{"choices":[{"index":0,"delta":{"reasoning_content":"private-wire-marker"},"finish_reason":null}]}""")
        frames("chat-completions").forEach(decoder::accept)
        val turn = DeviceAgentClient.decode(decoder.finish(), "chat-completions", toolNames = setOf("phone_action"))
        assertTrue(turn.wire.toString().contains("private-wire-marker")); assertFalse(turn.text.contains("private-wire-marker")); assertFalse(phases.toString().contains("private-wire-marker"))
    }
    // 2026-11-10. A streamed answer without tool calls used to carry `tool_calls: []`; that message is sent
    // back when the completion check asks for another round, and Chat Completions rejects the empty array.
    private fun answerFrames(protocol: String): List<String> = when (protocol) {
        "responses" -> listOf(
            """{"type":"response.output_text.delta","delta":"明天"}""",
            """{"type":"response.output_text.delta","delta":"多云"}""",
            """{"type":"response.completed","response":{"model":"fixture-returned","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"明天多云"}]}]}}""",
        )
        "anthropic" -> listOf(
            """{"type":"message_start","message":{"model":"fixture-returned","usage":{"input_tokens":7}}}""",
            """{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"明天"}}""",
            """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"多云"}}""",
            """{"type":"content_block_stop","index":0}""",
            """{"type":"message_delta","delta":{"stop_reason":"end_turn"}}""",
            """{"type":"message_stop"}""",
        )
        else -> listOf(
            """{"model":"fixture-returned","choices":[{"index":0,"delta":{"role":"assistant","content":"明天"},"finish_reason":null}]}""",
            """{"choices":[{"index":0,"delta":{"content":"多云"},"finish_reason":null}]}""",
            """{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}""",
            "[DONE]",
        )
    }
    @Test fun aStreamedAnswerWithoutCallsCanBeSentBackOnTheNextRequest() {
        val decoder = ToolStreamDecoder("chat-completions")
        answerFrames("chat-completions").forEach(decoder::accept)
        val turn = DeviceAgentClient.decode(decoder.finish(), "chat-completions", toolNames = setOf("web_search"))
        assertEquals("明天多云", turn.text); assertTrue(turn.calls.isEmpty())
        assertNull("a reply without calls has no tool_calls field", turn.wire.single()["tool_calls"])
        // The follow-up request of a repair round: original question, the answer, the checker's feedback.
        val history = DeviceAgentClient.initial("chat-completions", "明天天气") + turn.wire + buildJsonObject { put("role", "user"); put("content", "请补充降雨概率。") }
        val body = DeviceAgentClient.payload(Connection(model = "fixture"), history, chatTools = true, toolSpecs = listOf(spec())).toString()
        assertFalse(body.contains("\"tool_calls\":[]")); assertTrue(body.contains("明天多云"))
        // A reply that does carry calls keeps them.
        val calling = ToolStreamDecoder("chat-completions"); frames("chat-completions").forEach(calling::accept)
        assertEquals(1, calling.finish().getValue("choices").jsonArray.single().jsonObject.getValue("message").jsonObject.getValue("tool_calls").jsonArray.size)
    }
    @Test fun answerTextReachesTheHostWhileItArrivesOnEveryProtocol() = runBlocking {
        for (protocol in protocols) {
            val shown = mutableListOf<String>(); val decoder = ToolStreamDecoder(protocol, onText = shown::add)
            answerFrames(protocol).forEach(decoder::accept)
            assertEquals(protocol, listOf("明天", "明天多云"), shown)
            assertEquals("明天多云", DeviceAgentClient.decode(decoder.finish(), protocol, toolNames = setOf("web_search")).text)
            // A round that only calls a tool shows no answer text.
            val silent = mutableListOf<String>(); val calling = ToolStreamDecoder(protocol, onText = silent::add)
            frames(protocol).forEach(calling::accept); assertTrue(protocol, silent.isEmpty())
        }
        // Through the real HTTP path.
        for (protocol in protocols) MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(answerFrames(protocol).joinToString("") { "data: $it\n\n" })); server.start()
            val shown = java.util.Collections.synchronizedList(mutableListOf<String>())
            val turn = DeviceAgentClient(true).next(Connection(endpoint = server.url("/model").toString(), model = "fixture", protocol = protocol, stream = true), "fixture", emptyList(), chatTools = true, toolSpecs = listOf(spec()), onText = { shown.add(it) })
            assertEquals("明天多云", turn.text); assertEquals(protocol, "明天多云", shown.last()); assertTrue(shown.size >= 2)
        }
    }
    // 2026-11-10. Anthropic streams a call without arguments as one empty partial_json; parsing "" failed
    // the whole request, so "我有哪些待办？" (todo_list takes no arguments) could not be answered.
    @Test fun anAnthropicCallWithoutArgumentsKeepsItsEmptyInput() {
        for (deltas in listOf(listOf(""), emptyList(), listOf("", ""), listOf("{}"), listOf("{\"limit\":", "5}"))) {
            val decoder = ToolStreamDecoder("anthropic")
            decoder.accept("""{"type":"message_start","message":{"model":"fixture","usage":{"input_tokens":3}}}""")
            decoder.accept("""{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_1","name":"todo_list","input":{}}}""")
            for (delta in deltas) decoder.accept(buildJsonObject { put("type", "content_block_delta"); put("index", 0); put("delta", buildJsonObject { put("type", "input_json_delta"); put("partial_json", delta) }) }.toString())
            decoder.accept("""{"type":"content_block_stop","index":0}""")
            decoder.accept("""{"type":"message_delta","delta":{"stop_reason":"tool_use"}}"""); decoder.accept("""{"type":"message_stop"}""")
            val call = DeviceAgentClient.decode(decoder.finish(), "anthropic", toolNames = setOf("todo_list")).calls.single()
            assertEquals("todo_list", call.name)
            assertEquals(deltas.toString(), if (deltas.joinToString("").contains("limit")) buildJsonObject { put("limit", 5) } else buildJsonObject {}, call.arguments)
        }
        // Arguments that are not valid JSON still fail closed: the reply never becomes a call. The failure
        // is raised when the reply ends, where its stop reason tells a reply cut at its output limit
        // (ModelTransportLimitsTest) from a malformed one.
        val broken = ToolStreamDecoder("anthropic")
        broken.accept("""{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call_1","name":"todo_list","input":{}}}""")
        broken.accept("""{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"limit\":"}}""")
        broken.accept("""{"type":"content_block_stop","index":0}""")
        assertTrue("not ready before the reply ends", runCatching { broken.finish() }.isFailure)
        broken.accept("""{"type":"message_delta","delta":{"stop_reason":"tool_use"}}"""); broken.accept("""{"type":"message_stop"}""")
        assertTrue(runCatching { broken.finish() }.isFailure)
    }

    @Test fun cancellationAfterStreamHeadersClosesTheCallInsteadOfReturningItsTool() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(frames("chat-completions").joinToString("") { "data: $it\n\n" }).setBodyDelay(3, TimeUnit.SECONDS)); server.start()
            var returned = false
            val connected = CompletableDeferred<Unit>()
            val job = launch { DeviceAgentClient(true).next(Connection(endpoint = server.url("/model").toString(), model = "fixture"), "fixture", emptyList(), toolSpecs = listOf(spec()), onProgress = { connected.complete(Unit) }); returned = true }
            withContext(Dispatchers.IO) { assertNotNull(server.takeRequest(2, TimeUnit.SECONDS)) }
            withTimeout(2000) { connected.await() }
            withTimeout(1000) { job.cancelAndJoin() }; assertFalse(returned); assertTrue(job.isCancelled); assertEquals(1, server.requestCount)
        }
    }
    @Test fun terminalStateAppliesToEveryProtocolLayerBeforeProjection() {
        for (s in listOf("null", "\"in_progress\"", "\"failed\"")) {
            val final = """{"choices":[{"finish_reason":"tool_calls","delta":{"tool_calls":[{"index":0,"id":"x","function":{"name":"one","arguments":"{}","status":$s}}]}}]}"""
            assertTrue(runCatching { ToolStreamDecoder("chat-completions").accept(final) }.isFailure)
        }
        val active = """{"choices":[{"finish_reason":null,"delta":{"status":"in_progress","content":"partial"}}]}"""
        ToolStreamDecoder("chat-completions").accept(active)
        val valid = frames("anthropic")
        for ((index,field) in listOf(0 to "message",1 to "content_block",2 to "delta",5 to "delta",6 to "")) {
            val decoder = ToolStreamDecoder("anthropic")
            val original = Json.parseToJsonElement(valid[index]).jsonObject
            val failure = buildJsonObject { put("is_error",true) }
            val event = if (field.isEmpty()) JsonObject(original+failure)
                else JsonObject(original+(field to JsonObject(original.getValue(field).jsonObject+failure)))
            assertTrue("block $index",runCatching {
                valid.forEachIndexed { i,frame -> decoder.accept(if(i==index) event.toString() else frame) }
                decoder.finish()
            }.isFailure)
        }
        for (error in listOf(""""status":"failed"""",""""error":{"message":"fixture"}""",""""incomplete_details":{}""")) {
            val value = Json.parseToJsonElement("""{"stop_reason":"tool_use","content":[{"type":"tool_use","name":"one","id":"fixture","input":{},$error}]}""").jsonObject
            assertTrue(runCatching { value.anthropicContent(true) }.isFailure)
        }
    }
    @Test fun privateReasoningSurvivesABurstWithoutDrivingTheVisibleAnswer() {
        val shown = mutableListOf<String>()
        val decoder = ToolStreamDecoder("chat-completions", onText = shown::add)
        repeat(128) { decoder.accept("""{"choices":[{"delta":{"reasoning_content":"private "}}]}""") }
        assertTrue(shown.isEmpty())
        repeat(96) { decoder.accept("""{"choices":[{"delta":{"content":"字"}}]}""") }
        assertEquals(listOf("字"), shown)
        decoder.accept("""{"choices":[{"delta":{},"finish_reason":"stop"}]}""")
        decoder.accept("[DONE]")
        val message = decoder.finish().getValue("choices").jsonArray.single().jsonObject.getValue("message").jsonObject
        assertEquals("private ".repeat(128), message.text("reasoning_content"))
        assertEquals("字".repeat(96), message.text("content"))
        assertEquals(listOf("字","字".repeat(96)), shown)
    }

    @Test fun visibleTextInBlockStartIsShownImmediatelyAndOrderedWithoutThinking() {
        val shown = mutableListOf<String>()
        val decoder = ToolStreamDecoder("anthropic", onText = shown::add)
        decoder.accept("""{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"private"}}""")
        decoder.accept("""{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"-continuation"}}""")
        decoder.accept("""{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}""")
        decoder.accept("""{"type":"content_block_stop","index":0}""")
        assertTrue(shown.isEmpty())
        decoder.accept("""{"type":"content_block_start","index":1,"content_block":{"type":"text","text":"First"}}""")
        assertEquals(listOf("First"), shown)
        decoder.accept("""{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"."}}""")
        decoder.accept("""{"type":"content_block_stop","index":1}""")
        decoder.accept("""{"type":"content_block_start","index":2,"content_block":{"type":"text","text":"Next"}}""")
        decoder.accept("""{"type":"content_block_stop","index":2}""")
        decoder.accept("""{"type":"message_delta","delta":{"stop_reason":"end_turn"}}""")
        decoder.accept("""{"type":"message_stop"}""")
        val blocks = decoder.finish().getValue("content").jsonArray
        assertEquals("private-continuation", blocks[0].jsonObject.text("thinking"))
        assertEquals("sig", blocks[0].jsonObject.text("signature"))
        assertEquals("First.", blocks[1].jsonObject.text("text"))
        assertEquals("Next", blocks[2].jsonObject.text("text"))
        assertEquals("First.Next", shown.last())
        assertTrue(shown.none { it.contains("private") || it.contains("sig") })
    }
    @Test fun unindexedProvisionalCallsRemainInvalid() {
        assertTrue(runCatching { ToolStreamDecoder("responses").accept("""{"type":"response.output_item.added","item":{"type":"function_call","name":"phone_screen"}}""") }.isFailure)
    }

    @Test fun seeingToolArgumentsRetractsEarlierDraftBeforeWaitingForMoreData() {
        for (protocol in protocols) {
            val seen = mutableListOf<String>()
            val stream = ToolStreamDecoder(protocol, onText = seen::add)
            val (start, tool) = when (protocol) {
                "anthropic" -> """{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"短"}}""" to
                    """{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"f","name":"phone_screen","input":{}}}"""
                "responses" -> """{"type":"response.output_text.delta","delta":"短"}""" to
                    """{"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","name":"phone_screen"}}"""
                else -> """{"choices":[{"delta":{"content":"短"}}]}""" to
                    """{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"f","function":{"name":"phone_screen"}}]}}]}"""
            }
            stream.accept(start)
            assertEquals(listOf("短"), seen)
            if (protocol == "anthropic") stream.accept("""{"type":"content_block_stop","index":0}""")
            stream.accept(tool)
            // No completion event has arrived. Waiting for the next frame must not freeze this preamble.
            assertEquals(protocol, listOf("短", ""), seen)
            stream.publish()
            assertEquals(protocol, listOf("短", ""), seen)
        }
    }

    @Test fun errorsAtAnyChatLayerRejectTheWholeBatchBeforeDeviceCalls() {
        val protocol = "chat-completions"
        fun sample(at: String, stream: Boolean, conflict: Boolean) = buildJsonObject {
            fun JsonObjectBuilder.marker(level: String) {
                if (level == at) put("error", if (conflict) buildJsonObject { put("code","fixture") } else JsonNull)
            }
            marker("response")
            put("choices",buildJsonArray { add(buildJsonObject {
                marker("choice"); put("index",0); put("finish_reason","tool_calls")
                put(if (stream) "delta" else "message",buildJsonObject {
                    marker("message")
                    put("tool_calls",buildJsonArray {
                        repeat(2) { index -> add(buildJsonObject {
                            if (index == 1) marker("item")
                            put("index",index);put("id","test" + index);put("type","function")
                            put("function",buildJsonObject {
                                if (index == 1) marker("function")
                                put("name","phone_action");put("arguments","{}")
                            })
                        }) }
                    })
                })
            }) })
        }
        for (stream in listOf(false,true)) for (level in listOf("response","choice","message","item","function")) {
            for (conflict in listOf(false,true)) {
                val row = sample(level,stream,conflict)
                var issued = 0
                val result = runCatching {
                    val complete = if (!stream) row else ToolStreamDecoder(protocol,{}).apply { accept(row.toString());accept("[DONE]") }.finish()
                    DeviceAgentClient.decode(complete,protocol,toolNames=setOf("phone_action")).calls.forEach { issued++ }
                }
                assertEquals("stream=$stream level=$level",if (conflict) 0 else 2,issued)
                assertEquals(conflict,result.isFailure)
            }
        }
    }
}
