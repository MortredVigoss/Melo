package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class DeviceTaskLoopTest {
    private fun args(action: String, vararg values: Pair<String, String>) = buildJsonObject {
        put("action", action)
        values.forEach { put(it.first, it.second) }
    }
    private fun screen(id: String = "s1", pkg: String = "fixture.app", text: String = "Ready") = DeviceToolResult(buildJsonObject {
        put("ok", true); put("screen_id", id); put("package_name", pkg); put("stable", true)
        put("nodes", buildJsonArray { add(buildJsonObject { put("node_id", "n1"); put("text", text) }) })
    })
    private fun finish(outcome: String = "achieved", id: String = "s1", text: String = "Ready", pkg: String = "fixture.app") =
        args("finish", "outcome" to outcome, "summary" to "Summary", "screen_id" to id, "expected_package" to pkg, "visible_text" to text)

    private fun fakeExecutor(block: suspend (JsonObject) -> DeviceToolResult) = object : DeviceExecutor {
        override suspend fun begin(displayId: Int, screenshots: Boolean) {}
        override fun end() {}
        override fun cacheEnvironment(displayId: Int, packages: Set<String>): CacheEnvironment? = null
        override suspend fun execute(arguments: JsonObject): DeviceToolResult = block(arguments)
    }

    @Test fun completionReobservesBeforeMarkingAchieved() = runBlocking {
        val executed = mutableListOf<String>()
        val session = DeviceActionSession(fakeExecutor { executed += it.text("action"); screen() }, "scope", DeviceRun(goal = "Ready page", connectionName = "fixture"), persist = {}, publish = {})
        assertTrue(session.execute(args("observe")).ok)
        val result = session.execute(finish())
        assertTrue(result.ok)
        assertEquals("visible_facts", result.data.text("verification"))
        assertEquals(listOf("observe", "observe"), executed)
    }

    @Test fun changedScreenCannotSatisfyAnOldCompletionClaim() = runBlocking {
        var count = 0
        val session = DeviceActionSession(fakeExecutor { screen(text = if (count++ == 0) "Ready" else "Loading") }, "scope", DeviceRun(goal = "Ready page", connectionName = "fixture"), persist = {}, publish = {})
        assertTrue(session.execute(args("observe")).ok)
        val result = session.execute(finish())
        assertFalse(result.ok)
        assertEquals("unverified_goal", result.data.text("code"))
    }

    @Test fun arbitraryOrOldScreenIdsDoNotTriggerCompletionObservation() = runBlocking {
        var calls = 0
        val session = DeviceActionSession(fakeExecutor { calls++; screen() }, "scope", DeviceRun(goal = "goal", connectionName = "fixture"), persist = {}, publish = {})
        assertTrue(session.execute(args("observe")).ok)
        val result = session.execute(finish(id = "invented"))
        assertFalse(result.ok)
        assertEquals(1, calls)
        assertEquals("stale_evidence", result.data.text("code"))
    }

    @Test fun completionAcceptsTolerantTextAndRejectsMissingFactWrongPackageAndUnstableFrame() {
        for (claim in listOf(args("finish", "outcome" to "achieved", "summary" to "done", "screen_id" to "s1"), args("finish", "outcome" to "anything", "summary" to "done")))
            assertTrue(runCatching { DeviceTools.validate(claim) }.isFailure)
        assertTrue(DeviceCompletion.verify(finish(text = "ready…"), screen(text = "  Ready  "), screen(text = "Ready")).ok)
        assertTrue(DeviceCompletion.verify(finish(text = "Read"), screen(text = "Ready"), screen(text = "Ready")).ok)
        assertFalse(DeviceCompletion.verify(finish(text = "NotOnScreen"), screen(), screen()).ok)
        assertFalse(DeviceCompletion.verify(args("finish", "expected_package" to "wrong", "screen_id" to "s1"), screen(), screen()).ok)
        val unstable = DeviceToolResult(JsonObject(screen().data + ("stable" to JsonPrimitive(false))))
        assertFalse(DeviceCompletion.verify(finish(), screen(), unstable).ok)
    }

    @Test fun progressIdentityIncludesGamePixelsButIgnoresVolatileScreenIds() {
        val data = buildJsonObject { put("ok", true); put("package_name", "fixture.game"); put("nodes", JsonArray(emptyList())) }
        val frames = (0..7).map { DeviceProgress.fingerprint(DeviceToolResult(data, "fixture-frame-$it")) }
        assertEquals(8, frames.toSet().size)
        assertEquals(frames.last(), DeviceProgress.fingerprint(DeviceToolResult(data, "fixture-frame-7")))
        assertEquals(DeviceProgress.fingerprint(screen("a")), DeviceProgress.fingerprint(screen("b")))
    }

    @Test fun observationTransportMetadataAndOptionalPixelsDoNotCreateTreeProgress() {
        val original = screen(text = "Query awaiting submission")
        val variant = DeviceToolResult(JsonObject(original.data + buildJsonObject {
            put("screen_id", "new-capture"); put("window_id", 91); put("action", "observe")
            put("observation_mode", "ui_tree_and_screenshot"); put("screenshot_available", true)
            put("screenshot_hint", "different capture transport"); put("launch_dispatched", false)
            put("code", "already_foreground"); put("hint", "still the same editor")
        }), "different-encoded-jpeg")
        assertEquals(DeviceProgress.fingerprint(original), DeviceProgress.fingerprint(variant))
        assertNotEquals(DeviceProgress.fingerprint(original), DeviceProgress.fingerprint(screen(text = "Actual result")))
    }

    @Test fun declinedNativeConfirmationMarksSessionNeedsUserAndStopsFurtherActions() = runBlocking {
        val session = DeviceActionSession(fakeExecutor { DeviceToolResult.error("declined", "user_declined") }, "scope", DeviceRun(goal = "goal", connectionName = "fixture"), persist = {}, publish = {})
        val first = session.execute(args("tap", "screen_id" to "s1", "node_id" to "n1"))
        assertFalse(first.ok)
        assertEquals("needs_user", session.run.status)
        val second = session.execute(args("observe"))
        assertFalse(second.ok)
        assertEquals("DEVICE_TASK_FINISHED", second.data.text("code"))
    }

    @Test fun repeatedLaunchWarnsWithHintThenBlocksAtFour() = runBlocking {
        var launches = 0
        val session = DeviceActionSession(fakeExecutor {
            launches++
            DeviceToolResult(JsonObject(screen().data + ("target_package" to "fixture.app".jp())))
        }, "scope", DeviceRun(goal = "Open fixture", connectionName = "fixture"), persist = {}, publish = {})
        val r1 = session.execute(args("open_app", "app_name" to "Fixture"))
        assertTrue(r1.ok); assertTrue(r1.data.text("hint").isBlank())
        val r2 = session.execute(args("open_app", "package_name" to "fixture.app"))
        assertTrue(r2.ok); assertTrue(r2.data.text("hint").contains("more than once"))
        assertTrue(session.execute(args("open_app", "app_name" to "Fixture")).ok)
        assertTrue(session.execute(args("open_app", "package_name" to "fixture.app")).ok)
        val r5 = session.execute(args("open_app", "app_name" to "Fixture"))
        assertFalse(r5.ok); assertEquals("repeated_launch", r5.data.text("code"))
        assertEquals(4, launches)
    }

    @Test fun navigationAllowsAnIntentionalReturnToTheSameAppEntry() {
        val guard = DeviceLaunchGuard(); val launch = args("open_app", "package_name" to "fixture.app")
        repeat(2) { guard.record(launch, screen()) }; assertEquals(2, guard.count(launch))
        guard.record(args("back", "screen_id" to "s1"), screen()); assertEquals(0, guard.count(launch))
        guard.record(launch, screen()); assertEquals(1, guard.count(launch))
    }

    @Test fun completionReobservesTheSelectedPaneInsteadOfTheOtherActivePane() = runBlocking {
        val windows = mutableListOf<Int>()
        val session = DeviceActionSession(fakeExecutor {
            windows += it["window_id"]!!.jsonPrimitive.int
            DeviceToolResult(JsonObject(screen().data + ("window_id" to JsonPrimitive(17))))
        }, "scope", DeviceRun(goal = "Check the main pane", connectionName = "fixture"), persist = {}, publish = {})
        assertTrue(session.execute(buildJsonObject { put("action", "observe"); put("window_id", 17) }).ok)
        val result = session.execute(finish())
        assertTrue(result.ok)
        assertEquals(listOf(17, 17), windows)
    }

    @Test fun phoneBatchGuardChainsTapIntoTypeTextAndStopsEarlyOnUnexpectedScreenChange() {
        val guard = PhoneBatchGuard()
        val inputNode = buildJsonObject { put("node_id", "n2"); put("view_id", "search_box"); put("editable", true); put("enabled", true); put("focused", true) }
        val s1 = DeviceToolResult(buildJsonObject { put("ok", true); put("screen_id", "s1"); put("package_name", "com.app"); put("display_id", 0); put("window_id", 5); put("nodes", buildJsonArray { add(inputNode) }) })
        val s2 = DeviceToolResult(buildJsonObject { put("ok", true); put("screen_id", "s2"); put("package_name", "com.app"); put("display_id", 0); put("window_id", 5); put("nodes", buildJsonArray { add(buildJsonObject { put("node_id", "n5"); put("view_id", "search_box"); put("editable", true); put("enabled", true); put("focused", true) }) }) })
        val tapArgs = args("tap", "screen_id" to "s1", "node_id" to "n2")
        assertTrue(guard.prepare(tapArgs) is PhoneBatchGuard.Decision.Ready)
        guard.record(tapArgs, s1)
        val guard2 = PhoneBatchGuard(initialScreen = s1)
        guard2.prepare(tapArgs)
        guard2.record(tapArgs, s2)
        val typeArgs = args("type_text", "screen_id" to "s1", "node_id" to "n2", "text" to "coffee")
        val d2 = guard2.prepare(typeArgs)
        assertTrue(d2 is PhoneBatchGuard.Decision.Ready)
        assertEquals("s2", (d2 as PhoneBatchGuard.Decision.Ready).arguments.text("screen_id"))
        assertEquals("n5", d2.arguments.text("node_id"))
        val sOther = DeviceToolResult(buildJsonObject { put("ok", true); put("screen_id", "s3"); put("package_name", "com.other"); put("nodes", JsonArray(emptyList())) })
        guard2.record(d2.arguments, sOther)
        val d3 = guard2.prepare(args("tap", "screen_id" to "s1", "node_id" to "n9"))
        assertTrue(d3 is PhoneBatchGuard.Decision.Skipped)
        assertEquals("SCREEN_CHANGED_EARLY", (d3 as PhoneBatchGuard.Decision.Skipped).code)
    }
}
