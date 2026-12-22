package com.melo.android

import android.os.Build
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.test.core.app.ApplicationProvider
import com.melo.android.data.*
import com.melo.android.data.Connection
import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import java.io.File
import android.graphics.Bitmap

class TaskCacheFlowTest {
    @get:Rule val ui = createAndroidComposeRule<MainActivity>()
    private val app get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private var before: AppData? = null
    private val environment = CacheEnvironment("fixture-layout", mapOf("fixture.test.settings" to 1L))
    private val cacheScope: String get() {
        val data = app.repository.data.value
        val context = resolveStandaloneDeviceContext(data, { app.repository.instructions(it, data) })
        return workflowScope(null, context.connection, 0, context.instructions)
    }

    @Before fun prepareFixtureOnlyOnEmulator() = runBlocking {
        assumeTrue(Build.FINGERPRINT.contains("generic") || Build.MODEL.contains("sdk_gphone"))
        withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        before = app.repository.data.value
        app.repository.change { it.copy(deviceScripts = emptyList()) }
        Unit
    }
    @After fun restoreFixture() = runBlocking {
        if (before != null) {
            withContext(Dispatchers.Main) { app.deviceAgent.cancel() }
            withTimeout(15_000) { while (app.deviceAgent.runtime.value.running) delay(50) }
            app.repository.change { before!! }
        }
        Unit
    }
    private fun args(action: String, vararg fields: Pair<String, String>) = buildJsonObject { put("action", action); fields.forEach { put(it.first, it.second) } }
    private fun screen(action: String) = DeviceToolResult(buildJsonObject {
        put("ok", true); put("screen_id", "fixture-screen"); put("window_id", 17); put("window_title", "Fixture"); put("package_name", "fixture.test.settings"); put("stable", true)
        if (action == "open_app") { put("target_package", "fixture.test.settings"); put("launch_dispatched", true) }
        put("nodes", buildJsonArray {
            add(buildJsonObject { put("node_id", "n1"); put("text", "Ready"); put("enabled", true) })
            add(buildJsonObject { put("node_id", "n2"); put("text", "Target"); put("view_id", "fixture.test.settings:id/target"); put("enabled", true); put("clickable", true) })
        })
    })
    private open inner class FixtureDevice : DeviceExecutor {
        var taps = 0; var ended = false
        var cacheEnvironment = environment
        override fun cacheEnvironment(displayId: Int, packages: Set<String>) = cacheEnvironment
        override suspend fun begin(displayId: Int, screenshots: Boolean) { }
        override suspend fun execute(arguments: JsonObject): DeviceToolResult { if (arguments.text("action") == "tap") taps++; return screen(arguments.text("action")) }
        override fun end() { ended = true }
    }
    private fun call(id: String, arguments: JsonObject) = PhoneLoopFixture.call(id, arguments)
    private fun queueProbe(server: MockWebServer) {
        server.enqueue(call("observe", args("observe")))
        server.enqueue(call("open", args("open_app", "package_name" to "fixture.test.settings")))
        server.enqueue(call("finish", args("finish", "outcome" to "achieved", "summary" to "Fixture verified", "screen_id" to "fixture-screen", "expected_package" to "fixture.test.settings", "visible_text" to "Ready")))
        server.enqueue(PhoneLoopFixture.answer("Fixture verified"))
        // Verified screen.shows ends the task after the answer, with no reviewer call.
    }
    private suspend fun connection(server: MockWebServer) {
        val connection = Connection(name = "Task Cache local HTTP fixture", endpoint = server.url("/model").toString(), model = "fixture", stream = false)
        app.repository.saveConnection(connection, "fixture-key")
        app.repository.change { it.copy(settings = it.settings.copy(activeConnection = connection.id)) }
    }
    private suspend fun run(goal: String, device: DeviceExecutor = FixtureDevice(), scriptId: String? = null): DeviceRun {
        val ids = app.repository.data.value.deviceRuns.map { it.id }.toSet()
        withContext(Dispatchers.Main) { assertTrue(app.deviceAgent.start(goal, 0, false, device, scriptId = scriptId)) }
        withTimeout(20_000) { while (app.deviceAgent.runtime.value.running || app.repository.data.value.deviceRuns.none { it.id !in ids && it.goal == goal && it.status != "running" }) delay(40) }
        return app.repository.data.value.deviceRuns.last { it.id !in ids && it.goal == goal }
    }
    private fun cached(goal: String = "Fixture ${newId()}", steps: List<ScriptStep> = listOf(ScriptStep("open_app", "fixture.test.settings"))) = DeviceScript(
        name = "Fixture cache", goalTemplate = goal, steps = steps, completion = ScriptAssertion("fixture.test.settings", "Fixture", "Ready"), scope = cacheScope, verified = true, environment = environment)

