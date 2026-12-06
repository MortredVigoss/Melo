package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class PhoneToolsTest {
    private fun args(vararg fields: Pair<String, Any>) = buildJsonObject { fields.forEach { (key, value) -> when (value) { is Int -> put(key, value); is Boolean -> put(key, value); else -> put(key, value.toString()) } } }
    private fun canonical(name: String, vararg fields: Pair<String, Any>) = PhoneTools.canonical(name, args(*fields))!!.also(DeviceTools::validate)

    @Test fun everyToolDeclaresOnlyItsOwnParametersAndRequiresOnesItHas() {
        assertEquals(PhoneTools.specs.size, PhoneTools.names.size)
        for (spec in PhoneTools.specs) {
            val parameters = spec.getValue("parameters").jsonObject
            val properties = parameters.getValue("properties").jsonObject.keys
            assertTrue(spec.text("name"), (spec.text("name").startsWith("phone_") || spec.text("name") == "android_shell") && spec.text("description").isNotBlank())
            assertEquals(false, parameters.getValue("additionalProperties").jsonPrimitive.boolean)
            assertTrue(spec.text("name"), parameters.getValue("required").jsonArray.all { it.jsonPrimitive.content in properties })
        }
        // A step that names nothing on a screen asks for no screen id.
        for (name in listOf("phone_screen", "phone_open", "phone_apps", "phone_intent", "phone_wait", "phone_handoff"))
            assertFalse(name, "screen" in PhoneTools.specs.single { it.text("name") == name }.getValue("parameters").jsonObject.getValue("properties").jsonObject)
    }
    @Test fun eachToolCallBecomesOneValidCanonicalAction() {
        assertEquals(args("action" to "observe", "include_screenshot" to true), canonical("phone_screen", "image" to true))
        assertEquals(args("action" to "open_app", "app_name" to "微信"), canonical("phone_open", "app" to "微信"))
        assertEquals(args("action" to "open_app", "package_name" to "com.tencent.mm"), canonical("phone_open", "app" to "com.tencent.mm"))
        // "Booking.com" reads like a package and is a name; the host tries the other reading when one finds nothing.
        assertEquals("app_name", canonical("phone_open", "app" to "Booking.com").keys.single { it != "action" })
        assertEquals(args("action" to "open_link", "url" to "https://www.bilibili.com/video/BV1xx411c7mD"), canonical("phone_open", "url" to "https://www.bilibili.com/video/BV1xx411c7mD"))
        assertEquals(args("action" to "list_apps", "query" to "炉石"), canonical("phone_apps", "query" to "炉石"))
        assertEquals(args("action" to "tap", "screen_id" to "s", "node_id" to "n12", "long" to true), canonical("phone_tap", "screen" to "s", "id" to 12, "long" to true))
        assertEquals(args("action" to "tap", "screen_id" to "s", "x" to 40, "y" to 90), canonical("phone_tap", "screen" to "s", "x" to 40, "y" to 90))
        assertEquals(args("action" to "type_text", "screen_id" to "s", "node_id" to "n4", "text" to "瑞幸", "submit" to true), canonical("phone_type", "screen" to "s", "id" to 4, "text" to "瑞幸", "submit" to true))
        assertEquals(args("action" to "submit_input", "screen_id" to "s", "node_id" to "n4"), canonical("phone_type", "screen" to "s", "id" to 4, "submit" to true))
        assertEquals(args("action" to "scroll", "screen_id" to "s", "direction" to "down", "node_id" to "n6"), canonical("phone_scroll", "screen" to "s", "direction" to "down", "id" to 6))
        assertEquals(args("action" to "collect", "screen_id" to "s", "node_id" to "n6", "max_pages" to 3), canonical("phone_collect", "screen" to "s", "id" to 6, "max_pages" to 3))
        assertEquals(args("action" to "swipe", "screen_id" to "s", "x" to 10, "y" to 500, "end_x" to 10, "end_y" to 100), canonical("phone_swipe", "screen" to "s", "x" to 10, "y" to 500, "end_x" to 10, "end_y" to 100))
        assertEquals(args("action" to "back", "screen_id" to "s"), canonical("phone_key", "key" to "back", "screen" to "s"))
        assertEquals(args("action" to "home"), canonical("phone_key", "key" to "home"))
        assertEquals(args("action" to "wait", "duration_ms" to 800), canonical("phone_wait", "duration_ms" to 800))
        assertEquals(args("action" to "handoff", "reason" to "请输入验证码"), canonical("phone_handoff", "reason" to "请输入验证码"))
        assertEquals(args("action" to "intent", "kind" to "navigate", "destination" to "Home", "mode" to "drive"), canonical("phone_intent", "kind" to "navigate", "destination" to "Home", "mode" to "drive"))
        assertEquals(args("action" to "intent", "kind" to "settings", "page" to "app_notifications", "app_name" to "微信"), canonical("phone_intent", "kind" to "settings", "page" to "app_notifications", "app" to "微信"))
        assertEquals("finish", canonical("phone_finish", "outcome" to "achieved", "summary" to "done", "screen" to "s", "visible_text" to "Ready").text("action"))
        assertEquals("checkpoint", canonical("phone_checkpoint", "goal" to "Search fixture for query", "screen" to "s", "expected_package" to "fixture.app", "visible_text" to "Results").text("action"))
        assertNull(PhoneTools.canonical("web_search", args("query" to "x")))
    }
    @Test fun theHostAndTheSharedCoreNameTheSameCanonicalActionsAndEveryOneIsReachableFromATool() {
        // The Core validates and classifies phone_action by this list; a step the host knows and the Core does not would be refused before it ran.
        val source = java.io.File("../../shared/agent/phonePolicy.js").readText()
        val listed = Regex("const PHONE_ACTIONS = \\[(.*?)]", RegexOption.DOT_MATCHES_ALL).find(source)!!.groupValues[1]
        assertEquals(DeviceTools.actions, Regex("'([a-z_]+)'").findAll(listed).map { it.groupValues[1] }.toSet())
        val reachable = setOf("observe", "list_apps", "open_app", "open_link", "intent", "tap", "type_text", "submit_input", "scroll", "collect", "swipe", "wait", "handoff", "notify", "clipboard", "shell", "checkpoint", "finish") + PhoneTools.keys
        assertEquals(DeviceTools.actions, reachable)
    }
    @Test fun anElementNumberIsAcceptedHoweverTheModelWritesIt() {
        for (written in listOf<Any>(12, "12", "n12")) assertEquals("n12", canonical("phone_tap", "screen" to "s", "id" to written).text("node_id"))
    }
    @Test fun aKeyThatDoesNotExistOrAnUnknownParameterIsRefusedByTheSameValidation() {
        assertTrue(runCatching { canonical("phone_key", "key" to "power") }.isFailure)
        assertTrue(runCatching { canonical("phone_tap", "screen" to "s", "id" to 1, "command" to "rm") }.isFailure)
        assertTrue(runCatching { canonical("phone_tap", "id" to 1) }.isFailure)
    }
    @Test fun aSystemRequestIsCheckedPerKindBeforeAnythingIsStarted() {
        canonical("phone_intent", "kind" to "alarm", "hour" to 7, "minute" to 30, "message" to "起床")
        canonical("phone_intent", "kind" to "timer", "seconds" to 300)
        canonical("phone_intent", "kind" to "dial", "number" to "+61 400 000 000")
        canonical("phone_intent", "kind" to "sms", "number" to "0400000000", "text" to "On my way")
        canonical("phone_intent", "kind" to "share", "text" to "hello")
        canonical("phone_intent", "kind" to "settings", "page" to "wifi")
        for (bad in listOf(args("kind" to "alarm", "hour" to 24, "minute" to 0), args("kind" to "alarm", "hour" to 7), args("kind" to "timer", "seconds" to 0),
            args("kind" to "dial", "number" to "call mum"), args("kind" to "sms", "number" to "0400000000"), args("kind" to "navigate"), args("kind" to "navigate", "destination" to "Home", "mode" to "teleport"),
            args("kind" to "settings", "page" to "accessibility"), args("kind" to "settings", "page" to "app_details"), args("kind" to "pay", "number" to "1")))
            assertTrue(bad.toString(), runCatching { DeviceTools.validate(PhoneTools.canonical("phone_intent", bad)!!) }.isFailure)
    }
    @Test fun aStandaloneDeviceTaskDecodesAPhoneToolCallIntoItsCanonicalCallOnEveryProtocol() {
        val raw = mapOf(
            "responses" to """{"status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"phone_tap","arguments":"{\"screen\":\"s\",\"id\":7}"}]}""",
            "anthropic" to """{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"call_1","name":"phone_tap","input":{"screen":"s","id":7}}]}""",
            "chat-completions" to """{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"phone_tap","arguments":"{\"screen\":\"s\",\"id\":7}"}}]}}]}""",
        )
        for ((protocol, body) in raw) {
            val turn = DeviceAgentClient.decode(MeloJson.parseToJsonElement(body).jsonObject, protocol)
            val call = turn.calls.single()
            assertEquals("android_device", call.name); assertEquals("call_1", call.id); assertEquals("call_1", call.wireId)
            assertEquals(args("action" to "tap", "screen_id" to "s", "node_id" to "n7"), call.arguments)
            // What goes back to the provider is its own message, with the tool name it used.
            assertTrue(protocol, turn.wire.toString().contains("phone_tap"))
        }
        assertTrue(runCatching { DeviceAgentClient.decode(MeloJson.parseToJsonElement(raw.getValue("anthropic").replace("phone_tap", "web_search")).jsonObject, "anthropic") }.isFailure)
    }
    @Test fun aConversationIsSentThePhoneToolsInPlaceOfTheCanonicalOneAndKeepsItsOtherTools() {
        fun spec(name: String) = buildJsonObject { put("name", name) }
        val sent = PhoneTools.expand(listOf(spec("web_search"), spec("phone_action"), spec("phone_workflow")), "phone_action").map { it.text("name") }
        assertEquals(listOf("web_search") + PhoneTools.specs.map { it.text("name") } + "phone_workflow", sent)
        assertEquals(listOf("web_search"), PhoneTools.expand(listOf(spec("web_search")), "phone_action").map { it.text("name") })
        val call = PhoneTools.canonicalCall(DeviceCall("id-1", "phone_key", args("key" to "home"), "wire-1"), "phone_action")
        assertEquals(DeviceCall("id-1", "phone_action", args("action" to "home"), "wire-1"), call)
        val other = DeviceCall("id-2", "web_search", args("query" to "x"))
        assertSame(other, PhoneTools.canonicalCall(other, "phone_action"))
    }
    @Test fun aDeviceTaskIsToldHowToWorkThePhoneAndEveryPhoneRoundStaysOneCall() {
        val device = DeviceAgentClient.payload(Connection(model = "fixture"), DeviceAgentClient.initial("chat-completions", "goal"))
        assertTrue(device.getValue("messages").jsonArray.first().jsonObject.text("content").contains(PhoneTools.GUIDE))
        assertEquals(false, device.getValue("parallel_tool_calls").jsonPrimitive.boolean)
        val chat = DeviceAgentClient.payload(Connection(model = "fixture"), emptyList(), chatTools = true, toolSpecs = PhoneTools.specs + buildJsonObject { put("name", "web_search"); put("description", "d"); put("parameters", buildJsonObject {}) })
        assertEquals(false, chat.getValue("parallel_tool_calls").jsonPrimitive.boolean)
        // Everything the guide names exists, so the model is never sent to a tool it does not have.
        assertTrue(Regex("phone_[a-z]+").findAll(PhoneTools.GUIDE).map { it.value }.toSet().all { it in PhoneTools.names })
    }
    @Test fun guidanceChoosesCapabilitiesAndWholeValuesWithoutAppOrTaskSpecificRules() {
        val type = PhoneTools.specs.single { it.text("name") == "phone_type" }.text("description")
        assertTrue(type.contains("whole value")); assertTrue(type.contains("set_text")); assertTrue(type.contains("input role alone"))
        assertTrue(PhoneTools.GUIDE.contains("highest-level supported tool"))
        assertTrue(PhoneTools.GUIDE.contains("complete intended value"))
        assertTrue(PhoneTools.GUIDE.contains("Capabilities never override permissions"))
        assertTrue(PhoneTools.GUIDE.contains("missing actions field is unknown"))
        assertTrue(PhoneTools.GUIDE.contains("do not repeat the step"))
        for (specific in listOf("popupcalculator", "calc_edt_formula", "23×17", "23*17")) {
            assertFalse(type.contains(specific)); assertFalse(PhoneTools.GUIDE.contains(specific))
        }
    }
    @Test fun backgroundDeliveryIsExplicitAndCannotBeUsedAsAnArbitraryParameter() {
        assertEquals("app_state", canonical("phone_finish", "outcome" to "achieved", "summary" to "done", "screen" to "s", "visible_text" to "Shown", "delivery" to "app_state").text("delivery"))
        assertEquals(JsonPrimitive(false), canonical("phone_open", "app" to "fixture.app", "background" to false)["background"])
        assertTrue(runCatching { canonical("phone_finish", "outcome" to "achieved", "summary" to "done", "screen" to "s", "visible_text" to "Shown", "delivery" to "keep_forever") }.isFailure)
        assertTrue(runCatching { canonical("phone_tap", "screen" to "s", "id" to 1, "delivery" to "app_state") }.isFailure)
        assertFalse(PhoneTools.GUIDE.contains("persistent background operation is not available"))
        val bgGuide = PhoneTools.guide(backgroundEnabled = true)
        assertTrue(bgGuide.contains("persistent background operation is not available"))
        assertTrue(bgGuide.contains("native confirmation"))
        assertFalse(PhoneTools.expand(listOf(buildJsonObject { put("name", "phone_action") }), "phone_action", includeShell = false).any { it.text("name") == "android_shell" })
        assertTrue(PhoneTools.expand(listOf(buildJsonObject { put("name", "phone_action") }), "phone_action", includeShell = true).any { it.text("name") == "android_shell" })
    }
}
