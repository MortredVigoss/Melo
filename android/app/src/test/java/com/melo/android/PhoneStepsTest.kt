package com.melo.android

import com.melo.android.data.*
import com.melo.android.device.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

/** The steps added on 2026-11-14 (scroll, typing that submits, system requests, handing over), as scripts, ledgers and limits see them. */
class PhoneStepsTest {
    private fun args(action: String, vararg fields: Pair<String, Any>) = buildJsonObject { put("action", action); fields.forEach { (key, value) -> when (value) { is Int -> put(key, value); is Boolean -> put(key, value); else -> put(key, value.toString()) } } }
    private fun node(id: String, text: String = "", viewId: String = "", editable: Boolean = false, scrollable: Boolean = false) = buildJsonObject {
        put("node_id", id); put("text", text); put("description", ""); put("view_id", viewId); put("class_name", if (editable) "android.widget.EditText" else "android.view.View")
        put("enabled", true); put("editable", editable); put("clickable", !scrollable); put("scrollable", scrollable); if (editable) put("focused", true)
        put("bounds", buildJsonArray { add(0); add(100); add(1000); add(900) })
    }
    private val list = node("n2", viewId = "fixture.app:id/results", scrollable = true)
    private val editor = node("n1", viewId = "fixture.app:id/search", editable = true)
    private fun screen(id: String = "screen", nodes: List<JsonObject> = listOf(editor, list, node("n3", "Ready", "fixture.app:id/title")), extra: JsonObjectBuilder.() -> Unit = {}) = DeviceToolResult(buildJsonObject {
        put("ok", true); put("screen_id", id); put("window_id", 17); put("window_title", "Main"); put("package_name", "fixture.app"); put("stable", true)
        put("window_width", 1080); put("window_height", 2400); put("image_width", 1000); put("image_height", 1000); put("nodes", JsonArray(nodes)); extra()
    })
    private fun finished() = DeviceToolResult(JsonObject(screen().data + ("verification" to JsonPrimitive("visible_facts"))))
    private val finish = args("finish", "outcome" to "achieved", "summary" to "done", "screen_id" to "screen", "expected_package" to "fixture.app", "visible_text" to "Ready")
    private fun recorder(vararg steps: Pair<JsonObject, DeviceToolResult>) = ScriptRecorder("Search fixture for query").also { recorder ->
        recorder.record(args("open_app", "package_name" to "fixture.app"), screen { put("target_package", "fixture.app") })
        steps.forEach { (arguments, result) -> recorder.record(arguments, result) }
        recorder.record(finish, finished())
    }

