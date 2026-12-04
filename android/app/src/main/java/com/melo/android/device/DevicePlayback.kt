package com.melo.android.device

import com.melo.android.data.*
import kotlinx.serialization.json.*

/** App-bound playback observations, never global audio activity or model prose. */
object DevicePlayback {
    private fun normalized(value: String) = value.lowercase().filter(Char::isLetterOrDigit)
    fun fromNodes(nodes: JsonArray, packageName: String): JsonObject {
        val controls = nodes.map { it.jsonObject }.filter { node ->
            val id = node.text("view_id").lowercase()
            val kind = node.text("class_name")
            node["clickable"]?.jsonPrimitive?.booleanOrNull == true && node["enabled"]?.jsonPrimitive?.booleanOrNull != false &&
                !Regex("(?:^|[/_])(?:ad|ads|advert|download|upload)(?:[/_]|$)").containsMatchIn(id) &&
                (kind.endsWith("Button") || Regex("player|video|pause|play").containsMatchIn(id))
        }
        fun has(labels: Set<String>) = controls.any { node -> listOf(node.text("text"), node.text("description")).any { normalized(it) in labels } }
        // Conflicting controls (e.g. an inline advertisement) are not proof.
        val pause = has(setOf("暂停", "暂停播放", "pause", "pausevideo", "pauseplayback"))
        val play = has(setOf("播放", "开始播放", "继续播放", "play", "playvideo", "resume"))
        return buildJsonObject { put("state", if (pause && !play) "playing" else if (play && !pause) "paused" else "unknown"); put("source", "ui_player_control"); put("package_name", packageName) }
    }
    fun verify(goal: String, arguments: JsonObject, current: DeviceToolResult): DeviceToolResult {
        val proof = current.data["media_playback"] as? JsonObject
        val expected = arguments.text("visible_text")
        val title = proof?.text("title").orEmpty()
        val matched = if (proof?.text("source") == "ui_player_control") fromNodes(current.data["nodes"]?.jsonArray ?: JsonArray(emptyList()), current.data.text("package_name")).text("state") == "playing"
            else expected.isNotBlank() && normalized(title) == normalized(expected)
        if (proof?.text("state") != "playing" || proof.text("package_name") != current.data.text("package_name") ||
            proof.text("source") !in setOf("media_session", "ui_player_control") || expected.isBlank() || !matched) return DeviceToolResult(JsonObject(current.data + buildJsonObject {
                put("ok", false); put("code", "playback_unverified"); put("error", "视频标题已找到，但尚无匹配内容正在播放的证据；设备 Session 保持可用。")
                put("hint", "Use media_playback first. A title/Intent/global audio signal is not playback proof. If controls are missing, obtain visual fallback to locate the player, reveal its controls once, then inspect the fresh result. Do not reopen the URL or tap Pause on an already playing player.")
            }))
        return DeviceToolResult(JsonObject(current.data + buildJsonObject {
            put("native_completion", buildJsonObject {
                put("version", 1); put("predicate", "media.playing"); put("checked", true); put("goal", goal)
                put("packageName", current.data.text("package_name")); put("screenId", current.data.text("screen_id"))
                put("title", if (title.isBlank()) expected else title); put("artist", proof.text("artist")); put("source", proof.text("source"))
            })
        }), current.jpeg)
    }
}
