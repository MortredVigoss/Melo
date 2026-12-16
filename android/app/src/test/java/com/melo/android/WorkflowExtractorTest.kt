package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.Assert.*
import org.junit.Test

class WorkflowExtractorTest {
    private val env = CacheEnvironment("outer", mapOf("com.android.settings" to 1L))
    private fun args(action: String, vararg pairs: Pair<String, Any>) = buildJsonObject {
        put("action", action)
        for ((k, v) in pairs) when (v) {
            is String -> put(k, v)
            is Boolean -> put(k, v)
            is Int -> put(k, v)
        }
    }
    private fun node(id: String, viewId: String, text: String = "", desc: String = "", editable: Boolean = false) = buildJsonObject {
        put("node_id", id); put("view_id", viewId); put("text", text); put("description", desc)
        put("class_name", if (editable) "android.widget.EditText" else "android.widget.Button")
        put("enabled", true); put("editable", editable); put("clickable", true)
    }
    private fun screen(pkg: String = "com.android.settings", id: String = "s1", nodes: List<JsonObject> = emptyList(), verified: Boolean = false) = DeviceToolResult(buildJsonObject {
        put("ok", true); put("screen_id", id); put("package_name", pkg); put("target_package", pkg); put("window_title", "Settings"); put("stable", true)
        if (verified) put("verification", "visible_facts")
        put("nodes", JsonArray(nodes))
    })

    @Test fun extractsEffectiveStepsDroppingFailuresObservationsAndBacktracking() {
        val searchBtn = node("n1", "com.android.settings:id/search_bar", desc = "Search settings")
        val wrongBtn = node("n2", "com.android.settings:id/wrong_item", text = "Wrong")
        val inputBox = node("n3", "com.android.settings:id/search_src_text", editable = true)
        val sHome = screen(id = "s1", nodes = listOf(searchBtn, wrongBtn))
        val sWrong = screen(id = "s2", nodes = listOf(wrongBtn))
        val sSearch = screen(id = "s3", nodes = listOf(inputBox))
        val sResults = screen(id = "s4", nodes = listOf(node("n4", "com.android.settings:id/title", text = "Bluetooth")))

        val trace = listOf(
            RawToolStep(args("open_app", "package_name" to "com.android.settings"), null, sHome),
            RawToolStep(args("observe"), sHome.data, sHome),
            // Dead-end tap followed by back -> should be dropped!
            RawToolStep(args("tap", "screen_id" to "s1", "node_id" to "n2"), sHome.data, sWrong),
            RawToolStep(args("back", "screen_id" to "s2"), sWrong.data, sHome),
            // Failed tap -> should be dropped!
            RawToolStep(args("tap", "screen_id" to "s1", "node_id" to "n99"), sHome.data, DeviceToolResult.error("missing", "stale_target")),
            // Clean forward path
            RawToolStep(args("tap", "screen_id" to "s1", "node_id" to "n1"), sHome.data, sSearch),
            RawToolStep(args("type_text", "screen_id" to "s3", "node_id" to "n3", "text" to "Bluetooth", "submit" to true), sSearch.data, DeviceToolResult(JsonObject(sResults.data + ("submitted" to JsonPrimitive(true))))),
            RawToolStep(args("finish", "outcome" to "achieved", "screen_id" to "s4", "expected_package" to "com.android.settings", "visible_text" to "Bluetooth"), sResults.data, screen(id = "s4", nodes = listOf(node("n4", "com.android.settings:id/title", text = "Bluetooth")), verified = true)),
        )

        val draft = WorkflowExtractor.extractEffectiveSteps(trace)
        assertNotNull(draft)
        assertEquals(listOf("open_app", "tap", "type_text", "submit_input"), draft!!.steps.map { it.action })
        assertEquals(listOf("Bluetooth"), draft.literals)
        assertEquals("com.android.settings", draft.steps[0].expect?.packageName)
        assertEquals("Bluetooth", draft.completion.visibleText)
    }

    @Test fun coordinateTapsAreNeverSavedAsWorkflows() {
        val sHome = screen(id = "s1")
        val trace = listOf(
            RawToolStep(args("open_app", "package_name" to "com.android.settings"), null, sHome),
            RawToolStep(args("tap", "screen_id" to "s1", "x" to 200, "y" to 300), sHome.data, sHome),
        )
        assertNull(WorkflowExtractor.extractEffectiveSteps(trace))
    }

