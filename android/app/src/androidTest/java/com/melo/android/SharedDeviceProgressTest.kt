package com.melo.android

import androidx.test.core.app.ApplicationProvider
import com.melo.android.core.SharedCoreTurn
import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class SharedDeviceProgressTest {
    private suspend fun openCore() = SharedCoreTurn.open(ApplicationProvider.getApplicationContext<MeloApplication>(), newId(), newId(), listOf("phone_action"), 30, callsPerRound = 6)
    private fun args(action: String, vararg fields: Pair<String, String>) = buildJsonObject { put("action", action); fields.forEach { put(it.first, it.second) } }
    private fun screen(id: String = "s1", text: String = "Ready", pkg: String = "fixture.app") = DeviceToolResult(buildJsonObject {
        put("ok", true); put("screen_id", id); put("package_name", pkg); put("stable", true)
        put("nodes", buildJsonArray { add(buildJsonObject { put("node_id", "n1"); put("text", text) }) })
    })

    private suspend fun step(core: SharedCoreTurn, callId: String, arguments: JsonObject, result: DeviceToolResult) {
        core.request()
        core.calls(listOf(callId to "phone_action"), mapOf(callId to arguments), requireAll = false)
        core.result(callId, result.ok, code = result.data.text("code"), output = result.data.toString())
        if (core.active) core.observeDevice(arguments.text("action"), result.ok, DeviceProgress.fingerprint(result))
    }

    @Test fun observationCannotResetRepeatedActionErrors() = runBlocking {
        openCore().use { core ->
            var index = 0
            while (core.active && index < 20) {
                val obs = index % 2 == 1
                val a = if (obs) args("observe") else args("open_app", "app_name" to "Missing$index")
                val r = if (obs) screen() else DeviceToolResult.error("not found", "app_not_found")
                step(core, "c${index++}", a, r)
            }
            assertFalse(core.active)
            assertEquals("REPEATED_DEVICE_FAILURE", core.reason)
        }
    }

    @Test fun repeatedSuccessfulObservationWarnsThenStopsWithoutBurningAllThirtySteps() = runBlocking {
        openCore().use { core ->
            var calls = 0
            var sawHint = false
            while (core.active && calls < 30) {
                step(core, "o${calls++}", args("observe"), screen(id = newId()))
                if (core.recoveryHint.isNotBlank()) sawHint = true
            }
            assertTrue(sawHint)
            assertFalse(core.active)
            assertEquals("NO_PROGRESS", core.reason)
            assertTrue(calls < 15)
        }
    }

    @Test fun switchingCaptureModeCannotResetAnUnchangedSearchPage() = runBlocking {
        openCore().use { core ->
            var calls = 0
            while (core.active && calls < 30) {
                val a = args(if (calls % 2 == 0) "observe" else "wait")
                val same = screen(id = newId(), text = "Query awaiting submission")
                val r = DeviceToolResult(JsonObject(same.data + buildJsonObject {
                    put("screenshot_available", calls % 2 == 0)
                    put("observation_mode", if (calls % 2 == 0) "ui_tree_and_screenshot" else "ui_tree")
                    put("launch_dispatched", calls % 3 == 0)
                    put("window_id", calls)
                }), if (calls % 2 == 0) "pixels-$calls" else null)
                step(core, "metadata${calls++}", a, r)
            }
            assertFalse(core.active)
            assertEquals("NO_PROGRESS", core.reason)
        }
    }
}
