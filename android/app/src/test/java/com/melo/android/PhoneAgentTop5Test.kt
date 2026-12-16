package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class PhoneAgentTop5Test {
    @Test fun browserIntentAcceptsPublicHttpsAndRejectsUnsafeSchemesPrivateIpsAndCredentials() {
        assertTrue(DeviceIntents.isSafeBrowserUrl("https://example.com"))
        assertTrue(DeviceIntents.isSafeBrowserUrl("https://www.google.com/search?q=Android"))
        assertTrue(DeviceIntents.isSafeBrowserUrl("http://iana.org/help/example-domains"))
        for (url in listOf("https://fda.gov", "https://fc.example.org", "https://[2606:4700:4700::1111]/")) {
            assertTrue(url, DeviceIntents.isSafeBrowserUrl(url))
        }

        for (bad in listOf(
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "content://settings/secure",
            "intent://scan/#Intent;end",
            "https://user:pass@example.com",
            "http://localhost:8080/admin",
            "http://127.0.0.1/secret",
            "http://10.0.0.1/internal",
            "http://192.168.1.1/router",
            "http://172.16.0.1/private",
            "http://169.254.169.254/latest/meta-data",
            "https://[::1]/local",
            "http://[0:0:0:0:0:0:0:1]/",
            "https://[fd12:3456::1]/",
            "https://[::ffff:192.168.0.12]/",
            "https://[fe90::1]/",
            "https://home.localhost/",
            "http://0.0.0.0/",
            "https://intranet/",
            "https://example.com:70000/",
            "https://@example.com/",
            "https://0177.0.0.1/",
        )) {
            assertFalse("Must reject unsafe URL: $bad", DeviceIntents.isSafeBrowserUrl(bad))
            assertTrue(
                "DeviceTools.validate must reject unsafe browser URL: $bad",
                runCatching { DeviceTools.validate(buildJsonObject { put("action", "intent"); put("kind", "browser"); put("url", bad) }) }.isFailure,
            )
        }
        DeviceTools.validate(buildJsonObject { put("action", "intent"); put("kind", "browser"); put("url", "https://example.com") })
        assertEquals("browser", PhoneTools.canonical("phone_intent", buildJsonObject { put("kind", "browser"); put("url", "https://example.com") })!!.text("kind"))
    }

    @Test fun steppedScreenCompactionOnlyTriggersAfterThresholdAndKeepsLatestScreensIntact() {
        fun toolResult(step: Int): JsonObject = buildJsonObject {
            put("role", "user")
            put("content", buildJsonArray {
                add(buildJsonObject {
                    put("type", "tool_result")
                    put("tool_use_id", "c$step")
                    put("content", """{"ok":true,"action":"tap","package_name":"com.app","screen_id":"s$step"}""" + "\nScreen:\n[1] button \"Item $step\"\n" + "x".repeat(400))
                })
            })
        }
        val history = mutableListOf(buildJsonObject { put("role", "user"); put("content", "Do a long task") })
        // 8 screens (< keepRecent(3) + triggerExcess(6) = 9) -> should NOT compact yet (protects prompt cache!)
        for (i in 1..8) history += toolResult(i)
        assertFalse(DeviceContextBudget.compactOldScreens(history, "anthropic", keepRecent = 3, triggerExcess = 6))

        // 9th screen -> compacts oldest 6, keeps latest 3 full screen outlines intact!
        history += toolResult(9)
        assertTrue(DeviceContextBudget.compactOldScreens(history, "anthropic", keepRecent = 3, triggerExcess = 6))
        for (i in 1..6) {
            val content = history[i]["content"]!!.jsonArray.single().jsonObject.text("content")
            assertFalse("Step $i should be compacted", content.contains("\nScreen:\n"))
            assertTrue("Step $i should keep compacted receipt", content.contains("\"compacted\":true"))
        }
        for (i in 7..9) {
            val content = history[i]["content"]!!.jsonArray.single().jsonObject.text("content")
            assertTrue("Recent step $i must remain intact", content.contains("\nScreen:\n"))
        }
    }

    @Test fun compactionKeepsSiblingResultsAndDistinctToolReceipts() {
        fun screen(id: String) = """{"ok":true,"action":"tap","screen_id":"$id"}""" + "\nEffects applied\nScreen:\noutline"
        fun result(id: String, text: String) = buildJsonObject {
            put("type", "tool_result"); put("tool_use_id", id); put("content", text)
        }
        val other = result("files", """{"ok":true,"saved":"entry"}""")
        val row = buildJsonObject {
            put("role", "user")
            put("content", JsonArray(listOf(result("a", screen("s1")), other, result("b", screen("s2")), result("c", screen("s3")))))
        }
        val history = mutableListOf(row)
        assertTrue(DeviceContextBudget.compactOldScreens(history, "anthropic", keepRecent = 1, triggerExcess = 2))
        val results = history.single().getValue("content").jsonArray
        assertEquals(other, results[1])
        for ((index, id) in listOf(0 to "s1", 2 to "s2")) {
            val raw = results[index].jsonObject.text("content")
            assertEquals(id, DeviceModelText.receipt(raw)?.text("screen_id"))
            assertTrue(raw.contains("Effects applied"))
            assertFalse(raw.contains("\nScreen:\n"))
        }
        assertEquals(result("c", screen("s3")), results[3])
        assertFalse(DeviceContextBudget.compactOldScreens(history, "anthropic", keepRecent = 1, triggerExcess = 2))
    }

    @Test fun phoneTypeAllowsOmittedIdOnlyForTheSameVerifiedFocus() {
        val canonical = PhoneTools.canonical("phone_type", buildJsonObject {
            put("screen", "s1"); put("text", "query"); put("submit", true)
        })!!
        DeviceTools.validate(canonical)
        assertEquals("", canonical.text("node_id"))
        for (id in listOf(JsonPrimitive(""), JsonPrimitive("   "), JsonNull, JsonPrimitive(7))) {
            assertTrue(runCatching { DeviceTools.validate(JsonObject(canonical + ("node_id" to id))) }.isFailure)
        }
        val tap = buildJsonObject { put("action", "tap"); put("screen_id", "s1"); put("node_id", "n1") }
        fun field(id: String, view: String = "query", focus: Boolean = true) = buildJsonObject {
            put("node_id", id); put("view_id", view); put("editable", true); put("focused", focus); put("enabled", true)
        }
        fun screen(id: String, pkg: String = "com.android.settings", window: Int = 3,
                   nodes: List<JsonObject> = listOf(field("n7")), display: Int = 0) = DeviceToolResult(buildJsonObject {
            put("ok", true); put("screen_id", id); put("package_name", pkg)
            put("window_id", window); put("display_id", display); put("nodes", JsonArray(nodes))
        })
        val initial = screen("s1", nodes = listOf(field("n1", focus = false)))
        fun chain(next: DeviceToolResult, before: DeviceToolResult? = initial, request: JsonObject = canonical): PhoneBatchGuard.Decision {
            val guard = PhoneBatchGuard(initialScreen = before)
            assertTrue(guard.prepare(tap) is PhoneBatchGuard.Decision.Ready)
            guard.record(tap, next)
            return guard.prepare(request)
        }
        val ready = chain(screen("s2")) as PhoneBatchGuard.Decision.Ready
        assertEquals("s2", ready.arguments.text("screen_id"))
        assertEquals("n7", ready.arguments.text("node_id"))
        assertEquals("query", ready.arguments.text("text"))
        assertTrue(chain(screen("s2"), before = null) is PhoneBatchGuard.Decision.Skipped)
        assertTrue(chain(screen("s2"), request = JsonObject(canonical + ("screen_id" to JsonPrimitive("other")))) is PhoneBatchGuard.Decision.Skipped)
        fun unsettled(frame: DeviceToolResult) = DeviceToolResult(JsonObject(frame.data + ("stable" to JsonPrimitive(false))))
        assertTrue(chain(unsettled(screen("s2"))) is PhoneBatchGuard.Decision.Skipped)
        assertTrue(chain(screen("s2"), before = unsettled(initial)) is PhoneBatchGuard.Decision.Skipped)
        val overlay = screen("s2", pkg = "com.google.android.settings.intelligence")
        for (next in listOf(overlay, screen("s2", pkg = "another.app"), screen("s2", window = 4),
            screen("s2", display = 2), screen("s2", nodes = emptyList()),
            screen("s2", nodes = listOf(field("n7", focus = false))),
            screen("s2", nodes = listOf(field("n1", view = "recipient"))),
            screen("s2", nodes = listOf(field("n7"), field("n8", focus = false))),
            screen("s2", nodes = listOf(field("n7"), field("n8", view = "other"))))) {
            assertTrue(next.data.toString(), chain(next) is PhoneBatchGuard.Decision.Skipped)
        }
        // A new turn may explicitly target the observed overlay. It cannot
        // silently receive text requested on the previous app's screen.
        val explicit = JsonObject(canonical + mapOf("screen_id" to JsonPrimitive("s2"), "node_id" to JsonPrimitive("n7")))
        assertTrue(PhoneBatchGuard(overlay).prepare(explicit) is PhoneBatchGuard.Decision.Ready)
        assertTrue(chain(DeviceToolResult.error("denied", "user_declined")) is PhoneBatchGuard.Decision.Skipped)
    }

    @Test fun observationPolicyAutoScreenshotsSparseBrowserWebViewButStaysTextOnlyForRichPages() {
        val chromeSparseToolbarOnly = buildJsonArray {
            add(buildJsonObject { put("view_id", "com.android.chrome:id/url_bar"); put("text", "example.com"); put("editable", true); put("enabled", true) })
            add(buildJsonObject { put("view_id", "com.android.chrome:id/tab_switcher_button"); put("description", "See 1 tab"); put("clickable", true); put("enabled", true) })
            add(buildJsonObject { put("view_id", "com.android.chrome:id/menu_button"); put("description", "More options"); put("clickable", true); put("enabled", true) })
        }
        assertTrue(ObservationPolicy.needsScreenshot(chromeSparseToolbarOnly, requested = false, packageName = "com.android.chrome"))

        val editing = buildJsonObject { put("editable", true); put("focused", true); put("text", "Draft") }
        assertFalse(ObservationPolicy.needsScreenshot(JsonArray(chromeSparseToolbarOnly + editing), packageName = "com.android.chrome"))
        val webView = buildJsonObject { put("class_name", "android.webkit.WebView"); put("text", "partial") }
        assertTrue(ObservationPolicy.needsScreenshot(JsonArray(listOf(webView))))
        val chromeRichPage = buildJsonArray {
            add(buildJsonObject { put("view_id", "com.android.chrome:id/url_bar"); put("text", "example.com"); put("editable", true); put("enabled", true) })
            add(buildJsonObject { put("text", "Example Domain"); put("enabled", true) })
            add(buildJsonObject { put("text", "This domain is for use in documentation examples."); put("enabled", true) })
            add(buildJsonObject { put("text", "More information..."); put("clickable", true); put("enabled", true) })
        }
        assertFalse(ObservationPolicy.needsScreenshot(chromeRichPage, requested = false, packageName = "com.android.chrome"))
    }
}
