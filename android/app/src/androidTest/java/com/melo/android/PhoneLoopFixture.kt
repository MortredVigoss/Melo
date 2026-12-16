package com.melo.android

import com.melo.android.data.text
import com.melo.android.device.PhoneTools
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse

/** Chat-completions fixtures use the same public tool shapes as a real provider. */
internal object PhoneLoopFixture {
    private fun response(reason: String, message: JsonObject) = MockResponse().setBody(buildJsonObject {
        put("choices", buildJsonArray { add(buildJsonObject {
            put("finish_reason", reason)
            put("message", message)
        }) })
    }.toString())

    private fun tool(id: String, name: String, args: JsonObject) = response("tool_calls", buildJsonObject {
        put("role", "assistant")
        put("tool_calls", buildJsonArray { add(buildJsonObject {
            put("id", id)
            put("type", "function")
            put("function", buildJsonObject { put("name", name); put("arguments", args.toString()) })
        }) })
    })

    fun call(id: String, arguments: JsonObject): MockResponse {
        val action = arguments.text("action")
        val name = when (action) {
            "observe" -> "phone_screen"
            "list_apps" -> "phone_apps"
            "open_app", "open_link" -> "phone_open"
            "type_text", "submit_input" -> "phone_type"
            "back", "home", "recents", "notifications" -> "phone_key"
            else -> "phone_" + action
        }
        val wire = buildJsonObject {
            if (name == "phone_key") put("key", action)
            if (action == "submit_input") put("submit", true)
            for ((key, value) in arguments) when (key) {
                "action" -> Unit
                "screen_id" -> put("screen", value)
                "node_id" -> put("id", value.jsonPrimitive.content.removePrefix("n").toInt())
                "include_screenshot" -> put("image", value)
                "package_name", "app_name" -> put("app", value)
                else -> put(key, value)
            }
        }
        check(PhoneTools.canonical(name, wire) == arguments) { "Invalid phone fixture for $name" }
        return tool(id, name, wire)
    }

    fun workflow(id: String, name: String, params: JsonObject = buildJsonObject {}) =
        tool(id, "run_workflow", buildJsonObject { put("name", name); put("params", params) })

    fun answer(text: String) = response("stop", buildJsonObject {
        put("role", "assistant")
        put("content", text)
    })

    fun isReview(body: JsonObject) = body.toString().contains("You are Melo's task completion checker")

    fun review(complete: Boolean, evidenceID: String = "finish") = answer(buildJsonObject {
        put("decision", if (complete) "complete" else "partial")
        put("reasonType", if (complete) "fulfilled" else "unavailable")
        put("turnKind", "task")
        put("reason", "Offline device completion review")
        put("requirements", buildJsonArray { add(buildJsonObject {
            put("text", "Carry out the requested phone action")
            put("kind", "external_effect")
            put("status", if (complete) "met" else "missing")
            put("evidenceIds", buildJsonArray { if (complete) add(evidenceID) })
        }) })
    }.toString())
}
