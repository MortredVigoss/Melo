package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.DeviceAgentClient
import com.melo.android.network.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.jsonObject
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okio.Buffer
import okio.ForwardingSource
import okio.buffer
import java.io.IOException
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.TimeUnit

class NetworkTest {
    @Test fun bufferedTokensPublishFirstAndLatestBeforeBlockingWithoutRepeatingSnapshots() {
        val shown = mutableListOf<String>()
        val decoder = StreamDecoder("chat-completions", shown::add)
        val frame = """data: {"choices":[{"delta":{"content":"字"}}]}""" + "\n\n"
        // The next line has only partly arrived. Nothing can be deferred to the
        // next socket read because the provider may pause here for a long time.
        val batch = Buffer().writeUtf8(frame.repeat(96) + "data: ")
        var waiting = false
        val incoming = object : ForwardingSource(batch) {
            override fun read(sink: Buffer, byteCount: Long): Long {
                if (!waiting && batch.exhausted()) {
                    waiting = true
                    assertEquals(listOf("字", "字".repeat(96)), shown)
                    batch.writeUtf8("""{"choices":[{"delta":{"content":"。"},"finish_reason":"stop"}]}""" + "\n\ndata: [DONE]\n\n")
                }
                return super.read(sink, byteCount)
            }
        }.buffer().asResponseBody()
        incoming.use { readReplyEvents(it, { true }, { decoder.isTerminal }, decoder::accept, decoder::publish) }
        assertTrue(waiting)
        assertEquals("字".repeat(96) + "。", decoder.finish().text)
        assertEquals(listOf("字", "字".repeat(96), decoder.text), shown)
    }

    @Test fun interruptedStreamKeepsTheLatestVisibleTextButNeverProducesAReceipt() {
        val shown = mutableListOf<String>()
        val decoder = StreamDecoder("responses", shown::add)
        val body = Buffer().writeUtf8(listOf(
            """{"type":"response.output_text.delta","delta":"first"}""",
            """{"type":"response.output_text.delta","delta":" part"}""",
            """{"type":"response.incomplete"}"""
        ).joinToString("") { "data: $it\n\n" }).asResponseBody()
        assertTrue(runCatching { body.use { readReplyEvents(it, { true }, { decoder.isTerminal }, decoder::accept, decoder::publish) } }.isFailure)
        assertEquals(listOf("first", "first part"), shown)
        assertTrue(runCatching { decoder.finish() }.isFailure)
    }

    private fun checkStream(persistent: Boolean, burst: Int) = runBlocking {
        val displayed = mutableListOf<String>()
        val delta = "data: " + """{"choices":[{"index":0,"delta":{"content":"字"}}]}""" + "\n\n"
        val receipt = "data: " + """{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}""" + "\n\n"
        var afterTerminalReads = 0
        val trailer = """data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":12}}""" + "\n\n"
        val buffered = Buffer().writeUtf8(delta.repeat(burst) + receipt + trailer + "data: [DONE]\n\n")
        val stream = object: ForwardingSource(buffered) {
            override fun read(sink: Buffer, byteCount: Long): Long {
                if (persistent && buffered.exhausted()) {
                    afterTerminalReads++
                    throw IOException("read requested after terminal")
                }
                return super.read(sink,byteCount)
            }
        }.buffer()
        val http = OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("OK")
                .header("Content-Type","text/event-stream")
                .body(stream.asResponseBody("text/event-stream".toMediaType())).build()
        }.build()
        val result = runCatching { ModelClient(true, http).reply(Connection(endpoint="https://example.invalid/v1/chat/completions",model="fixture",protocol="chat-completions",stream=true), "fixture",listOf(Message(role="user",content="fixture")), "system", { "" }) { displayed.add(it) } }

