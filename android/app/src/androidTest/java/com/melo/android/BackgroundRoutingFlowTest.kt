package com.melo.android

import android.content.Context
import android.os.Bundle
import androidx.test.core.app.ApplicationProvider
import com.melo.android.data.*
import com.melo.android.device.*
import com.melo.android.device.background.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

/** Host routing with a deterministic peer: no Shizuku start, no real display or app action. */
class BackgroundRoutingFlowTest {
    private val context get() = ApplicationProvider.getApplicationContext<MeloApplication>()
    private class Main : DeviceExecutor {
        var actions = mutableListOf<String>(); var ended = false
        override suspend fun begin(displayId: Int, screenshots: Boolean) {}
        override suspend fun execute(arguments: JsonObject): DeviceToolResult {
            actions += arguments.text("action")
            return DeviceToolResult(buildJsonObject { put("ok", true); put("package_name", "fixture.launcher"); put("screen_id", "main-fixture") })
        }
        override fun end() { ended = true }
    }
    private class Peer(private val onConnect: () -> Unit = {}) : BackgroundPeer {
        val requests = mutableListOf<Bundle>(); var closed = false; var connected = false; var sequence = 0
        var failLaunch = false
        var failRelease = false
        var listMode = false
        var inputMode = false
        override suspend fun connect() { connected = true; onConnect() }
        override suspend fun close() { closed = true }
        override suspend fun request(arguments: Bundle): Bundle {
            requests += Bundle(arguments)
            val op = arguments.getString("op")
            if (op == "release") return Bundle().apply { putBoolean("ok", !failRelease); putBoolean("released", !failRelease) }
            if (op == "launch" && failLaunch) return Bundle().apply { putBoolean("ok", false); putString("code", "target_window_unavailable") }
            val data = buildJsonObject {
                put("screen_id", "b:fixture:${++sequence}"); put("window_id", 17); put("package_name", "com.android.settings")
                put("nodes", buildJsonArray { add(buildJsonObject {
                    put("node_id", "n1"); put("fingerprint", "stable-node"); put("text", if (listMode) "" else "Next"); put("class_name", if (listMode) "android.widget.ScrollView" else "android.widget.Button")
                    if (listMode) { put("scrollable", true); put("description", "Test list"); put("scroll_directions", buildJsonArray { add("down") }) }
                    put("clickable", !listMode); put("enabled", true); put("bounds", buildJsonArray { add(0); add(0); add(100); add(100) })
                    if (inputMode) { put("editable", true); put("actions", buildJsonArray { add("focus"); add("set_text") }) }
                })
                    if (listMode) add(buildJsonObject { put("node_id", "n2"); put("parent", 0); put("text", "Row $sequence"); put("class_name", "android.widget.TextView"); put("fingerprint", "row-$sequence"); put("bounds", buildJsonArray { add(0); add(0); add(100); add(50) }) })
                })
            }
            return Bundle().apply { putBoolean("ok", true); putString("data", data.toString()) }
        }
    }
    private fun args(action: String, background: Boolean? = null, screen: String = "", node: String = "") = buildJsonObject {
        put("action", action); background?.let { put("background", it) }
        if (screen.isNotBlank()) put("screen_id", screen)
        if (node.isNotBlank()) put("node_id", node)
        if (action == "open_app") put("package_name", "com.android.settings")
    }
    private suspend fun withEnabled(enabled: Boolean, test: suspend () -> Unit) {
        val prefs = context.getSharedPreferences("melo.background", Context.MODE_PRIVATE)
        val held = prefs.contains("enabled"); val before = prefs.getBoolean("enabled", false)
        prefs.edit().putBoolean("enabled", enabled).commit()
        try { test() } finally { val edit = prefs.edit(); if (held) edit.putBoolean("enabled", before) else edit.remove("enabled"); edit.commit() }
    }
    @Test fun disabledOrReleasedBackgroundWorkNeverFallsBackToMain() = runBlocking<Unit> {
        withEnabled(false) {
            val main = Main(); val peer = Peer(); val routed = RoutedDeviceExecutor(context, main) { peer }
            assertFalse(routed.execute(args("open_app", true)).ok)
            assertFalse(routed.execute(args("observe", true)).ok)
            assertFalse(routed.execute(args("tap", screen = "b:old:1", node = "n1")).ok)
            assertTrue(main.actions.isEmpty()); assertFalse(peer.connected); assertTrue(peer.requests.isEmpty())
        }
    }
    @Test fun freshBackgroundIdsAndFingerprintsAreUsedAndCloseReleasesBeforeEnding() = runBlocking<Unit> {
        withEnabled(true) {
            val main = Main(); val peer = Peer(); val routed = RoutedDeviceExecutor(context, main) { peer }
            routed.begin(0, false)
            val opened = routed.execute(args("open_app", true))
            assertTrue(opened.data.toString(), opened.ok)
            val tap = routed.execute(args("tap", screen = opened.data.text("screen_id"), node = "n1"))
            assertTrue(tap.ok)
            assertEquals("stable-node", peer.requests.last().getString("fingerprint"))
            assertEquals(listOf("observe"), main.actions)
            // Using an old id reads a new background screen; it does not click, or observe the main screen.
            val stale = routed.execute(args("tap", screen = opened.data.text("screen_id"), node = "n1"))
            assertFalse(stale.ok); assertEquals(true, stale.data["fresh_screen"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("observe", peer.requests.last().getString("op")); assertEquals(1, peer.requests.count { it.getString("op") == "tap" })
            assertFalse(routed.execute(args("home")).ok); assertEquals(listOf("observe"), main.actions)
            val intent = routed.execute(buildJsonObject { put("action", "intent"); put("kind", "settings"); put("page", "wifi") })
            assertFalse(intent.ok); assertEquals("background_main_action_requires_selection", intent.data.text("code")); assertEquals(listOf("observe"), main.actions)
            routed.close()
            assertEquals("release", peer.requests.last().getString("op")); assertTrue(peer.closed); assertTrue(main.ended)
            assertFalse(routed.execute(args("observe")).ok)
        }
    }
    @Test fun uncertainLaunchDoesNotStartOrObserveAnythingOnTheMainScreen() = runBlocking<Unit> {
        withEnabled(true) {
            val main = Main(); val peer = Peer().apply { failLaunch = true }; val routed = RoutedDeviceExecutor(context, main) { peer }
            routed.begin(0, false)
            assertFalse(routed.execute(args("open_app", true)).ok)
            // A subsequent observation is still on the background peer, even after a launch with no observation receipt.
            assertTrue(routed.execute(args("observe")).ok)
            assertEquals(listOf("observe"), main.actions); assertEquals("observe", peer.requests.last().getString("op"))
            routed.close(); assertTrue(peer.closed)
        }
    }
    @Test fun revokedOwnerDuringConnectLaunchesNothingAndStillClosesThePeer() = runBlocking<Unit> {
        withEnabled(true) {
            var allowed = true
            val main = Main(); val peer = Peer { allowed = false }
            val routed = RoutedDeviceExecutor(context, main, allowed = { allowed }) { peer }
            routed.begin(0, false)
            assertFalse(routed.execute(args("open_app", true)).ok)
            assertEquals(0, peer.requests.count { it.getString("op") == "launch" })
            assertTrue(peer.closed)
            routed.close(); assertTrue(main.ended)
        }
    }
    @Test fun unconfirmedReleaseIsAnErrorButEveryCleanupPathStillRuns() = runBlocking<Unit> {
        withEnabled(true) {
            val main = Main(); val peer = Peer(); val routed = RoutedDeviceExecutor(context, main) { peer }
            routed.begin(0, false); assertTrue(routed.execute(args("open_app", true)).ok)
            peer.failRelease = true
            assertTrue(runCatching { routed.close() }.isFailure)
            assertTrue(peer.closed); assertTrue(main.ended)
            assertFalse(routed.execute(args("observe")).ok)
        }
    }
    @Test fun aBackgroundListIsCollectedWithoutModelRoundsOrMainScreenActions() = runBlocking<Unit> {
        withEnabled(true) {
            val main = Main(); val peer = Peer().apply { listMode = true }; val routed = RoutedDeviceExecutor(context, main) { peer }
            routed.begin(0, false)
            val opened = routed.execute(args("open_app", true))
            val collected = routed.execute(buildJsonObject { put("action", "collect"); put("screen_id", opened.data.text("screen_id")); put("node_id", "n1"); put("until", "Row 3"); put("max_pages", 5) })
            assertTrue(collected.data.toString(), collected.ok); assertEquals("found", collected.data.text("stopped"))
            assertEquals(listOf("Row 1", "Row 2", "Row 3"), collected.data.getValue("items").jsonArray.map { it.jsonPrimitive.content })
            assertEquals(2, peer.requests.count { it.getString("op") == "scroll" }); assertEquals(listOf("observe"), main.actions)
            routed.close()
        }
    }
    @Test fun offeredNodeCapabilitiesReachTheModelThroughTheBackgroundOutline() = runBlocking<Unit> {
        withEnabled(true) {
            val main = Main(); val peer = Peer().apply { inputMode = true }; val routed = RoutedDeviceExecutor(context, main) { peer }
            routed.begin(0, false)
            val opened = routed.execute(args("open_app", true))
            assertTrue(opened.ok)
            assertTrue(DeviceModelText.render(opened.data).contains("actions=focus,set_text"))
            assertFalse(DeviceModelText.render(opened.data).contains("node_id"))
            assertEquals(listOf("observe"), main.actions)
            routed.close()
        }
    }
}
