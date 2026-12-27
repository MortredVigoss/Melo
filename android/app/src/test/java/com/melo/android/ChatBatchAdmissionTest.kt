package com.melo.android

import com.melo.android.chat.ChatDeviceBatch
import com.melo.android.chat.completionData
import com.melo.android.chat.ChatPhoneUse
import com.melo.android.chat.PhoneDispatchEvidence
import com.melo.android.chat.dispatchAdmitted
import com.melo.android.chat.mixedQuestion
import com.melo.android.data.text
import com.melo.android.device.DeviceCall
import com.melo.android.device.DeviceToolResult
import com.melo.android.device.PhoneBatchGuard
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ChatBatchAdmissionTest {
    private fun action(name: String) = DeviceCall(name, "phone_action", buildJsonObject {
        put("action", name)
        put("screen_id", "old")
        put("node_id", "n2")
        if (name == "type_text") put("text", "draft")
    })

    private fun screen(id: String, node: String, pkg: String = "app", window: Int = 5, stable: Boolean = true) =
        DeviceToolResult(buildJsonObject {
            put("ok", true)
            put("screen_id", id)
            put("package_name", pkg)
            put("window_id", window)
            put("display_id", 0)
            put("stable", stable)
            put("nodes", buildJsonArray {
                add(buildJsonObject {
                    put("node_id", node)
                    put("view_id", "field")
                    put("enabled", true)
                    put("editable", true)
                    put("focused", id == "new")
                })
            })
        }, jpeg = "image-payload")

    @Test fun unansweredQuestionBlocksAllSiblingsInAnyOrder() {
        val ask = DeviceCall("choice", "ask_user", buildJsonObject {})
        assertTrue(mixedQuestion(listOf(action("tap"), ask)))
        assertTrue(mixedQuestion(listOf(ask, action("type_text"))))
        assertTrue(mixedQuestion(listOf(ask, ask.copy(id = "another"))))
        assertFalse(mixedQuestion(listOf(ask)))
        assertFalse(mixedQuestion(listOf(action("tap"), action("screen"))))
    }

    @Test fun allDeviceAdaptersStopBeforeDispatchAndTheirSiblingsStayStopped() = runBlocking {
        for (name in listOf("phone_action", "run_workflow", "phone_workflow", "phone_use")) {
            assertTrue(name in ChatPhoneUse.actionTools)
            val batch = ChatDeviceBatch(screen("old", "n2"))
            val first = action("tap").copy(name = name)
            val next = action("type_text")
            var actions = 0
            var checks = 0
            for (call in listOf(first, next)) {
                val decision = batch.prepare(call)
                if (decision is PhoneBatchGuard.Decision.Skipped) {
                    assertSame(next, call)
                    assertEquals("PRIOR_ACTION_FAILED", decision.code)
                    continue
                }
                val result = dispatchAdmitted(call.name, {
                    checks++
                    DeviceToolResult.error("declined", "user_declined")
                }) { actions++; screen("new", "n5") }
                batch.record(call.name, call.arguments, result, executed = false)
            }
            assertEquals(1, checks)
            assertEquals(0, actions)
            assertNull(batch.lastScreen)
        }
    }

    @Test fun onlyThePreviousRoundScreenCanAnchorTypedInput() {
        val read = ChatDeviceBatch(null)
        read.record("phone_action", action("observe").arguments, screen("old", "n2"), true)
        val initial = read.lastScreen
        assertNotNull(initial)
        assertNull(initial!!.jpeg)
        val tap = action("tap")
        val type = action("type_text")
        fun chain(before: DeviceToolResult?, after: DeviceToolResult): PhoneBatchGuard.Decision {
            val batch = ChatDeviceBatch(before)
            val prepared = batch.prepare(tap) as PhoneBatchGuard.Decision.Ready
            batch.record(tap.name, prepared.arguments, after, true)
            return batch.prepare(type)
        }
        val mapped = chain(initial, screen("new", "n5")) as PhoneBatchGuard.Decision.Ready
        assertEquals("n5", mapped.arguments.text("node_id"))
        assertEquals("new", mapped.arguments.text("screen_id"))
        assertTrue(chain(null, screen("new", "n5")) is PhoneBatchGuard.Decision.Skipped)
        assertTrue(chain(initial, screen("new", "n5", "other")) is PhoneBatchGuard.Decision.Skipped)
        assertTrue(chain(initial, screen("new", "n5", window = 9)) is PhoneBatchGuard.Decision.Skipped)
    }

    @Test fun nativeFailureOrTerminalResultCannotAuthorizeFurtherDeviceCalls() {
        for (outcome in listOf(
            DeviceToolResult.error("failed"),
            DeviceToolResult(buildJsonObject { put("ok", true); put("code", "user_declined") }),
        )) {
            val batch = ChatDeviceBatch(screen("old", "n2"))
            batch.record("phone_action", action("tap").arguments, outcome, true)
            assertNull(batch.lastScreen)
            assertTrue(batch.prepare(action("observe")) is PhoneBatchGuard.Decision.Skipped)
        }
        for (name in listOf("run_workflow", "phone_workflow", "phone_use", "phone_action")) {
            val batch = ChatDeviceBatch(screen("old", "n2"))
            batch.record(name, action("finish").arguments, screen("new", "n5"), true)
            assertNull(batch.lastScreen)
            assertTrue(batch.prepare(action("type_text")) is PhoneBatchGuard.Decision.Skipped)
        }
    }

    @Test fun missingOrUnsettledScreenReplacesThePreviousBaselineWithNothing() {
        for (reply in listOf(
            DeviceToolResult(buildJsonObject { put("ok", true) }),
            screen("new", "n5", stable = false),
            screen("new", "n5", pkg = ""),
        )) {
            val batch = ChatDeviceBatch(screen("old", "n2"))
            batch.record("phone_action", action("observe").arguments, reply, true)
            assertNull(batch.lastScreen)
        }
    }

    @Test fun browserNeedsTheExactCurrentTurnOrVerifiedSearchUrlAndShellNeedsBothGrants() = runBlocking {
        val explicit = "https://example.org/page?part=1#section"
        val observed = "https://example.org/observed"
        val fromOtherTurn = "https://example.org/older"
        val denied = "https://example.org/failed"
        val policy = PhoneDispatchEvidence(listOf(explicit), shellOffered = true)
        val past = PhoneDispatchEvidence(listOf(fromOtherTurn), shellOffered = true)
        fun source(url: String) = listOf(buildJsonObject { put("url", url) })
        policy.addSearchSources(source(denied), verified = false)
        policy.addSearchSources(source(observed), verified = true)
        var effects = 0
        suspend fun attempt(scope: PhoneDispatchEvidence, args: JsonObject, shell: Boolean = true) =
            dispatchAdmitted("phone_action", admission = { scope.refusal(args) { shell } }) {
                effects++
                DeviceToolResult(buildJsonObject { put("ok", true) })
            }
        fun browser(url: String) = buildJsonObject {
            put("action", "intent"); put("kind", "browser"); put("url", url)
        }
        for (url in listOf(fromOtherTurn, denied, explicit + "more", explicit.replace("1", "2"), "")) {
            val result = attempt(policy, browser(url))
            assertEquals("BROWSER_URL_NOT_IN_EVIDENCE", result.data.text("code"))
        }
        assertFalse(attempt(past, browser(observed)).ok)
        val shell = buildJsonObject { put("action", "shell") }
        assertFalse(attempt(policy, shell, shell = false).ok)
        assertFalse(attempt(PhoneDispatchEvidence(emptyList(), shellOffered = false), shell).ok)
        assertEquals(0, effects)
        assertTrue(attempt(policy, browser(explicit)).ok)
        assertTrue(attempt(policy, browser(observed)).ok)
        assertTrue(attempt(policy, shell).ok)
        assertEquals(3, effects)
    }

    @Test fun pageParserReceiptsCarryReadExtentWithoutPromotingEmptyOrRejectedResponses() {
        val url = "https://example.org/target"
        val args = buildJsonObject { put("url", url) }
        for (mode in listOf("text", "static_html")) {
            val page = buildJsonObject {
                put("url", url); put("ok", true); put("text", "Body"); put("reading", mode); put("truncated", false)
            }
            fun reading(vararg changes: Pair<String, JsonPrimitive>, executed: Boolean = true) =
                completionData("fetch_url", args, DeviceToolResult(JsonObject(page + changes.toMap())), executed).text("reading")
            assertEquals("extracted", reading())
            assertEquals("partial", reading("truncated" to JsonPrimitive(true)))
            assertEquals("partial", reading("offset" to JsonPrimitive(1)))
            assertEquals("unread", reading("text" to JsonPrimitive("")))
            assertEquals("unread", reading("url" to JsonPrimitive("https://example.org/unrelated")))
            assertEquals("unread", reading("ok" to JsonPrimitive(false)))
            assertEquals("unread", reading(executed = false))
            assertEquals("snippet", reading("reading" to JsonPrimitive("snippet")))
            assertEquals("unknown", reading("reading" to JsonPrimitive("unknown")))
            assertEquals("unknown", reading("reading" to JsonPrimitive("")))
            assertEquals("unknown", reading("reading" to JsonPrimitive("extracted")))
            assertEquals(mode, completionData("web_search", args, DeviceToolResult(page), true).text("reading"))
            assertEquals(mode, page.text("reading"))
        }
    }
}
