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
        var observedPackage = "fixture.launcher"
        var onObserve: () -> Unit = {}
        override suspend fun begin(displayId: Int, screenshots: Boolean) {}
        override suspend fun execute(arguments: JsonObject): DeviceToolResult {
            actions += arguments.text("action")
            if (arguments.text("action") == "observe") onObserve()
            return DeviceToolResult(buildJsonObject { put("ok", true); put("package_name", observedPackage); put("screen_id", "main-fixture") })
        }
        override fun end() { ended = true }
    }
    private class Peer(private val onConnect: () -> Unit = {}) : BackgroundPeer {
        val requests = mutableListOf<Bundle>(); var closed = false; var connected = false; var sequence = 0
        var failLaunch = false
        var failRelease = false
        var listMode = false
        var inputMode = false
        var uncertainDelivery = false
        var onDeliver: () -> Unit = {}
        var onRelease: () -> Unit = {}
        override suspend fun connect() { connected = true; onConnect() }
        override suspend fun close() { closed = true }
        override suspend fun request(arguments: Bundle): Bundle {
            requests += Bundle(arguments)
            val op = arguments.getString("op")
            if (op == "release") { onRelease(); return Bundle().apply { putBoolean("ok", !failRelease); putBoolean("released", !failRelease) } }
            if (op == "deliver") {
                onDeliver()
                if (uncertainDelivery) throw IllegalStateException("lost reply after dispatch")
                return Bundle().apply { putBoolean("ok", true); putBoolean("transferred", true); putInt("taskId", 431); putInt("displayId", 0); putString("package", "com.android.settings") }
            }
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
    @Test fun sameTaskDeliveryRequiresApprovalThenTransferReleaseAndFreshMainObservationWithoutLaunch() = runBlocking<Unit> {
        withEnabled(true) {
            val events = mutableListOf<String>(); val main = Main().apply { onObserve = { events += "observe" } }
            val peer = Peer().apply { onDeliver = { events += "deliver"; main.observedPackage = "com.android.settings" }; onRelease = { events += "release" } }
            var confirmations = 0
            val routed = RoutedDeviceExecutor(context, main, deliveryApproval = { confirmations++; true }) { peer }
            routed.begin(0, false); assertTrue(routed.execute(args("open_app", true)).ok)
            val delivered = routed.execute(args("open_app", false))
            assertTrue(delivered.data.toString(), delivered.ok); assertEquals(1, confirmations)
            assertEquals(listOf("deliver", "release", "observe"), events.takeLast(3)); assertEquals(listOf("observe", "observe"), main.actions)
            assertEquals("foreground_transferred", delivered.data.text("delivery_state")); assertEquals(JsonPrimitive(false), delivered.data["background"])
            assertEquals(1, peer.requests.count { it.getString("op") == "deliver" }); assertTrue(peer.closed)
            routed.close(); assertTrue(main.ended)
        }
    }
    @Test fun refusedRevokedAndCancelledApprovalDispatchNoDelivery() = runBlocking<Unit> {
        withEnabled(true) {
            for (revoke in listOf(false, true)) {
                var allowed = true
                val main = Main(); val peer = Peer()
                val routed = RoutedDeviceExecutor(context, main, allowed = { allowed }, deliveryApproval = { if (revoke) allowed = false; revoke }) { peer }
                routed.begin(0, false); assertTrue(routed.execute(args("open_app", true)).ok)
                val refused = routed.execute(args("open_app", false))
                assertFalse(refused.ok); assertEquals(if (revoke) "device_scope_changed" else "user_declined", refused.data.text("code"))
                assertEquals(0, peer.requests.count { it.getString("op") == "deliver" }); assertEquals(listOf("observe"), main.actions)
                routed.close()
            }
            val signal = CompletableDeferred<Unit>(); val main = Main(); val peer = Peer()
            val routed = RoutedDeviceExecutor(context, main, deliveryApproval = { signal.complete(Unit); delay(1000); true }) { peer }
            routed.begin(0, false); assertTrue(routed.execute(args("open_app", true)).ok)
            val pending = async { routed.execute(args("open_app", false)) }; signal.await(); pending.cancelAndJoin()
            assertEquals(0, peer.requests.count { it.getString("op") == "deliver" }); assertEquals(listOf("observe"), main.actions)
            routed.close()
        }
    }
    @Test fun uncertainDeliveryIsNeverRetriedOrReopenedAndWrongAppNeverGetsApproval() = runBlocking<Unit> {
        withEnabled(true) {
            var confirms = 0; val main = Main(); val peer = Peer().apply { uncertainDelivery = true }
            val routed = RoutedDeviceExecutor(context, main, deliveryApproval = { confirms++; true }) { peer }
            routed.begin(0, false); assertTrue(routed.execute(args("open_app", true)).ok)
            val wrong = routed.execute(buildJsonObject { put("action", "open_app"); put("package_name", "fixture.other.app"); put("background", false) })
            assertFalse(wrong.ok); assertEquals(0, confirms)
            assertEquals("background_delivery_uncertain", routed.execute(args("open_app", false)).data.text("code"))
            assertEquals("background_delivery_uncertain", routed.execute(args("open_app", false)).data.text("code"))
            assertEquals(1, confirms); assertEquals(1, peer.requests.count { it.getString("op") == "deliver" }); assertEquals(listOf("observe"), main.actions)
            routed.close(); assertTrue(peer.closed)
        }
    }
    @Test fun anotherSelectedPhysicalDisplayAndFailedCleanupCannotClaimSuccessfulDelivery() = runBlocking<Unit> {
        withEnabled(true) {
            var confirms = 0; val main = Main(); val peer = Peer()
            val external = RoutedDeviceExecutor(context, main, deliveryApproval = { confirms++; true }) { peer }
            external.begin(1, false); assertTrue(external.execute(args("open_app", true)).ok)
            assertEquals("background_delivery_display_unsupported", external.execute(args("open_app", false)).data.text("code"))
            assertEquals(0, confirms); assertEquals(0, peer.requests.count { it.getString("op") == "deliver" }); external.close()
            val primary = Main(); val failedPeer = Peer().apply { failRelease = true; onDeliver = { primary.observedPackage = "com.android.settings" } }
            val routed = RoutedDeviceExecutor(context, primary, deliveryApproval = { true }) { failedPeer }
            routed.begin(0, false); assertTrue(routed.execute(args("open_app", true)).ok)
            assertEquals("background_delivery_cleanup_failed", routed.execute(args("open_app", false)).data.text("code"))
            assertEquals("background_delivery_uncertain", routed.execute(args("open_app", false)).data.text("code"))
            assertEquals(1, failedPeer.requests.count { it.getString("op") == "deliver" }); assertEquals(listOf("observe"), primary.actions)
            assertTrue(failedPeer.closed); routed.close()
        }
    }
    @Test fun revocationWhileTheTransferRunsReleasesResourcesButReadsNoNewMainScreen() = runBlocking<Unit> {
        withEnabled(true) {
            var allowed = true; val main = Main()
            val peer = Peer().apply { onDeliver = { allowed = false; main.observedPackage = "com.android.settings" } }
            val routed = RoutedDeviceExecutor(context, main, allowed = { allowed }, deliveryApproval = { true }) { peer }
            routed.begin(0, false); assertTrue(routed.execute(args("open_app", true)).ok)
            val result = routed.execute(args("open_app", false))
            assertFalse(result.ok); assertEquals("device_scope_changed", result.data.text("code")); assertEquals("applied", result.data.text("effect_state"))
            assertEquals(1, peer.requests.count { it.getString("op") == "deliver" }); assertEquals(1, peer.requests.count { it.getString("op") == "release" })
            assertEquals(listOf("observe"), main.actions); assertTrue(peer.closed); routed.close()
        }
    }
}