    @Test fun openedAppIsPublishedBeforeNextModelRequestAndSurvivesTaskFailure() = runBlocking {
        MockWebServer().use { server ->
            var persistedBeforeNextRequest = false
            var calls = 0
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (++calls) {
                    1 -> call("open", args("open_app", "package_name" to "fixture.test.settings"))
                    else -> {
                        persistedBeforeNextRequest = app.repository.data.value.deviceScripts.any {
                            it.steps.size == 1 && it.steps.single().action == "open_app" && it.completion.packageName == "fixture.test.settings"
                        }
                        call("blocked", args("finish", "outcome" to "blocked", "summary" to "Search unavailable after opening app"))
                    }
                }
            }
            server.start(); connection(server)
            val goal = "Open fixture then search unavailable content ${newId()}"
            val failed = run(goal)
            assertEquals("blocked", failed.status)
            assertTrue("Verified open_app must be persisted before another model request, regardless of the overall task", persistedBeforeNextRequest)
            val action = app.repository.data.value.deviceScripts.single()
            assertTrue(action.verified); assertEquals(failed.id, action.sourceRunId)
            assertNotEquals(goal, action.goalTemplate)
            assertNull(failed.cacheId)
            val reopened = Repository(app).also { it.initialize() }
            assertNotNull(reopened.data.value.deviceScripts.find { it.id == action.id })
            app.repository.change { it.copy(settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
            val reused = run(action.goalTemplate, scriptId = action.id)
            assertEquals("achieved", reused.status); assertEquals(0, reused.modelRequests)
            assertEquals(2, server.requestCount)
        }
    }
    // 2026-11-10. A finished task closes its trace after it has given the device back (a file listing
    // and a Core call, longer the more runs are stored). A task started in that moment was refused with
    // "已有手机操作任务在运行" although the screen already showed the device as free; in the full suite
    // this failed whichever test came next (openedAppIsPublished... about one run in seven).
    @Test fun aTaskStartsTheMomentThePreviousOneIsShownAsFinished() = runBlocking {
        val goal = "Open the fixture settings ${newId()}"
        val recipe = cached(goal)
        app.repository.change { it.copy(deviceScripts = listOf(recipe)) }
        repeat(6) { round ->
            withContext(Dispatchers.Main.immediate) {
                assertTrue("round $round: the device is shown as free", !app.deviceAgent.runtime.value.running)
                assertTrue("round $round: so the next task starts · ${app.deviceAgent.runtime.value.error}", app.deviceAgent.start(goal, 0, false, FixtureDevice(), scriptId = recipe.id))
                // Resumes in the same main-thread turn in which the task reports that it is no longer running.
                app.deviceAgent.runtime.first { !it.running }
            }
        }
        withTimeout(10_000) { while (app.repository.data.value.deviceRuns.count { it.goal == goal && it.status == "achieved" } < 6) delay(40) }
        assertEquals("every round replayed the cached script without a model", 0, app.repository.data.value.deviceRuns.filter { it.goal == goal }.sumOf { it.modelRequests ?: 0 })
    }
    @Test fun checkpointPersistsReusableSubflowWhileTheRemainingTaskIsBlocked() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(call("open", args("open_app", "package_name" to "fixture.test.settings")))
            server.enqueue(call("tap", args("tap", "screen_id" to "fixture-screen", "node_id" to "n2")))
            server.enqueue(call("checkpoint", args("checkpoint", "goal" to "Open fixture target", "screen_id" to "fixture-screen", "expected_package" to "fixture.test.settings", "visible_text" to "Ready")))
            server.enqueue(call("blocked", args("finish", "outcome" to "blocked", "summary" to "The remaining task failed")))
            server.start(); connection(server)
            val failed = run("Open fixture target then do unavailable work ${newId()}")
            assertEquals("blocked", failed.status); assertEquals(4, failed.modelRequests)
            val script = app.repository.data.value.deviceScripts.single { it.cacheKind == "subflow" }
            assertEquals(listOf("open_app", "tap"), script.steps.map { it.action })
            assertEquals(2, failed.learnedScriptIds.size)
            val encoded = MeloJson.encodeToString(script)
            assertFalse(encoded.contains("fixture-screen")); assertFalse(encoded.contains("node_id"))
            app.repository.change { it.copy(settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
            val device = FixtureDevice()
            val replay = run(script.goalTemplate, device, script.id)
            assertEquals("achieved", replay.status); assertEquals(0, replay.modelRequests); assertEquals(1, device.taps)
            assertEquals(4, server.requestCount)
        }
    }
    @Test fun failedOrUnobservedLaunchCannotPublishAnAction() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(call("open", args("open_app", "package_name" to "fixture.test.settings")))
            server.start(); connection(server)
            val failed = run("Launch failed fixture ${newId()}", object : FixtureDevice() {
                override suspend fun execute(arguments: JsonObject) = DeviceToolResult.error("No observed foreground", "foreground_window_unavailable")
            })
            assertNotEquals("achieved", failed.status); assertTrue(app.repository.data.value.deviceScripts.isEmpty()); assertEquals(1, server.requestCount)
        }
    }
    @Test fun publishingPartsCannotResurrectDeletedOrEditedRecipesOrChangeParentStatus() = runBlocking {
        val action = cached("Open app fixture.test.settings").copy(cacheKind = "action", completion = ScriptAssertion("fixture.test.settings"))
        val run = DeviceRun(goal = "A larger task", connectionName = "fixture")
        app.repository.change { it.copy(deviceScripts = listOf(action), deviceRuns = it.deviceRuns + run) }
        app.repository.editDeviceScript(action, action.copy(name = "User edited"))
        assertNull(app.repository.publishVerifiedScript(action, run.id, listOf(action)))
        assertEquals("User edited", app.repository.data.value.deviceScripts.single().name)
        app.repository.deleteDeviceScript(action.id)
        assertNull(app.repository.publishVerifiedScript(action, run.id, listOf(action)))
        assertTrue(app.repository.data.value.deviceScripts.isEmpty())
        assertEquals("running", app.repository.data.value.deviceRuns.find { it.id == run.id }!!.status)
    }
    @Test fun explicitLegacyRecipeRevalidatesBeforeSavingAndReplayingOffline() = runBlocking {
        val goal = "Legacy exact fixture ${newId()}"; val legacy = cached(goal).copy(environment = null)
        app.repository.change { it.copy(deviceScripts = listOf(legacy), settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
        assertNull(app.repository.data.value.deviceScripts.single().environment)
        val first = run(goal, scriptId = legacy.id)
        assertEquals(first.error, "achieved", first.status); assertEquals("manual", first.executionMode); assertEquals(legacy.id, first.scriptId); assertEquals(0, first.modelRequests)
        assertEquals(environment, app.repository.data.value.deviceScripts.single().environment)
        val second = run(goal, scriptId = legacy.id)
        assertEquals("achieved", second.status); assertEquals("manual", second.executionMode); assertEquals(legacy.id, second.scriptId); assertEquals(0, second.modelRequests)
    }
    @Test fun legacyRevalidationPinsTheInitialPostureAndStopsBeforeASecondEffect() = runBlocking {
        val goal = "Legacy posture fixture ${newId()}"
        val click = ScriptStep("tap", "fixture.test.settings", "Fixture", NodeSelector(viewId = "fixture.test.settings:id/target"))
        val legacy = cached(goal, listOf(ScriptStep("open_app", "fixture.test.settings"), click, click)).copy(environment = null)
        app.repository.change { it.copy(deviceScripts = listOf(legacy), settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
        val device = object : FixtureDevice() {
            override suspend fun execute(arguments: JsonObject): DeviceToolResult {
                val result = super.execute(arguments)
                if (arguments.text("action") == "tap") cacheEnvironment = environment.copy(layout = "new-posture")
                return result
            }
        }
        val result = run(goal, device, legacy.id)
        assertNotEquals("achieved", result.status); assertEquals(1, device.taps); assertEquals(0, result.modelRequests)
        assertNull(app.repository.data.value.deviceScripts.single().environment)
    }
    @Test fun failedLegacyValidationAndKnownIncompatibleLayoutsAreNeverTrusted() = runBlocking {
        val goal = "Legacy failure fixture ${newId()}"; val legacy = cached(goal).copy(environment = null)
        app.repository.change { it.copy(deviceScripts = listOf(legacy)) }
        val failed = run(goal, object : FixtureDevice() {
            override suspend fun execute(arguments: JsonObject) = DeviceToolResult.error("Fixture target not visible", "stale_target")
        }, scriptId = legacy.id)
        assertNotEquals("achieved", failed.status); assertNull(app.repository.data.value.deviceScripts.single().environment)
        val known = cached(goal).copy(environment = environment.copy(layout = "other-fold-posture"))
        assertFalse(environment.supports(known))
        assertFalse(environment.supports(legacy))
        for (layout in listOf("", "hinge-pending")) assertFalse(environment.copy(layout = layout).supports(cached(goal)))
    }
    @CoreFlow @Test fun unifiedProbePersistsAVerifiedWorkflowForExplicitOfflineReplay() = runBlocking {
        MockWebServer().use { server ->
            queueProbe(server); server.start(); connection(server)
            val goal = "Open fixture settings ${newId()}"
            val probe = run(goal)
            assertEquals(probe.error, "achieved", probe.status); assertEquals("unified", probe.executionMode); assertEquals(4, probe.modelRequests); assertEquals(4, server.requestCount)
            val recipe = app.repository.data.value.deviceScripts.single { it.sourceRunId == probe.id && it.cacheKind == "subflow" }
            assertTrue(recipe.verified); assertEquals(probe.cacheId, recipe.id)
            assertEquals(1, app.repository.data.value.deviceScripts.count { it.cacheKind == "action" && it.sourceRunId == probe.id })
            assertFalse(MeloJson.encodeToString(app.repository.snapshot()).contains(recipe.id))
            val reloaded = Repository(app).also { it.initialize() }
            assertEquals(recipe, reloaded.data.value.deviceScripts.single { it.id == recipe.id })
            app.repository.change { it.copy(settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
            val replay = run(goal, scriptId = recipe.id)
            assertEquals("achieved", replay.status); assertEquals("manual", replay.executionMode); assertEquals(recipe.id, replay.scriptId); assertEquals(0, replay.modelRequests)
            assertEquals("visible_facts", replay.verification); assertEquals(4, server.requestCount)
        }
    }
    @Test fun namedWorkflowIsChosenByTheOwningLoopWithoutASeparatePlannerOrDuplicateRecipe() = runBlocking {
        MockWebServer().use { server ->
            server.start(); connection(server)
            val recipe = cached("Open fixture app").copy(name = "open_fixture_app", cacheKind = "action",
                completion = ScriptAssertion("fixture.test.settings"))
            app.repository.change { it.copy(deviceScripts = listOf(recipe)) }
            server.enqueue(PhoneLoopFixture.workflow("replay",recipe.name))
            server.enqueue(PhoneLoopFixture.answer("Opened fixture app"))
            server.enqueue(PhoneLoopFixture.review(true,"replay"))
            val result = run("Open fixture app please")
            assertEquals(result.error, "achieved", result.status)
            assertEquals("unified", result.executionMode)
            assertEquals(recipe.id, result.scriptId)
            assertEquals(recipe.id, result.cacheId)
            assertEquals(3, result.modelRequests)
            assertEquals(3, server.requestCount)
            assertTrue(server.takeRequest().body.readUtf8().contains(recipe.name))
            val retained = app.repository.data.value.deviceScripts.single()
            assertEquals(recipe.id, retained.id)
            assertTrue(retained.verified)
            assertEquals(1, retained.hits)
        }
    }
    @Test fun innerAndOuterVariantsSurviveReopenAndEachHitWithoutAKeyOrModel() = runBlocking {
        val outer = cached()
        val innerEnvironment = environment.copy(layout = "fixture-inner-flat")
        val inner = outer.copy(id = newId(), environment = innerEnvironment)
        val seeded = DeviceRun(goal = inner.goalTemplate, connectionName = "fixture", status = "achieved", verification = "visible_facts")
        app.repository.change { it.copy(deviceScripts = listOf(outer), deviceRuns = it.deviceRuns + seeded, settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
        app.repository.commitDeviceOutcome(seeded, inner, listOf(outer), null)
        assertEquals(2, app.repository.data.value.deviceScripts.size)
        val reopened = Repository(app); reopened.initialize()
        assertEquals(2, reopened.data.value.deviceScripts.size)
        for ((env, expected) in listOf(environment to outer.id, innerEnvironment to inner.id)) {
            val device = FixtureDevice().apply { cacheEnvironment = env }
            assertFalse(env.supports(if (expected == outer.id) inner else outer))
            val result = run(outer.goalTemplate, device, expected)
            assertEquals("achieved", result.status); assertEquals("manual", result.executionMode)
            assertEquals(expected, result.scriptId); assertEquals(0, result.modelRequests)
            assertEquals(2, app.repository.data.value.deviceScripts.size); assertTrue(result.cacheLookupMs >= 0); assertTrue(result.cacheReplayMs >= 0)
        }
    }
    @Test fun postureChangeAfterOneClickStopsWithoutASecondEffectOrProbe() = runBlocking {
        val recipe = cached(steps = listOf(ScriptStep("tap", "fixture.test.settings", "Fixture", NodeSelector(text = "Target")),
            ScriptStep("tap", "fixture.test.settings", "Fixture", NodeSelector(text = "Target"))))
        app.repository.change { it.copy(deviceScripts = listOf(recipe), settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
        val device = object : FixtureDevice() {
            override suspend fun execute(arguments: JsonObject): DeviceToolResult {
                val result = super.execute(arguments)
                if (arguments.text("action") == "tap") cacheEnvironment = environment.copy(layout = "changed-posture")
                return result
            }
        }
        val result = run(recipe.goalTemplate, device, recipe.id)
        assertEquals("needs_user", result.status); assertEquals(1, device.taps); assertEquals(0, result.modelRequests)
        assertTrue(result.steps.any { it.code == "cache_environment_changed" })
    }
    @Test fun appUpdateExcludesTheOldWorkflowAndRequiresAControlledFreshProbe() = runBlocking {
        MockWebServer().use { server ->
            queueProbe(server); server.start(); connection(server)
            val recipe = cached("Open fixture settings").copy(name = "obsolete_fixture_script")
            app.repository.change { it.copy(deviceScripts = listOf(recipe)) }
            val device = FixtureDevice().apply { cacheEnvironment = environment.copy(appVersions = mapOf("fixture.test.settings" to 2L)) }
            assertFalse(device.cacheEnvironment.supports(recipe))
            val result = run(recipe.goalTemplate, device)
            assertEquals(result.error, "achieved", result.status)
            assertEquals("unified", result.executionMode)
            assertEquals(4, result.modelRequests); assertEquals(4, server.requestCount)
            assertFalse(server.takeRequest().body.readUtf8().contains(recipe.name))
            assertEquals(0, device.taps)
            assertEquals(setOf(1L, 2L), app.repository.data.value.deviceScripts.map { it.environment!!.appVersions.getValue("fixture.test.settings") }.toSet())
        }
    }
    @Test fun failedCacheAfterAPotentialWriteStopsWithoutAProbeOrSecondClick() = runBlocking {
        val recipe = cached(steps = listOf(
            ScriptStep("tap", "fixture.test.settings", "Fixture", NodeSelector(text = "Target")),
            ScriptStep("tap", "fixture.test.settings", "Fixture", NodeSelector(text = "Missing"), timeoutMs = 100),
        ))
        app.repository.change { it.copy(deviceScripts = listOf(recipe), settings = it.settings.copy(activeConnection = null, connections = emptyList())) }
        val device = FixtureDevice()
        val result = run(recipe.goalTemplate, device, recipe.id)
        assertEquals("needs_user", result.status); assertEquals(0, result.modelRequests); assertEquals(1, device.taps)
        assertTrue(app.repository.data.value.deviceScripts.single().invalidated)
    }
    @Test fun editingDuringReplayCannotMarkTheNewRevisionAsVerified() = runBlocking {
        val recipe = cached()
        app.repository.change { it.copy(deviceScripts = listOf(recipe)) }
        val entered = CompletableDeferred<Unit>(); val release = CompletableDeferred<Unit>()
        val device = object : FixtureDevice() {
            override suspend fun execute(arguments: JsonObject): DeviceToolResult { if (arguments.text("action") == "open_app") { entered.complete(Unit); release.await() }; return super.execute(arguments) }
        }
        val task = async { run(recipe.goalTemplate, device, recipe.id) }
        withTimeout(10_000) { entered.await() }
        app.repository.editDeviceScript(recipe, recipe.copy(name = "Edited during execution"))
        release.complete(Unit)
        assertNotEquals("achieved", task.await().status)
        val edited = app.repository.data.value.deviceScripts.single()
        assertEquals(2, edited.revision); assertEquals("Edited during execution", edited.name); assertFalse(edited.verified)
    }
    @Test fun deletingTheRunningScriptCancelsBeforeRemovingIt() = runBlocking {
        val recipe = cached(steps = listOf(ScriptStep("wait")))
        app.repository.change { it.copy(deviceScripts = listOf(recipe)) }
        val entered = CompletableDeferred<Unit>()
        val device = object : FixtureDevice() { override suspend fun execute(arguments: JsonObject): DeviceToolResult { entered.complete(Unit); awaitCancellation() } }
        val task = async { run(recipe.goalTemplate, device, recipe.id) }
        withTimeout(10_000) { entered.await() }
        app.deviceAgent.deleteScript(recipe.id)
        assertEquals("cancelled", task.await().status); assertTrue(device.ended); assertTrue(app.repository.data.value.deviceScripts.isEmpty())
    }
    @Test fun cacheLibraryEditsAndDeletesTheSavedRecipe() {
        val recipe = cached()
        runBlocking { app.repository.change { it.copy(deviceScripts = listOf(recipe)) } }
        ui.onAllNodesWithText("系统").onFirst().performClick()
        ui.onNodeWithText("手机控制设置与诊断").performClick()
        ui.onNodeWithText("已保存工作流 · 1").performClick()
        File(app.cacheDir, "task-cache-library-ui.png").outputStream().use { assertTrue(ui.onNodeWithTag("cache-library").captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)) }
        ui.onNodeWithTag("cache-edit-${recipe.id}").performClick()
        ui.onNodeWithTag("cache-name").performTextReplacement("Renamed fixture")
        val editedJson = JsonObject(MeloJson.encodeToJsonElement(recipe).jsonObject.filterKeys { it in setOf("goalTemplate", "parameters", "completion", "enabled") } +
            ("steps" to MeloJson.encodeToJsonElement(listOf(ScriptStep("wait", durationMs = 1500)))))
        ui.onNodeWithTag("cache-json").performTextReplacement(editedJson.toString())
        File(app.cacheDir, "task-cache-editor-ui.png").outputStream().use { assertTrue(ui.onNodeWithTag("cache-json").captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)) }
        ui.onNodeWithTag("cache-save").performClick()
        ui.waitUntil(10_000) { app.repository.data.value.deviceScripts.single().name == "Renamed fixture" }
        assertFalse(app.repository.data.value.deviceScripts.single().verified)
        assertEquals("wait", app.repository.data.value.deviceScripts.single().steps.single().action)
        assertEquals(1500, app.repository.data.value.deviceScripts.single().steps.single().durationMs)
        ui.onNodeWithText("待验证", substring = true).assertIsDisplayed()
        ui.onNodeWithTag("cache-delete-${recipe.id}").performClick()
        ui.onNodeWithTag("cache-confirm-delete").performClick()
        ui.waitUntil(10_000) { app.repository.data.value.deviceScripts.isEmpty() }
    }
    @Test fun nativeIcuSupportsTemplateBindings() {
        assertEquals(mapOf("query" to "WiFi"), GoalTemplate.bind("Search {{query}}", "Search WiFi"))
        assertEquals("{{b}}/literal", GoalTemplate.render("{{a}}/{{b}}", mapOf("a" to "{{b}}", "b" to "literal")))
    }
}
