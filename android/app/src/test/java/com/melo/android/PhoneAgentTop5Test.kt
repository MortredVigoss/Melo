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

    @Test fun phoneTypeAllowsOmittedIdAndBatchGuardChainsTapIntoFocusInputAcrossSettingsOverlay() {
        // Omitting id on phone_type is valid and canonicalizes cleanly
        val canonical = PhoneTools.canonical("phone_type", buildJsonObject { put("screen", "s1"); put("text", "Bluetooth"); put("submit", true) })!!
        DeviceTools.validate(canonical)
        assertEquals("", canonical.text("node_id"))

        // BatchGuard chains tap on Settings search bar -> type_text with omitted id in Settings Intelligence overlay!
        val guard = PhoneBatchGuard()
        val tapArgs = buildJsonObject { put("action", "tap"); put("screen_id", "s1"); put("node_id", "n1") }
        assertTrue(guard.prepare(tapArgs) is PhoneBatchGuard.Decision.Ready)
        val afterTap = DeviceToolResult(buildJsonObject {
            put("ok", true); put("screen_id", "s2"); put("package_name", "com.android.settings")
            put("nodes", buildJsonArray { add(buildJsonObject { put("node_id", "n1"); put("text", "Search settings") }) })
        })
        guard.record(tapArgs, afterTap)

        val guard2 = PhoneBatchGuard()
        guard2.prepare(tapArgs)
        val overlayScreen = DeviceToolResult(buildJsonObject {
            put("ok", true); put("screen_id", "s2"); put("package_name", "com.google.android.settings.intelligence")
            put("nodes", buildJsonArray {
                add(buildJsonObject { put("node_id", "n7"); put("editable", true); put("focused", true); put("enabled", true) })
            })
        })
        // First step opened settings, second step tapped into intelligence overlay
        guard2.record(buildJsonObject { put("action", "open_app"); put("package_name", "com.android.settings") }, afterTap)
        guard2.prepare(tapArgs)
        guard2.record(tapArgs, overlayScreen)
        val typeDecision = guard2.prepare(buildJsonObject { put("action", "type_text"); put("screen_id", "s1"); put("text", "Bluetooth"); put("submit", true) })
        assertTrue(typeDecision is PhoneBatchGuard.Decision.Ready)
        assertEquals("s2", (typeDecision as PhoneBatchGuard.Decision.Ready).arguments.text("screen_id"))
        assertEquals("n7", typeDecision.arguments.text("node_id"))
    }

    @Test fun observationPolicyAutoScreenshotsSparseBrowserWebViewButStaysTextOnlyForRichPages() {
        val chromeSparseToolbarOnly = buildJsonArray {
            add(buildJsonObject { put("view_id", "com.android.chrome:id/url_bar"); put("text", "example.com"); put("editable", true); put("enabled", true) })
            add(buildJsonObject { put("view_id", "com.android.chrome:id/tab_switcher_button"); put("description", "See 1 tab"); put("clickable", true); put("enabled", true) })
            add(buildJsonObject { put("view_id", "com.android.chrome:id/menu_button"); put("description", "More options"); put("clickable", true); put("enabled", true) })
        }
        assertTrue(ObservationPolicy.needsScreenshot(chromeSparseToolbarOnly, requested = false, packageName = "com.android.chrome"))

        val chromeRichPage = buildJsonArray {
            add(buildJsonObject { put("view_id", "com.android.chrome:id/url_bar"); put("text", "example.com"); put("editable", true); put("enabled", true) })
            add(buildJsonObject { put("text", "Example Domain"); put("enabled", true) })
            add(buildJsonObject { put("text", "This domain is for use in documentation examples."); put("enabled", true) })
            add(buildJsonObject { put("text", "More information..."); put("clickable", true); put("enabled", true) })
        }
        assertFalse(ObservationPolicy.needsScreenshot(chromeRichPage, requested = false, packageName = "com.android.chrome"))
    }
}
