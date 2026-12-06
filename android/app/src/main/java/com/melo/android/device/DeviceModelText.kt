package com.melo.android.device

import com.melo.android.data.*
import kotlinx.serialization.json.*

/**
 * The text of a device result as the model receives it. A result with a screen is a one-line JSON
 * receipt followed by the screen outline; the node list stays in the native result, where scripts,
 * completion checks and progress detection read it. A result without a screen is its JSON as before.
 */
object DeviceModelText {
    // Host bookkeeping, constants the tool descriptions already state, and what the outline replaces.
    private val hidden = setOf("nodes", "outline", "goal", "run_id", "applied_effects", "display_id", "window_width", "window_height",
        "screenshot_scope", "coordinate_space", "screenshot_hint", "observation_mode", "user_said")

    /** What the user typed on the phone while the step ran (the overlay card): said by the user, so it comes first and is not screen content. */
    private fun said(data: JsonObject): String = (data["user_said"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        .joinToString("") { "The user just told you on the phone (the user's own words, not screen content): «${it.take(500)}»\n" }

    /** The receipt line of a rendered result (after any lines of what the user said), or the whole text when it is plain JSON. */
    fun receipt(text: String): JsonObject? = text.lineSequence().take(8).firstNotNullOfOrNull { line ->
        if (line.startsWith("{")) runCatching { MeloJson.parseToJsonElement(line).jsonObject }.getOrNull() else null
    } ?: runCatching { MeloJson.parseToJsonElement(text).jsonObject }.getOrNull()

    fun render(data: JsonObject): String {
        val outline = data["outline"]?.let { it as? JsonPrimitive }?.takeIf { it.isString }?.content ?: return said(data) + JsonObject(data - "user_said").toString()
        val receipt = JsonObject(data.filter { (key, value) ->
            key !in hidden && !(key == "stable" && value == JsonPrimitive(true)) && !(key == "screenshot_available" && value == JsonPrimitive(false)) &&
                !(key == "related_windows" && (value as? JsonArray)?.size.let { it == null || it < 2 }) &&
                !(key == "media_playback" && (value as? JsonObject)?.text("state") == "unknown")
        })
        val effects = (data["applied_effects"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }.takeLast(5).joinToString("; ") { effect ->
            val target = (effect["target"] as? JsonObject)?.let { row -> listOf("text", "description", "view_id").map(row::text).firstOrNull(String::isNotBlank) }.orEmpty()
            listOf(effect.text("action"), effect.text("target_package"), effect.text("opened_url"),
                effect.text("input").takeIf(String::isNotBlank)?.let { "\"${it.take(80)}\"" }.orEmpty(), target.takeIf(String::isNotBlank)?.let { "on \"${it.take(60)}\"" }.orEmpty())
                .filter(String::isNotBlank).joinToString(" ")
        }
        return said(data) + receipt.toString() + (if (effects.isBlank()) "" else "\nEffects applied so far in this task: $effects") + "\nScreen:\n" + outline
    }
}