    @Test fun scrollingAListIsRecordedAsTheFingerMovementAScriptReplays() {
        val recorded = recorder(args("scroll", "screen_id" to "screen", "direction" to "down") to screen { put("scrolled_node_id", "n2"); put("effect_state", "applied") }).compile("scope", "run")!!
        val step = recorded.steps.single { it.action == "swipe" }
        // To see what is further down the finger moves up.
        assertEquals("up", step.direction); assertEquals("fixture.app:id/results", step.selector!!.viewId); assertEquals(true, step.selector!!.scrollable)
        assertEquals(1080, step.windowWidth); assertEquals(2400, step.windowHeight)
    }
    @Test fun aScrollThatDidNotMoveLeavesNoStepAndOneWithoutAListCannotBeReplayed() {
        val still = recorder(args("scroll", "screen_id" to "screen", "direction" to "down") to screen { put("scrolled", false); put("scrolled_node_id", "n2"); put("effect_state", "read") })
        assertEquals(listOf("open_app"), still.compile("scope", "run")!!.steps.map { it.action })
        val gesture = recorder(args("scroll", "screen_id" to "screen", "direction" to "down") to screen { put("effect_state", "applied") })
        assertNull(gesture.compile("scope", "run")); assertTrue(gesture.unsupported.isNotBlank())
    }
    @Test fun typingThatAlsoSubmitsIsTwoScriptStepsAndReplaysAsSuch() = runBlocking {
        val typed = args("type_text", "screen_id" to "screen", "node_id" to "n1", "text" to "query", "submit" to true)
        val recorded = recorder(typed to screen { put("submitted", true) }).compile("scope", "run")!!
        assertEquals(listOf("open_app", "type_text", "submit_input"), recorded.steps.map { it.action })
        assertEquals(recorded.steps[1].selector, recorded.steps[2].selector); assertEquals(listOf("input_1"), recorded.parameters)
        // Filled but not submitted is one step: nothing was submitted, so nothing is replayed as a submission.
        val filled = recorder(typed to screen { put("submitted", false) }).compile("scope", "run")!!
        assertEquals(listOf("open_app", "type_text"), filled.steps.map { it.action })
    }
    @Test fun stepsWithNoFixedPageOrDoneByTheUserAreNeverCachedAsAScript() {
        val cases = listOf(
            args("intent", "kind" to "navigate", "destination" to "Home") to screen { put("effect_state", "applied") },
            args("handoff", "reason" to "请登录") to screen(),
            args("recents") to screen { put("effect_state", "applied") },
            args("tap", "screen_id" to "screen", "node_id" to "n3", "long" to true) to screen(),
            args("collect", "screen_id" to "screen", "node_id" to "n2") to screen { put("effect_state", "applied") },
        )
        for ((arguments, result) in cases) {
            val recorded = recorder(arguments to result)
            assertNull(arguments.text("action"), recorded.compile("scope", "run")); assertTrue(recorded.unsupported.isNotBlank())
        }
        // Reading a list that fits on one page moved nothing, so the rest of the task can still be replayed.
        assertNotNull(recorder(args("collect", "screen_id" to "screen", "node_id" to "n2") to screen { put("effect_state", "read") }).compile("scope", "run"))
    }
    @Test fun aFailedNewStepThatMayHaveActedStopsCachingAndARefusalBeforeActingDoesNot() {
        val failed = recorder(args("scroll", "screen_id" to "screen", "direction" to "down") to DeviceToolResult.error("gesture cancelled", "execution_error"))
        assertNull(failed.compile("scope", "run"))
        val refused = recorder(args("type_text", "screen_id" to "screen", "node_id" to "n1", "text" to "123456") to DeviceToolResult.error(DeviceSafetyPolicy.SECRET_FIELD, "secret_field"))
        assertNotNull(refused.compile("scope", "run"))
    }

    private class Native(private val results: (JsonObject) -> JsonObject) : DeviceExecutor {
        var sequence = 0
        override fun cacheEnvironment(displayId: Int, packages: Set<String>) = CacheEnvironment("folded", packages.associateWith { 1L })
        override suspend fun begin(displayId: Int, screenshots: Boolean) {}
        override fun end() {}
        override suspend fun execute(arguments: JsonObject) = DeviceToolResult(JsonObject(buildJsonObject {
            put("ok", true); put("screen_id", "screen-${++sequence}"); put("package_name", "fixture.app"); put("window_title", "Main"); put("stable", true)
            put("nodes", buildJsonArray { add(buildJsonObject { put("node_id", "n1"); put("text", "Ready") }) })
        } + results(arguments)))
    }
    @Test fun theLedgerOfAppliedEffectsNamesTheNewStepsAndLeavesOutOnesThatChangedNothing() = runBlocking {
        val native = Native { arguments -> buildJsonObject {
            put("effect_state", if (arguments.text("action") in setOf("observe", "collect", "handoff") || arguments.text("direction") == "up") "read" else "applied")
            if (arguments.text("action") == "type_text") put("submitted", true)
        } }
        val session = DeviceActionSession(native, "scope", DeviceRun(goal = "goal", connectionName = "root"), {}, {})
        var last = session.execute(args("intent", "kind" to "navigate", "destination" to "Home"))
        for (step in listOf(args("scroll", "direction" to "down"), args("scroll", "direction" to "up"), args("collect", "node_id" to "n1"), args("handoff", "reason" to "请登录"),
            args("type_text", "node_id" to "n1", "text" to "query", "submit" to true), args("recents")))
            last = session.execute(JsonObject(step + ("screen_id" to JsonPrimitive(last.data.text("screen_id")))))
        val effects = last.data.getValue("applied_effects").jsonArray.map { it.jsonObject }
        assertEquals(listOf("intent", "scroll", "type_text", "recents"), effects.map { it.text("action") })
        assertEquals("navigate", effects[0].text("kind")); assertEquals("down", effects[1].text("direction")); assertEquals(true, effects[2].getValue("submitted").jsonPrimitive.boolean)
        session.close()
    }
    @Test fun aProofOfCompletionDoesNotSurviveTheUserOrAListReadMovingTheScreen() = runBlocking {
        val recipes = mutableListOf<DeviceScript>()
        val native = Native { buildJsonObject { put("effect_state", "read") } }
        val session = DeviceActionSession(native, "scope", DeviceRun(goal = "goal", connectionName = "root"), {}, { recipes += it })
        val first = session.execute(args("observe"))
        session.execute(args("checkpoint", "goal" to "Reach the ready page", "screen_id" to first.data.text("screen_id"), "expected_package" to "fixture.app", "visible_text" to "Ready"))
        val after = session.execute(args("handoff", "reason" to "请登录"))
        assertTrue(after.ok)
        session.close(rootCompleted = true)
        assertEquals("partial", session.run.status)
        // Without anything moving the screen in between, the same proof completes the run.
        val kept = DeviceActionSession(Native { buildJsonObject { put("effect_state", "read") } }, "scope", DeviceRun(goal = "goal", connectionName = "root"), {}, {})
        val seen = kept.execute(args("observe"))
        kept.execute(args("checkpoint", "goal" to "Reach the ready page", "screen_id" to seen.data.text("screen_id"), "expected_package" to "fixture.app", "visible_text" to "Ready"))
        kept.close(rootCompleted = true)
        assertEquals("achieved", kept.run.status)
    }

