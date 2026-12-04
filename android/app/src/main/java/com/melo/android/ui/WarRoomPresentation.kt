package com.melo.android.ui

import com.melo.android.data.RunRecord
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

object WarRoomPresentation {
    fun finished(status: String) = status != "running"
    fun needsUser(run: RunRecord?): Boolean {
        val scene = run?.sharedScene ?: return false
        if (finished(run.status)) return false
        val waiting = (scene["operations"] as? JsonArray).orEmpty().any { ((it as? JsonObject)?.get("status") as? JsonPrimitive)?.content == "waiting" }
        return waiting || (scene["pipeline"] as? JsonArray).orEmpty().any { stage ->
            val row = stage as? JsonObject
            (row?.get("id") as? JsonPrimitive)?.content.orEmpty().startsWith("routing:approval:") && (row?.get("status") as? JsonPrimitive)?.content in setOf("waiting", "running", "queued")
        }
    }
}
