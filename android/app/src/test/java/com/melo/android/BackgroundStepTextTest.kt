package com.melo.android

import com.melo.android.device.background.BackgroundStepText
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class BackgroundStepTextTest {
    private fun args(action: String, more: JsonObjectBuilder.() -> Unit = {}) = buildJsonObject { put("action", action); more() }
    @Test fun displaysActionsAndTheObservedLabelWithoutAppSpecificTranslationRules() {
        val search = buildJsonObject { put("text", "搜索") }
        assertEquals("后台点击「搜索」", BackgroundStepText.describe(args("tap"), search))
        assertEquals("后台长按「搜索」", BackgroundStepText.describe(args("tap") { put("long", true) }, search))
        assertEquals("后台打开「地图」", BackgroundStepText.describe(args("open_app") { put("app_name", "地图") }))
        assertEquals("后台读取页面", BackgroundStepText.describe(args("observe")))
        assertEquals("后台向下滚动列表", BackgroundStepText.describe(args("scroll") { put("direction", "down") }))
        assertEquals("后台读取列表", BackgroundStepText.describe(args("collect")))
        assertEquals("后台返回上一页", BackgroundStepText.describe(args("back")))
        assertEquals("后台准备下一步", BackgroundStepText.describe(args("unexpected_internal_enum")))
    }
    @Test fun inputValuesSecretLabelsAndCommandsNeverAppearInStatusText() {
        val value = buildJsonObject { put("text", "private message"); put("description", "input"); put("editable", true) }
        assertEquals("后台点击输入框", BackgroundStepText.describe(args("tap"), value))
        assertEquals("后台输入文字", BackgroundStepText.describe(args("type_text") { put("text", "private message") }, value))
        assertEquals("后台输入并提交", BackgroundStepText.describe(args("type_text") { put("submit", true) }, value))
        assertEquals("后台提交输入", BackgroundStepText.describe(args("submit_input"), value))
        assertEquals("后台点击控件", BackgroundStepText.describe(args("tap"), buildJsonObject { put("secret", true); put("text", "123456") }))
        assertEquals("后台执行命令（Shizuku）", BackgroundStepText.describe(args("shell") { put("command", "private command") }))
        val label = BackgroundStepText.describe(args("tap"), buildJsonObject { put("text", "Card 4111 1111 1111 1111") })
        assertFalse(label.contains("4111")); assertTrue(label.contains("****1111"))
    }
    @Test fun aFailedReceiptDoesNotClaimNothingHappenedWhenEffectsAreUnknown() {
        assertEquals("后台点击控件", BackgroundStepText.receipt("后台点击控件", buildJsonObject { put("ok", true) }))
        assertEquals("后台点击控件 · 未执行", BackgroundStepText.receipt("后台点击控件", buildJsonObject { put("ok", false); put("effect_state", "not_started") }))
        assertEquals("后台点击控件 · 未确认", BackgroundStepText.receipt("后台点击控件", buildJsonObject { put("ok", false); put("effect_state", "unknown") }))
        assertEquals("后台点击控件 · 已执行，结果未确认", BackgroundStepText.receipt("后台点击控件", buildJsonObject { put("ok", false); put("effect_state", "applied") }))
    }
}