    @Test fun appsThatHoldOtherAccountsKeysAreNeverReadAndPermissionSurfacesAreNeverOperated() {
        assertTrue(DeviceSafetyPolicy.protectedApp("com.google.android.apps.authenticator2")); assertTrue(DeviceSafetyPolicy.protectedApp("com.x8bit.bitwarden"))
        assertFalse(DeviceSafetyPolicy.protectedApp("com.android.settings")); assertFalse(DeviceSafetyPolicy.protectedApp("com.tencent.mm"))
        assertTrue(DeviceSafetyPolicy.readOnly("com.google.android.permissioncontroller")); assertTrue(DeviceSafetyPolicy.readOnly("com.android.packageinstaller"))
        // Settings stays operable: toggling Wi-Fi or Bluetooth is what the user asks for.
        assertFalse(DeviceSafetyPolicy.readOnly("com.android.settings")); assertFalse(DeviceSafetyPolicy.readOnly("com.android.systemui"))
    }
    @Test fun aCodeOrCardFieldIsRecognisedByItsNameAndAnOrdinaryFieldIsNot() {
        fun field(description: String = "", viewId: String = "", editable: Boolean = true) = DeviceTarget(1, viewId, "android.widget.EditText", "", description, listOf(0, 0, 10, 10), true, editable, true, true, false)
        for (name in listOf("验证码", "请输入短信校验码", "Verification code", "One-time code", "CVV", "Card number", "支付密码", "Enter PIN", "Password"))
            assertTrue(name, DeviceSafetyPolicy.secretField(field(description = name)))
        assertTrue(DeviceSafetyPolicy.secretField(field(viewId = "fixture.app:id/otp_input")))
        for (name in listOf("搜索", "Search", "Message", "收件人", "Shipping address", "Spinning wheel", "Search hotpot")) assertFalse(name, DeviceSafetyPolicy.secretField(field(description = name)))
        assertFalse(DeviceSafetyPolicy.secretField(field(description = "验证码", editable = false)))
    }
    @Test fun movingMoneyAndUninstallingAreConfirmedLikeSendingAndDeleting() {
        fun button(text: String) = DeviceTarget(1, "", "android.widget.Button", text, "", listOf(0, 0, 10, 10), true, false, true, true, false)
        for (text in listOf("转账", "确认转账", "提现", "卸载", "Transfer", "Withdraw", "Uninstall", "发送", "删除")) assertTrue(text, DeviceTargetPolicy.needsConfirmation("tap", button(text)))
        for (text in listOf("下一步", "搜索", "Settings", "Transferred files", "已安装")) assertFalse(text, DeviceTargetPolicy.needsConfirmation("tap", button(text)))
    }
    /** 2026-11-15: dsh-Go's SensitiveWords, with the long-label rule and view-id words. */
    @Test fun theConfirmationWordsAreDshGosAndALongLabelCountsOnlyAtItsEnds() {
        for (text in listOf("发布", "发红包", "清空聊天记录", "注销账号", "退出登录", "授权", "同意并继续", "拨打电话", "Post", "Log out", "Sign out", "Call", "Clear all", "Place order"))
            assertNotNull(text, DeviceTargetPolicy.sensitiveWord(text, ""))
        for (text in listOf("Buyer protection", "Callback settings", "Postcode", "历史记录", "回顾那场发布会的长标题文章，标题里只是提到了这个词而已没有别的意思吧"))
            assertNull(text, DeviceTargetPolicy.sensitiveWord(text, ""))
        // A message that happens to hold the word is content; a long label that opens or closes with it is still a control.
        assertNull(DeviceTargetPolicy.sensitiveWord("我已经把文件发送给你了，记得查收一下附件里的表格内容", ""))
        assertEquals("发送", DeviceTargetPolicy.sensitiveWord("发送这条很长很长很长很长很长很长很长的消息给对方", ""))
        // An icon button without words is known by its view id.
        assertEquals("send", DeviceTargetPolicy.sensitiveWord("", "com.tencent.mm:id/btn_sendMsg"))
        assertEquals("pay", DeviceTargetPolicy.sensitiveWord("", "shop:id/payButton"))
        assertNull(DeviceTargetPolicy.sensitiveWord("", "app:id/sender_avatar"))
        assertEquals(listOf("btn", "send", "msg", "btnsend", "sendmsg"), DeviceTargetPolicy.idWords("com.tencent.mm:id/btn_sendMsg"))
    }
    @Test fun cardAndIdNumbersAreMaskedAndOrderNumbersAreNot() {
        assertEquals("Card «银行卡 ****1111»", ScreenMask.mask("Card 4111 1111 1111 1111"))
        val nineteen = luhnCard("622202123456789000")
        assertEquals("卡号«银行卡 ****${nineteen.takeLast(4)}»", ScreenMask.mask("卡号$nineteen"))
        assertEquals("订单号 4111111111111111", ScreenMask.mask("订单号 4111111111111111"))
        assertEquals("Tracking 4111111111111111", ScreenMask.mask("Tracking 4111111111111111"))
        assertEquals("4111111111111112", ScreenMask.mask("4111111111111112"))
        val id = idWithCheck("11010519491231002")
        assertEquals("身份证 «身份证 ****${id.takeLast(4)}»", ScreenMask.mask("身份证 $id"))
        val wrong = id.dropLast(1) + (if (id.last() == '0') '1' else '0')
        assertEquals(wrong, ScreenMask.mask(wrong))
        assertTrue(ScreenMask.masked(ScreenMask.mask("Card 4111111111111111"))); assertFalse(ScreenMask.masked("Card ending 1111"))
    }
    private fun luhnCard(prefix: String) = prefix + (0..9).first { ScreenMask.luhn(prefix + it) }
    private fun idWithCheck(first17: String) = (('0'..'9') + 'X').map { first17 + it }.first(ScreenMask::idChecksum)
    @Test fun settingsStaysOperableExceptOnItsPermissionAndSecurityPages() {
        assertFalse(DeviceSafetyPolicy.readOnly("com.android.settings", listOf("设置", "WLAN")))
        assertFalse(DeviceSafetyPolicy.readOnly("com.android.settings", listOf("Bluetooth", "Connected devices")))
        for (title in listOf("无障碍", "开发者选项", "安全与隐私", "Accessibility", "Install unknown apps", "生物识别和安全性", "Privacy"))
            assertTrue(title, DeviceSafetyPolicy.readOnly("com.android.settings", listOf(title)))
        // A title word in an app that is not Settings means nothing; an install or permission app is read-only whatever it shows.
        assertFalse(DeviceSafetyPolicy.readOnly("com.example.notes", listOf("Privacy policy")))
        assertTrue(DeviceSafetyPolicy.readOnly("com.samsung.android.packageinstaller", emptyList()))
        assertTrue(DeviceSafetyPolicy.readOnly("com.android.settings.intelligence", emptyList()))
    }
    @Test fun aListSaysWhichWaysItMovesAndTheScreenshotNumbersFollowTheLines() {
        val nodes = listOf(
            OutlineNode(1, null, text = "返回", className = "android.widget.Button", bounds = listOf(0, 0, 50, 50), clickable = true),
            OutlineNode(2, null, className = "android.widget.ListView", bounds = listOf(0, 60, 500, 900), scrollable = true, scrolls = "up/down"),
            OutlineNode(3, 1, text = "Row 1", className = "android.widget.TextView", bounds = listOf(0, 60, 500, 120), clickable = true),
            OutlineNode(4, 1, text = "Row 2", className = "android.widget.TextView", bounds = listOf(0, 120, 500, 180), clickable = true))
        val rendered = ScreenOutline.render(nodes)
        assertTrue(rendered.text, rendered.text.lines().contains("list [2] scrolls up/down"))
        assertEquals(listOf(1, 3, 4), rendered.marks.map { it.first }); assertEquals(listOf(0, 60, 500, 120), rendered.marks[1].second)
        assertTrue(ScreenOutline.render(nodes.map { if (it.id == 2) it.copy(scrolls = "") else it }).text.lines().contains("list [2] scrolls"))
    }

