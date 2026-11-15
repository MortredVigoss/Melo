package com.melo.android.device.background

import com.melo.android.data.*
import com.melo.android.device.ScreenMask
import kotlinx.serialization.json.*

/** User-visible step descriptions, never a semantic router or a claim that the whole task succeeded. */
object BackgroundStepText {
    private fun label(text: String): String = ScreenMask.mask(text)
        .filterNot { it.isISOControl() || it in '\u202a'..'\u202e' || it in '\u2066'..'\u2069' }
        .replace(Regex("\\s+"), " ").trim().let { if (it.length > 24) it.take(23) + "…" else it }

    fun describe(arguments: JsonObject, target: JsonObject? = null): String {
        val action = arguments.text("action")
        fun named() = if (target?.get("secret") == JsonPrimitive(true)) "" else target?.let { label(it.text("text").ifBlank { it.text("description") }) }.orEmpty()
        return when (action) {
            "open_app" -> label(arguments.text("app_name").ifBlank { arguments.text("package_name") }).let { "后台打开" + if (it.isEmpty()) " App" else "「$it」" }
            "observe" -> "后台读取页面"
            "tap" -> (if (arguments["long"] == JsonPrimitive(true)) "后台长按" else "后台点击") + when {
                target?.get("secret") == JsonPrimitive(true) -> "控件"
                target?.get("editable") == JsonPrimitive(true) -> "输入框"
                else -> named().let { if (it.isEmpty()) "控件" else "「$it」" }
            }
            // The row's text can be the current value of the input. Never put it in a status or history label.
            "type_text" -> if (arguments["submit"] == JsonPrimitive(true)) "后台输入并提交" else "后台输入文字"
            "submit_input" -> "后台提交输入"
            "scroll" -> "后台" + mapOf("down" to "向下", "up" to "向上", "left" to "向左", "right" to "向右")[arguments.text("direction")].orEmpty() + "滚动列表"
            "collect" -> "后台读取列表"
            "back" -> "后台返回上一页"
            "wait" -> "后台等待页面加载"
            "handoff" -> "释放后台屏，交给你操作"
            "shell" -> "后台执行命令（Shizuku）"
            else -> "后台准备下一步"
        }
    }

    fun receipt(description: String, data: JsonObject): String = description + if (data["ok"] == JsonPrimitive(true)) "" else when (data.text("effect_state")) {
        "not_started" -> " · 未执行"
        "applied" -> " · 已执行，结果未确认"
        else -> " · 未确认"
    }
}
