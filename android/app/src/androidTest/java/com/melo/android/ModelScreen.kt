package com.melo.android

import com.melo.android.device.DeviceModelText
import kotlinx.serialization.json.*

/**
 * What the scripted model of a test reads from a device result: the receipt line, and the outline below
 * it turned into rows it can look up by text. It sees exactly what a real model is sent, nothing of the
 * native node list. A row has its box (`bounds`) only when the screen was read with detail.
 */
object ModelScreen {
    fun parse(content: String): JsonObject {
        val receipt = DeviceModelText.receipt(content) ?: error("Not a device result: ${content.take(200)}")
        val outline = content.substringAfter("\nScreen:\n", "")
        if (outline.isEmpty()) return receipt
        return JsonObject(receipt + ("nodes" to buildJsonArray {
            for (line in outline.lines()) {
                val id = Regex("\\[(\\d+)]").find(line)?.groupValues?.get(1) ?: continue
                val box = Regex("box=(\\d+),(\\d+),(\\d+),(\\d+)").find(line)
                for (text in Regex("\"([^\"]*)\"").findAll(line).map { it.groupValues[1] }.toList().ifEmpty { listOf("") }) add(buildJsonObject {
                    put("node_id", "n$id"); put("text", text); put("line", line.trim())
                    box?.let { found -> put("bounds", JsonArray(found.groupValues.drop(1).map { JsonPrimitive(it.toInt()) })) }
                })
            }
        }))
    }
}