    @Test fun aScreenResultSurvivesCompactionAsReceiptAndOutlineOnEveryProtocol() {
        for (protocol in listOf("chat-completions", "responses", "anthropic")) {
            val history = DeviceAgentClient.initial(protocol, "goal")
            repeat(7) { index ->
                val call = DeviceCall("call-$index", "android_device", args("observe"))
                history += when (protocol) {
                    "responses" -> buildJsonObject { put("type", "function_call"); put("call_id", call.id); put("name", "phone_screen"); put("arguments", "{}") }
                    "anthropic" -> buildJsonObject { put("role", "assistant"); put("content", buildJsonArray { add(buildJsonObject { put("type", "tool_use"); put("id", call.id); put("name", "phone_screen"); put("input", buildJsonObject {}) }) }) }
                    else -> buildJsonObject { put("role", "assistant"); put("tool_calls", buildJsonArray { add(buildJsonObject { put("id", call.id); put("type", "function"); put("function", buildJsonObject { put("name", "phone_screen"); put("arguments", "{}") }) }) }) }
                }
                DeviceAgentClient.appendResult(history, protocol, call, DeviceToolResult(buildJsonObject {
                    put("ok", true); put("action", "observe"); put("screen_id", "screen-$index"); put("nodes", JsonArray(emptyList())); put("outline", "[1] button \"Step $index\"")
                }))
            }
            DeviceContextBudget.compact(history, protocol, force = true)
            val text = history.toString()
            // The newest screen is whole; an older one is cut down to its receipt.
            assertTrue(protocol, text.contains("Step 6")); assertFalse(protocol, text.contains("Step 0")); assertTrue(protocol, text.contains("screen-6"))
            assertTrue(protocol, text.contains("compacted"))
        }
    }
    @Test fun aFinishCarriesScreenProofOnlyWhenItNamedTheAppAndTheTextAndTheHostFoundBoth() {
        fun screen(id: String, name: String = "com.android.settings") = DeviceToolResult(buildJsonObject { put("ok", true); put("screen_id", id); put("package_name", name); put("stable", true); put("nodes", buildJsonArray { add(node("n1", "Bluetooth")) }) })
        fun finish(vararg fields: Pair<String, Any>) = args("finish", "outcome" to "achieved", "screen_id" to "s1", *fields)
        fun proof(arguments: JsonObject, current: DeviceToolResult = screen("s2")) = DeviceCompletion.shown("打开设置并停在蓝牙页", arguments, DeviceCompletion.verify(arguments, screen("s1"), current)).data["native_completion"] as? JsonObject
        val named = proof(finish("expected_package" to "com.android.settings", "visible_text" to "Bluetooth"))!!
        assertEquals(buildJsonObject { put("version", 1); put("predicate", "screen.shows"); put("checked", true); put("goal", "打开设置并停在蓝牙页"); put("source", "ui_tree"); put("packageName", "com.android.settings"); put("screenId", "s2"); put("text", "Bluetooth") }, named)
        // Named nothing, named only one of the two, or what was named is not there.
        assertNull(proof(finish())); assertNull(proof(finish("expected_package" to "com.android.settings"))); assertNull(proof(finish("visible_text" to "Bluetooth")))
        assertNull(proof(finish("expected_package" to "com.android.settings", "visible_text" to "Wi-Fi")))
        assertNull(proof(finish("expected_package" to "com.android.settings", "visible_text" to "Bluetooth"), screen("s2", "com.android.chrome")))
    }
    @Test fun aNotificationAClipboardACalendarEntryAndARepeatingAlarmAreCheckedBeforeTheyRun() {
        fun ok(vararg fields: Pair<String, Any>) = runCatching { DeviceTools.validate(args(fields.first().second.toString(), *fields.drop(1).toTypedArray())) }
        assertTrue(ok("action" to "notify", "title" to "记得带伞", "text" to "明天有雨").isSuccess)
        assertTrue(ok("action" to "notify", "title" to "").isFailure); assertTrue(ok("action" to "notify", "title" to "x".repeat(101)).isFailure)
        assertTrue(ok("action" to "notify", "title" to "t", "text" to "x".repeat(2001)).isFailure)
        assertTrue(ok("action" to "clipboard", "text" to "hello").isSuccess); assertTrue(ok("action" to "clipboard", "get" to true).isSuccess)
        assertTrue(ok("action" to "clipboard").isFailure); assertTrue(ok("action" to "clipboard", "text" to "x", "get" to true).isFailure)
        assertTrue(ok("action" to "intent", "kind" to "calendar", "title" to "牙医", "begin" to "2026-11-20T15:00").isSuccess)
        assertTrue(ok("action" to "intent", "kind" to "calendar", "title" to "牙医", "begin" to "下周三").isFailure)
        assertTrue(ok("action" to "intent", "kind" to "calendar", "title" to "牙医", "begin" to "2026-11-20T15:00", "end" to "2026-11-20T14:00").isFailure)
        assertTrue(ok("action" to "intent", "kind" to "calendar", "begin" to "2026-11-20").isFailure)
        val days = { list: List<Int> -> runCatching { DeviceTools.validate(buildJsonObject { put("action", "intent"); put("kind", "alarm"); put("hour", 7); put("minute", 0); put("days", JsonArray(list.map(::JsonPrimitive))) }) } }
        assertTrue(days(listOf(1, 5, 7)).isSuccess); assertTrue(days(listOf(0)).isFailure); assertTrue(days(emptyList()).isFailure)
        // Neither step is a fixed step a script could replay.
        val recorder = ScriptRecorder("提醒")
        recorder.record(args("notify", "title" to "x"), DeviceToolResult(buildJsonObject { put("ok", true); put("action", "notify") }))
        assertTrue(recorder.unsupported.isNotBlank())
    }
    @Test fun aCalendarTimeIsReadWithItsOffsetElseInThePhonesZoneElseAsAWholeDay() {
        val sydney = java.time.ZoneId.of("Australia/Sydney")
        assertEquals(java.time.OffsetDateTime.parse("2026-11-20T15:00+11:00").toInstant().toEpochMilli(), DeviceTimes.parse("2026-11-20T15:00+11:00", sydney)!!.millis)
        assertEquals(java.time.ZonedDateTime.of(2026, 11, 20, 15, 0, 0, 0, sydney).toInstant().toEpochMilli(), DeviceTimes.parse("2026-11-20 15:00", sydney)!!.millis)
        val day = DeviceTimes.parse("2026-11-20", sydney)!!
        assertTrue(day.dateOnly); assertEquals(java.time.ZonedDateTime.of(2026, 11, 20, 0, 0, 0, 0, sydney).toInstant().toEpochMilli(), day.millis)
        assertNull(DeviceTimes.parse("tomorrow", sydney)); assertNull(DeviceTimes.parse("", sydney))
    }
}
