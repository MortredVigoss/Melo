package com.melo.android

import android.app.KeyguardManager
import android.app.UiAutomation
import android.os.Build
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.melo.android.data.*
import com.melo.android.device.DeviceAccess
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import org.junit.*
import org.junit.Assert.*

/** Explicitly authorized, opt-in physical acceptance; never part of ordinary CI. */
class MediaHandoffPhoneSmokeTest {
    @Test fun userApprovedEpisodeOpensThroughProductionChat() = runBlocking {
        Assume.assumeTrue(InstrumentationRegistry.getArguments().getString("phoneMediaSmoke") == "true")
        check(Build.MODEL == "SM-F956B" && !Build.FINGERPRINT.contains("generic")) { "This acceptance is scoped to the user's Fold6" }
        val app = ApplicationProvider.getApplicationContext<MeloApplication>()
        check(!app.getSystemService(KeyguardManager::class.java).isKeyguardLocked) { "Unlock the phone before this acceptance" }
        InstrumentationRegistry.getInstrumentation().getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        app.engine.initialize().join(); withTimeout(15_000) { app.engine.runtime.first { it.initialized } }
        val savedRunId = InstrumentationRegistry.getArguments().getString("mediaEvidenceRunId")
        // Instrumentation restarts the target process, which disconnects Samsung's
        // existing service binding. Allow the authorized UI rebind before sending.
        if (savedRunId == null) withTimeout(60_000) { while (DeviceAccess.service == null) delay(100) }
        val state = app.repository.data.value
        val connection = state.settings.connections.single { it.id == state.settings.activeConnection }
        check(connection.model == "us.anthropic.claude-opus-5-5" && connection.protocol == "anthropic")
        check(state.settings.agentRuntime["search"]?.jsonObject?.text("backend") == "http") { "Configure the user's Search backend first" }
        val id = savedRunId?.let { value -> state.runs.single { it.id == value }.chatId } ?: app.repository.newChat()
        if (savedRunId == null) app.repository.editChat(id) { it.copy(phoneUseEnabled = true) }
        java.io.File(app.filesDir, "media-handoff-phone-result.json").writeText(buildJsonObject { put("chatId", id); put("status", "running") }.toString())
        if (savedRunId == null) withContext(Dispatchers.Main) { assertTrue(app.engine.send(id,
            "先在网页上搜索 Fuji_玫瑰叔讲《天龙八部》第2集，核对作者、系列和集数后，再用哔哩哔哩打开该具体视频。不要在 App 里搜索，不要关闭或更改已有导航，暂时不要自动返回原来的 App。先以打开正确视频为准，不承诺后台播放。")) }
        try {
            withTimeout(180_000) { while (app.engine.runtime.value.turns.containsKey(id)) delay(100) }
            val saved = app.repository.data.value
            val run = saved.runs.last { it.chatId == id && (savedRunId == null || it.id == savedRunId) }
            val device = saved.deviceRuns.lastOrNull { it.taskContext?.chatId == id }
            val operations = run.sharedScene?.get("operations")?.jsonArray.orEmpty().map { it.jsonObject }
            // SharedScene intentionally strips native URLs. Assert against the
            // original local dispatch artifact, never weaken it to a Search hit.
            val traceDirectory = withTimeout(15_000) {
                var found: java.io.File? = null
                while (found == null) {
                    found = java.io.File(app.filesDir, "traces").listFiles()?.singleOrNull { directory ->
                        runCatching { MeloJson.parseToJsonElement(java.io.File(directory, "manifest.json").readText()).jsonObject.text("runId") == run.id }.getOrDefault(false)
                    }
                    if (found == null) delay(100)
                }
                found
            }
            val dispatched = java.io.File(traceDirectory, "events.jsonl").readLines().filter(String::isNotBlank)
                .map { MeloJson.parseToJsonElement(it).jsonObject }.filter { it.text("type") == "tool.dispatch.started" && it["data"]?.jsonObject?.text("name") == "phone_action" }
                .map { row -> MeloJson.parseToJsonElement(java.io.File(traceDirectory, row["data"]!!.jsonObject.text("contentRef")).readText()).jsonObject }
            val report = buildJsonObject {
                put("chatId", id); put("runId", run.id); put("status", run.status); put("model", run.reportedModel ?: run.requestedModel)
                put("mode", if (savedRunId == null) "fresh-task" else "saved-local-evidence")
                put("startedAt", run.startedAt); put("finishedAt", run.finishedAt)
                put("deviceStatus", device?.status.orEmpty()); put("actions", JsonArray(device?.steps.orEmpty().map { JsonPrimitive(it.action) }))
                put("tools", JsonArray(operations.map { JsonPrimitive(it.text("name")) }))
                put("openedLinks", JsonArray(dispatched.filter { it.text("action") == "open_link" }.map { it.getValue("url") }))
                put("stopReason", run.sharedScene?.text("stopReason").orEmpty())
            }
            java.io.File(app.filesDir, "media-handoff-phone-result.json").writeText(report.toString())
            assertEquals(report.toString(), "completed", run.status)
            assertEquals("achieved", device?.status)
            val search = operations.indexOfFirst { it.text("name") == "web_search" && it.text("status") == "completed" }
            val action = operations.indexOfFirst { it.text("name") in setOf("phone_action", "phone_workflow") && it.text("status") == "completed" }
            assertTrue("Web search must precede device work", search >= 0 && action > search)
            assertTrue(device!!.steps.any { it.action == "open_link" })
            assertFalse(device.steps.any { it.action in setOf("open_app", "list_apps", "type_text", "submit_input", "back", "home") })
            assertTrue(report["openedLinks"].toString().contains("BV13U4y1s7zE"))
        } finally {
            withContext(Dispatchers.Main) { if (app.engine.runtime.value.turns.containsKey(id)) app.engine.cancel(id) }
        }
    }
}
