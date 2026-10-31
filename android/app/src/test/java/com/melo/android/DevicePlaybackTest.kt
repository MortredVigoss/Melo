package com.melo.android
import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class DevicePlaybackTest {
    private fun nodes(label: String, id: String = "media.app:id/player_pause") = buildJsonArray { add(buildJsonObject { put("text", label); put("view_id", id); put("class_name", "android.widget.ImageButton"); put("clickable", true); put("enabled", true) }) }
    private fun snapshot(state: String, title: String = "Episode 2", pkg: String = "media.app") = DeviceToolResult(buildJsonObject {
        put("ok", true); put("screen_id", "fresh"); put("package_name", "media.app")
        put("media_playback", buildJsonObject { put("source", "media_session"); put("state", state); put("title", title); put("package_name", pkg) })
    })
    private val expected = buildJsonObject { put("visible_text", "Episode 2") }
    @Test fun playerControlsDifferentiatePlayingPausedAndAdvertisements() {
        assertEquals("playing", DevicePlayback.fromNodes(nodes("暂停"), "media.app").text("state"))
        assertEquals("paused", DevicePlayback.fromNodes(nodes("Play"), "media.app").text("state"))
        assertEquals("unknown", DevicePlayback.fromNodes(nodes("暂停下载"), "media.app").text("state"))
        assertEquals("unknown", DevicePlayback.fromNodes(nodes("Pause", "media.app:id/ad_pause"), "media.app").text("state"))
        assertEquals("unknown", DevicePlayback.fromNodes(JsonArray(nodes("Pause") + nodes("Play")), "media.app").text("state"))
    }
    @Test fun sessionProofMustMatchTheContentAndOwnerAndActualPlaybackState() {
        for (bad in listOf(snapshot("paused"), snapshot("unknown"), snapshot("playing", "Advertisement"), snapshot("playing", pkg = "other.app"))) assertFalse(DevicePlayback.verify("Play Episode 2", expected, bad).ok)
        val good = DevicePlayback.verify("Play Episode 2", expected, snapshot("playing"))
        assertTrue(good.ok); assertEquals("Episode 2", good.data["native_completion"]!!.jsonObject.text("title"))
    }
    @Test fun aFabricatedUiFlagWithoutPauseControlsIsNotProof() {
        val fake = DeviceToolResult(JsonObject(snapshot("playing").data + ("media_playback" to buildJsonObject { put("state", "playing"); put("source", "ui_player_control"); put("package_name", "media.app") })))
        assertFalse(DevicePlayback.verify("Play Episode 2", expected, fake).ok)
    }
}
