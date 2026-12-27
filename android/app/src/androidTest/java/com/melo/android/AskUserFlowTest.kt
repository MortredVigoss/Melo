package com.melo.android

import android.Manifest
import android.os.Build
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import com.melo.android.data.*
import com.melo.android.organizer.OrganizerData
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*

/** Something is done, Melo asks, the user taps an answer, and the next turn goes on from there (shared askUser.js). */
class AskUserFlowTest {
    // A standalone run cannot depend on another fixture having granted notifications.
    @get:Rule val permission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.POST_NOTIFICATIONS)
    @get:Rule val ui = createAndroidComposeRule<MainActivity>()
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private var before: AppData? = null
    private var organizer: OrganizerData? = null
    @Before fun setup() = runBlocking<Unit> {
        Assume.assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        before = app.repository.data.value
        app.organizer.initialize(); organizer = app.organizer.data.value; app.organizer.update { OrganizerData() }
    }
    @After fun restore() = runBlocking<Unit> { before?.let { saved -> app.repository.change { saved } }; organizer?.let { saved -> app.organizer.update { saved } } }

    private fun picture(name: String) {
        ui.waitForIdle()
        InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()?.let { shot ->
            java.io.File(app.getExternalFilesDir(null), "$name.png").outputStream().use { shot.compress(android.graphics.Bitmap.CompressFormat.PNG, 90, it) }
        }
    }
    private fun message(content: String?, vararg calls: Pair<String, String>) = MockResponse().setBody(buildJsonObject {
        put("model", "fixture"); putJsonArray("choices") { addJsonObject {
            put("finish_reason", if (calls.isEmpty()) "stop" else "tool_calls")
            putJsonObject("message") {
                put("role", "assistant"); put("content", content)
                if (calls.isNotEmpty()) putJsonArray("tool_calls") { calls.forEach { (name, args) -> addJsonObject { put("id", newId()); put("type", "function"); putJsonObject("function") { put("name", name); put("arguments", args) } } } }
            }
        } }
    }.toString())

    @CoreFlow @Test fun aQuestionKeepsTheWorkAndATappedAnswerGoesOnFromIt() = runBlocking<Unit> {
        val question = """{"question":"Which day?","options":[{"label":"Saturday"},{"label":"Sunday","detail":"Quieter","recommended":true}]}"""
        val long = (1..40).joinToString("\n\n", postfix = "\n\n") { "Stop $it: a walk along the lake." }
        val todo = "todo_create" to """{"title":"Trip"}"""
        val requests = java.util.concurrent.CopyOnWriteArrayList<String>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    requests += request.body.readUtf8()
                    return when (requests.size) {
                        1 -> message(null, todo)
                        2 -> message(null, "ask_user" to question, "todo_list" to "{}")
                        3 -> message("The todo is saved.", "ask_user" to question)
                        4 -> message(null, todo)
                        5 -> message(long + "Sunday it is; the todo was already saved.\n[DONE: todo]\n[NEXT: Add a packing list | Make it Saturday]")
                        6 -> message("1. By train\n2. By bus\n3. By bike", "ask_user" to """{"question":"Which plan?","options":[{"label":"By train"},{"label":"By bus","recommended":true},{"label":"By bike"}]}""").setHeadersDelay(4, java.util.concurrent.TimeUnit.SECONDS)
                        7 -> message(null, "todo_create" to """{"title":"By bike"}""")
                        else -> message("By bike, as you noted.")
                    }
                }
            }
            server.start()
            val connection = Connection(endpoint = server.url("/v1/chat/completions").toString(), model = "fixture", stream = false)
            app.repository.saveConnection(connection, "fixture-local-only")
            val id = app.repository.newChat()
            app.repository.editChat(id) { it.copy(connectionId = connection.id) }
            suspend fun finished(runs: Int) = withTimeout(60_000) { app.engine.runtime.first { it.turns[id] == null && app.repository.data.value.runs.count { run -> run.chatId == id && run.status != "running" } == runs } }
            assertTrue(app.engine.send(id, "Save a todo for the trip and plan it"))
            finished(1)
            val asked = app.repository.data.value.chats.first { it.id == id }.messages.last()
            assertEquals(app.engine.runtime.value.error, "The todo is saved.\n\nWhich day?", asked.content)
            assertEquals(listOf("Saturday", "Sunday"), asked.question!!.getValue("options").jsonArray.map { it.jsonObject.text("label") })
            assertEquals("every mixed call receives a refusal before any dispatch", 2, Regex("QUESTION_MIXED").findAll(requests[2]).count())
            val run = app.repository.data.value.runs.last { it.chatId == id }
            assertEquals("needs_user", run.status); assertTrue(run.partial, run.partial.contains("Saturday"))
            // What a new start of Melo reads: the question, and the work before it.
            val stored = LocalStorage(app).load()
            assertEquals(asked, stored.chats.first { it.id == id }.messages.last())
            assertEquals(64, stored.askedWork.getValue(id).text("scope").length)
            assertFalse(stored.askedWork.getValue(id).toString().contains("fixture-local-only"))
            assertEquals(asked.id, stored.askedWork.getValue(id).text("messageId")); assertTrue(stored.askedWork.getValue(id).toString().contains("todo_create"))
            assertFalse("the work stays on this phone", MeloJson.encodeToString(app.repository.snapshot()).contains("askedWork"))

            app.repository.editChat(id) { it.copy(title = "Asking fixture") }
            ui.onAllNodesWithText("总览").onLast().performClick()
            ui.onAllNodesWithText("对话").onLast().performClick()
            ui.waitUntil(10_000) { ui.onAllNodesWithText("Asking fixture").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithText("Asking fixture").performClick()
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("chat-choice").fetchSemanticsNodes().size == 2 }
            ui.onNodeWithText("推荐").assertIsDisplayed(); ui.onNodeWithText("Quieter").assertIsDisplayed()
            // Node lookup waits for Compose, so do it on the instrumentation
            // thread. Read uncut positions and sizes together on the UI thread.
            val prompt = ui.onNodeWithText("Which day?", substring = true).fetchSemanticsNode()
            val choices = ui.onNodeWithTag("chat-choices").fetchSemanticsNode()
            val actions = ui.onNodeWithText("朗读").fetchSemanticsNode()
            ui.runOnIdle {
                for (node in listOf(prompt, choices, actions)) {
                    assertTrue(node.layoutInfo.isPlaced)
                    assertTrue(node.size.height > 0)
                }
                val top = choices.positionInRoot.y
                assertTrue("the answers stand below the question", top >= prompt.positionInRoot.y + prompt.size.height)
                assertTrue("the answers stand before the message actions", top + choices.size.height <= actions.positionInRoot.y)
            }
            picture("question")
            // The keyboard may cover the end of the conversation.
            ui.onNodeWithTag("composer").performTextInput("my own notes")
            ui.onNodeWithText("Saturday").performScrollTo().assertIsDisplayed()
            ui.onNodeWithText("Sunday").performScrollTo().performClick()
            ui.waitUntil(20_000) { app.repository.data.value.chats.first { it.id == id }.messages.any { it.role == "user" && it.content == "Sunday" } }
            finished(2)
            assertTrue("the next turn is given the earlier steps", requests[3].contains("todo_create") && requests[3].contains("1. Saturday | 2. Sunday"))
            assertEquals("the todo is not saved twice", 1, app.organizer.data.value.core.todos.size)
            val answer = app.repository.data.value.chats.first { it.id == id }.messages.last()
            assertEquals(long + "Sunday it is; the todo was already saved.", answer.content.trim())
            assertNull(app.repository.data.value.askedWork[id])
            // Nobody scrolled: the end of the long answer comes into view with what to say next.
            ui.waitUntil(20_000) { runCatching { ui.onNodeWithText("Make it Saturday").assertIsDisplayed() }.isSuccess }
            picture("next")
            ui.onNodeWithText("接下来可以说").assertExists(); ui.onNodeWithTag("composer").assertTextContains("my own notes")
            app.repository.change { it.copy(settings = it.settings.copy(suggestNext = false)) }
            ui.waitUntil(10_000) { ui.onAllNodesWithTag("chat-choices").fetchSemanticsNodes().isEmpty() }

            // While the plans the user asked for are being written, the user reads further up: the page stays there.
            assertTrue(app.engine.send(id, "Give me three plans to get there, do nothing yet"))
            ui.waitUntil(20_000) { runCatching { ui.onNodeWithText("Give me three plans to get there, do nothing yet").assertIsDisplayed() }.isSuccess }
            repeat(3) { ui.onNodeWithTag("chat-timeline").performTouchInput { swipeDown() } }
            finished(3)
            Thread.sleep(1500); ui.waitForIdle()
            assertTrue("the page stays where the user reads", runCatching { ui.onNodeWithTag("chat-choices").assertIsDisplayed() }.isFailure)
            // The plus takes an answer into the composer, before what is written there.
            ui.onNodeWithTag("chat-timeline").performScrollToNode(hasText("Which plan?", substring = true))
            ui.waitUntil(20_000) { ui.onAllNodesWithTag("chat-choice-extend").fetchSemanticsNodes().size == 3 }
            ui.onAllNodesWithTag("chat-choice-extend")[0].performScrollTo().performClick()
            ui.onAllNodesWithTag("chat-choice-extend")[2].performScrollTo().performClick()
            ui.onNodeWithTag("composer").assertTextContains("By bike + my own notes")
            ui.onNodeWithTag("composer").performTextInput(", today")
            ui.onNodeWithTag("composer").assertTextContains("By bike + my own notes, today")
            ui.onNodeWithText("点一下就按它做；点 ＋ 加上你的条件，也可以直接打字").performScrollTo()
            picture("plans")
            ui.onNodeWithContentDescription("发送").performClick()
            finished(4)
            val chosen = app.repository.data.value.chats.first { it.id == id }.messages.takeLast(2).map { it.content.trim() }
            assertEquals(listOf("By bike + my own notes, today", "By bike, as you noted."), chosen)
            assertEquals("the chosen plan is carried out in the same turn", listOf("Trip", "By bike"), app.organizer.data.value.core.todos.map { it.title })
            assertTrue("the model knows the answers and their order", requests.last().contains("1. By train | 2. By bus | 3. By bike"))
        }
    }
}