        assertEquals("Unexpected read after the provider's terminal",0,afterTerminalReads)
        assertEquals("字".repeat(burst),result.getOrThrow().text)
        assertEquals("12",result.getOrThrow().usage?.get("completion_tokens").toString())
        assertEquals("字",displayed.first())
        assertEquals(result.getOrThrow().text,displayed.last())
        if (burst > 2) assertEquals("Expected only first and last buffered snapshots",2,displayed.size)
    }
    @Test fun bothDecodersStopBeforeReadingAgainAndPreserveUsage() {
        val events = listOf(
            """{"choices":[{"delta":{"content":"first"}}]}""",
            """{"choices":[{"delta":{},"finish_reason":"stop"}]}""",
            """{"choices":[],"usage":{"completion_tokens":7}}""", "[DONE]"
        )
        for (tools in listOf(true,false)) {
            val shown = mutableListOf<String>()
            val input = Buffer().writeUtf8(events.joinToString("") { "data: $it\r\n\r\n" })
            val body = object : ForwardingSource(input) {
                override fun read(sink: Buffer, byteCount: Long): Long {
                    check(!input.exhausted()) { "read after [DONE]" }
                    return super.read(sink,byteCount)
                }
            }.buffer().asResponseBody()
            body.use {
                val usage = if (tools) {
                    val decoder = ToolStreamDecoder("chat-completions", onText = shown::add)
                    readReplyEvents(it,{true},{decoder.isTerminal},decoder::accept,decoder::publish)
                    decoder.finish()["usage"]?.jsonObject
                } else {
                    val decoder = StreamDecoder("chat-completions", shown::add)
                    readReplyEvents(it,{true},{decoder.isTerminal},decoder::accept,decoder::publish)
                    decoder.finish().usage
                }
                assertEquals("7",usage?.get("completion_tokens").toString())
                assertEquals(listOf("first"),shown)
            }
        }
    }

    @Test fun cancellationDoesNotFlushABufferedDraftOrReadAnotherEvent() {
        var active = true
        val shown = mutableListOf<String>()
        val decoder = StreamDecoder("chat-completions") { shown.add(it); active = false }
        val frame = """data: {"choices":[{"delta":{"content":"text"}}]}""" + "\n\n"
        val error = runCatching {
            Buffer().writeUtf8(frame.repeat(3)).asResponseBody().use {
                readReplyEvents(it,{active},{decoder.isTerminal},decoder::accept,decoder::publish)
            }
        }.exceptionOrNull()
        assertTrue(error is CancellationException)
        assertEquals(listOf("text"),shown)
        assertEquals("text",decoder.text)
    }

    @Test fun ordinaryEOF() { checkStream(false,1) }
    @Test fun providerKeepsConnectionOpen() { checkStream(true,2) }
    @Test fun alreadyBufferedBurst() { checkStream(false,96) }

    @Test fun matchingFiveKeysOnOneEndpointPreservesAccountIdentity() {
        val endpoint = "https://example.test/v1/chat/completions"
        val accounts = (1..5).map { Connection(id="key-"+it,name="Account "+it,endpoint=endpoint,model="same-model") }
        assertEquals("key-4",ConnectionPolicy.match(accounts,"key-4","https://example.test/v1","chat-completions")?.id)
        assertNull(ConnectionPolicy.match(accounts,"other",endpoint,"chat-completions"))
        assertNull(ConnectionPolicy.match(accounts.take(1),"key-missing",endpoint,"chat-completions"))
        assertEquals(accounts[0],ConnectionPolicy.match(accounts.take(1),"legacy",endpoint,"chat-completions"))
    }
    @Test fun declaredImageSupportRejectsBeforeHttpAndUnknownModelKeepsItsImage() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val connection = Connection(name = "Fixture", endpoint = server.url("/v1/chat/completions").toString(), model = "opaque-vendor-id", stream = false,
                modelCapabilities = MeloJson.parseToJsonElement("""{"opaque-vendor-id":{"vision":false}}""").jsonObject)
            val messages = listOf(Message(role = "user", content = "Describe this", attachments = listOf(Attachment(name = "original.png", mime = "image/png", file = "original-file"))))
            assertTrue(runCatching { ModelClient(true).reply(connection, "test-key", messages, "", { "aW1hZ2U=" }) {} }.isFailure)
            assertEquals(0, server.requestCount)
            server.enqueue(MockResponse().setBody("""{"choices":[{"finish_reason":"stop","message":{"content":"Fixture answer"}}]}"""))
            val unknown = connection.copy(modelCapabilities = MeloJson.parseToJsonElement("{}").jsonObject)
            ModelClient(true).reply(unknown, "test-key", messages, "", { "aW1hZ2U=" }) {}
            assertEquals(1, server.requestCount)
            assertTrue(server.takeRequest().body.readUtf8().contains("aW1hZ2U="))
            assertEquals("original-file", messages[0].attachments[0].file)
        }
    }

    @Test fun responsesExposeOnlyProviderPublicSummariesAndRetainThemAtStreamCompletion() {
        val response = MeloJson.parseToJsonElement("""{"status":"completed","model":"fixture","output":[{"type":"reasoning","encrypted_content":"opaque","content":[{"type":"reasoning_text","text":"private"}],"summary":[{"type":"summary_text","text":"Public summary"}]},{"type":"message","content":[{"type":"output_text","text":"Final answer"}]}]}""").jsonObject
        val answer = ModelClient.decodeResponse(response, "responses")
        assertEquals("Final answer", answer.text); assertEquals("Public summary", answer.publicSummary)
        assertFalse(answer.toString().contains("opaque")); assertFalse(answer.toString().contains("private"))
        val stream = StreamDecoder("responses")
        stream.accept("""{"type":"response.completed","response":$response}""")
        assertEquals(answer, stream.finish())
        val plain = ModelClient.decodeResponse(MeloJson.parseToJsonElement("""{"choices":[{"finish_reason":"stop","message":{"content":"Answer","reasoning_content":"not a public summary"}}]}""").jsonObject, "chat-completions")
        assertNull(plain.publicSummary)
    }
    @Test fun missingConfigurationStopsBeforeHttpAndIdentifiesTheSelectedConnection() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val connection = Connection(name = "Selected proxy", endpoint = server.url("/v1/chat/completions").toString(), model = "fixture")
            for ((candidate, key, missing) in listOf(Triple(connection, "", "API 凭证"), Triple(connection.copy(model = ""), "fixture-secret", "模型名称"))) {
                val error = runCatching { ModelClient(true).reply(candidate, key, listOf(Message(role = "user", content = "hello")), "", { "" }) { } }.exceptionOrNull()
                assertNotNull(error)
                assertTrue(error!!.message.orEmpty().contains("Selected proxy"))
                assertTrue(error.message.orEmpty().contains(missing))
                assertFalse(error.message.orEmpty().contains("fixture-secret"))
            }
            assertEquals(0, server.requestCount)
        }
    }
    @Test fun productionEndpointsRejectCleartextCredentialsAndFragments() {
        listOf("http://localhost/v1", "https://user:pass@example.com/v1", "https://example.com/v1#token", "file:///tmp/key", "https://example.com.evil@localhost/v1").forEach {
            assertTrue(it, runCatching { EndpointPolicy.validate(it) }.isFailure)
        }
        EndpointPolicy.validate("https://example.com/v1")
        EndpointPolicy.validate("http://127.0.0.1:1234/v1", true)
        assertTrue(runCatching { EndpointPolicy.validate("http://192.168.1.1/v1", true) }.isFailure)
    }
    @Test fun chatStreamRequiresARealCompletionReceipt() {
        val stream = StreamDecoder("chat-completions")
        stream.accept("""{"model":"provider/model","choices":[{"index":0,"delta":{"content":"你好"}}]}""")
        assertTrue(runCatching { stream.finish() }.isFailure)
        stream.accept("""{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}""")
        stream.accept("[DONE]")
        assertEquals(ModelReply("你好", "provider/model"), stream.finish())
    }
    @Test fun truncatedAndFilteredRepliesCannotBecomeCompletedAnswers() {
        for (reason in listOf("length", "content_filter", "tool_calls")) {
            val stream = StreamDecoder("chat-completions")
            assertTrue(runCatching { stream.accept("""{"choices":[{"delta":{"content":"partial"},"finish_reason":"$reason"}]}""") }.isFailure)
        }
    }
    @Test fun responsesAndAnthropicUseTheirOwnCompletionEvents() {
        val responses = StreamDecoder("responses")
        responses.accept("""{"type":"response.output_text.delta","delta":"OK"}""")
        responses.accept("""{"type":"response.completed","response":{"status":"completed","error":null,"model":"chosen","output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}""")
        assertEquals("OK", responses.finish().text)
        val anthropic = StreamDecoder("anthropic")
        anthropic.accept("""{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}""")
        anthropic.accept("""{"type":"message_delta","delta":{"stop_reason":"end_turn"}}""")
        assertTrue(runCatching { anthropic.finish() }.isFailure)
        anthropic.accept("""{"type":"message_stop"}""")
        assertEquals("OK", anthropic.finish().text)
    }
    @Test fun whatIsSaidBeforeTheSearchIsNoPartOfTheAnswer() {
        fun said(phase: String, text: String) = """{"type":"message","role":"assistant","phase":"$phase","content":[{"type":"output_text","text":"$text"}]}"""
        val frames = listOf("""{"type":"response.output_item.added","output_index":0,"item":{"type":"message","phase":"commentary","content":[]}}""", """{"type":"response.output_text.delta","delta":"先查一下。"}""",
            """{"type":"response.output_item.added","output_index":1,"item":{"type":"message","phase":"final_answer","content":[]}}""", """{"type":"response.output_text.delta","delta":"九点开门。"}""")
        val output = "[" + said("commentary", "先查一下。") + "," + said("final_answer", "九点开门。") + "]"
        val completed = """{"type":"response.completed","response":{"status":"completed","model":"chosen","output":$output}}"""
        val plain = StreamDecoder("responses"); val shown = mutableListOf<String>()
        frames.forEach { plain.accept(it); shown += plain.text }
        assertEquals(listOf("", "先查一下。", "", "九点开门。"), shown)
        plain.accept(completed); assertEquals("九点开门。", plain.finish().text)
        val streamed = mutableListOf<String>(); val tools = ToolStreamDecoder("responses", onText = { streamed += it })
        (frames + completed).forEach(tools::accept)
        assertEquals(listOf("先查一下。", "九点开门。"), streamed)
        val turn = DeviceAgentClient.decode(tools.finish(), "responses")
        assertEquals("九点开门。", turn.text); assertEquals(2, turn.wire.size)
        assertEquals("先查一下。", ModelClient.decodeResponse(MeloJson.parseToJsonElement("""{"status":"completed","output":[${said("commentary", "先查一下。")}]}""").jsonObject, "responses").text)
    }
    @Test fun responseTerminalOutputReconcilesMissingOrRevisedDeltas() {
        val stream = StreamDecoder("responses")
        stream.accept("""{"type":"response.output_text.delta","delta":"partial"}""")
        stream.accept("""{"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"final answer"}]}]}}""")
        assertEquals("final answer", stream.finish().text)
        assertTrue(runCatching { ModelClient.decodeResponse(MeloJson.parseToJsonElement("""{"choices":[{"message":{"content":"missing receipt"}}]}""").jsonObject, "chat-completions") }.isFailure)
    }
    @Test fun actualHttpStreamHandlesUnicodeAndCrLf() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody("data: {\"model\":\"fixture/model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"你好\\n世界\"}}]}\r\n\r\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\r\n\r\ndata: [DONE]\r\n\r\n"))
            server.start()
            val client = ModelClient(true)
            val result = client.reply(Connection(endpoint = server.url("/v1/chat/completions").toString(), model = "fixture"), "fixture-not-a-real-key", listOf(Message(role = "user", content = "hello")), "system", { "" }) { }
            assertEquals("你好\n世界", result.text)
            val request = server.takeRequest(1, TimeUnit.SECONDS)!!
            assertEquals("Bearer fixture-not-a-real-key", request.getHeader("Authorization"))
        }
    }
    @Test fun redirectDoesNotForwardCredentials() = runBlocking {
        MockWebServer().use { source -> MockWebServer().use { destination ->
            source.start(); destination.start()
            source.enqueue(MockResponse().setResponseCode(307).addHeader("Location", destination.url("/steal")))
            val result = runCatching { ModelClient(true).reply(Connection(endpoint = source.url("/chat").toString(), model = "fixture"), "fixture-secret", listOf(Message(role = "user", content = "hello")), "", { "" }) { } }
            assertTrue(result.isFailure); assertEquals(0, destination.requestCount)
        } }
    }
    @Test fun nonStreamingJsonWithUnknownLengthIsReadToEof() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setChunkedBody("""{"model":"fixture","choices":[{"message":{"content":"OK"},"finish_reason":"stop"}]}""", 7)); server.start()
            val result = ModelClient(true).reply(Connection(endpoint = server.url("/chat").toString(), model = "fixture", stream = false), "fixture", listOf(Message(role = "user", content = "hello")), "", { "" }) { }
            assertEquals("OK", result.text)
        }
    }
    @Test fun cancellationClosesAnInFlightCall() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n").setBodyDelay(5, TimeUnit.SECONDS)); server.start()
            val work = launch { ModelClient(true).reply(Connection(endpoint = server.url("/chat").toString(), model = "fixture"), "fixture", listOf(Message(role = "user", content = "hello")), "", { "" }) { } }
            withContext(Dispatchers.IO) { server.takeRequest(2, TimeUnit.SECONDS) }
            withTimeout(1000) { work.cancelAndJoin() }
            assertTrue(work.isCancelled)
        }
    }
    @Test fun releaseBuildsCannotUseTheLocalFixture() = runBlocking {
        assertTrue(runCatching { ModelClient(false).reply(Connection(protocol = "fixture"), "", emptyList(), "", { "" }) { } }.isFailure)
    }
}