    @Test fun localExtractionParameterizesAllInputAndNeedsVerifiedCompletionWithoutAnyModelCall() = runBlocking {
        val searchBtn = node("n1", "com.android.settings:id/search_bar", desc = "Search settings")
        val inputBox = node("n3", "com.android.settings:id/search_src_text", editable = true)
        val sHome = screen(id = "s1", nodes = listOf(searchBtn))
        val sSearch = screen(id = "s2", nodes = listOf(inputBox))
        val sResults = screen(id = "s3", nodes = listOf(node("n4", "com.android.settings:id/title", text = "Bluetooth")), verified = true)
        val trace = listOf(
            RawToolStep(args("open_app", "package_name" to "com.android.settings"), null, sHome),
            RawToolStep(args("tap", "screen_id" to "s1", "node_id" to "n1"), sHome.data, sSearch),
            RawToolStep(args("type_text", "screen_id" to "s2", "node_id" to "n3", "text" to "Bluetooth"), sSearch.data, sResults),
            RawToolStep(args("finish", "outcome" to "achieved", "screen_id" to "s3", "expected_package" to "com.android.settings", "visible_text" to "Bluetooth"), sResults.data, sResults),
        )

        MockWebServer().use { server ->
            server.start()
            val extracted = WorkflowExtractor.extract(trace, "scope-1", "run-1", env)
            assertNotNull(extracted)
            assertTrue(extracted!!.name.matches(Regex("[a-z][a-z0-9_]{1,47}")))
            assertTrue(extracted.description.contains("com.android.settings"))
            assertEquals(listOf("input_1"), extracted.parameters)
            assertEquals("input_1", extracted.steps[2].parameter)
            assertEquals("", extracted.steps[2].text)
            assertEquals("input_1", extracted.completion.parameter)
            assertFalse(MeloJson.encodeToString(extracted).contains("Bluetooth"))
            assertFalse(extracted.description.contains("Search settings"))
            assertEquals(0, server.requestCount)
            assertNull(WorkflowExtractor.extract(trace, "scope-1", "run-2", env, existing = listOf(extracted)))
            assertNull(WorkflowExtractor.extract(trace.dropLast(1), "scope-1", "run-3", env))
            assertNull(WorkflowExtractor.extract(trace + trace[1], "scope-1", "run-4", env))
            val failed = RawToolStep(args("tap"), sHome.data,
                DeviceToolResult(buildJsonObject { put("ok", false); put("effect_state", "applied") }))
            assertNull(WorkflowExtractor.extract(trace.take(1) + failed + trace.drop(1), "scope-1", "run-5", env))
            assertEquals(0, server.requestCount)
        }
    }

    @Test fun scriptRunnerStopsImmediatelyWithStuckMessageAndCurrentScreenOnExpectMismatch() = runBlocking {
        val step1 = ScriptStep("open_app", "com.android.settings", expect = StepExpect(packageName = "com.android.settings", text = "Settings"))
        val step2 = ScriptStep("tap", "com.android.settings", selector = NodeSelector(viewId = "com.android.settings:id/search"))
        val script = DeviceScript(
            name = "settings_search",
            description = "Search Android Settings",
            goalTemplate = "Search Android Settings",
            steps = listOf(step1, step2),
            completion = ScriptAssertion("com.android.settings"),
            verified = true,
            environment = env,
        )
        val popupScreen = screen(pkg = "com.popup.ad", id = "s-popup", nodes = listOf(node("ad", "ad:id/close", text = "Update now")))
        val executed = mutableListOf<String>()
        val replay = ScriptRunner(execute = { call ->
            executed += call.text("action")
            popupScreen
        }, completionTimeoutMs = 100).run(script, emptyMap())

        assertEquals("blocked", replay.outcome.status)
        assertEquals(1, replay.failedStep)
        assertTrue(replay.outcome.error.orEmpty().startsWith("stuck at step 1 (open_app)"))
        assertEquals("s-popup", replay.lastScreen?.data?.text("screen_id"))
        assertEquals(listOf("open_app"), executed) // step 2 never executed
    }

    @Test fun unsuccessfulAppliedStepAndUserRefusalMustNotBeRepeated() = runBlocking {
        for (code in listOf("stale_screen", "user_declined")) {
            val actions = mutableListOf<String>()
            val tap = ScriptStep("tap", "com.android.settings", selector = NodeSelector(viewId = "button"))
            val script = DeviceScript(name = "button", goalTemplate = "Activate button", steps = listOf(tap),
                completion = ScriptAssertion("com.android.settings", visibleText = "After"))
            val result = ScriptRunner(execute = { call ->
                actions += call.text("action")
                if (call.text("action") == "observe") screen(id = "s", nodes = listOf(node("n","button")))
                else DeviceToolResult(buildJsonObject {
                    put("ok", false)
                    put("code", code)
                    if (code == "stale_screen") put("effect_state", "applied")
                })
            }).run(script, emptyMap())
            assertEquals(1, actions.count { it == "tap" })
            if (code == "user_declined") {
                assertEquals("needs_user", result.outcome.status)
                assertEquals(listOf("observe", "tap"), actions)
                assertNull(result.lastScreen)
            } else assertTrue(result.unsafeToResume)
        }
    }

    @Test fun savedStepsCannotBypassNativeIntentChecksOrRunUnverifiedPrograms() = runBlocking {
        for (action in listOf("intent", "open_link", "shell", "handoff")) {
            val script = DeviceScript(name = "Unsafe", goalTemplate = "External action",
                steps = listOf(ScriptStep(action, "fixture.app", text = "https://fixture.invalid")),
                completion = ScriptAssertion("fixture.app", visibleText = "Done"))
            var requested = 0
            val rejected = runCatching {
                ScriptRunner({ requested++; screen(id = "unused") }).run(script, emptyMap())
            }
            assertTrue(action, rejected.isFailure)
            assertEquals(0, requested)
            assertNull(WorkflowExtractor.extractEffectiveSteps(listOf(
                RawToolStep(args("open_app", "package_name" to "fixture.app"), null, screen(id = "launch")),
                RawToolStep(args(action, "url" to "https://fixture.invalid"), null, screen(id = "external")),
                RawToolStep(args("home"), null, screen(id = "s3")),
                RawToolStep(args("finish", "outcome" to "achieved", "visible_text" to "Done"), null, screen(id = "s4", verified = true)),
            )))
        }
    }
}
