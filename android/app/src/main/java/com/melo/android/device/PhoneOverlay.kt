package com.melo.android.device

import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** When this service last sent input of its own. The overlay's buttons take no touch while it lasts. */
internal object InjectGuard {
    @Volatile private var until = 0L
    fun mark(durationMs: Long) { until = maxOf(until, SystemClock.uptimeMillis() + durationMs + 400) }
    fun active() = SystemClock.uptimeMillis() < until
}

/**
 * What the user sees of a phone task while another app is in front, after dsh-Go's control overlay
 * (written anew here): a capsule with what Melo is doing, Pause and Stop; tapped, a card with the latest
 * steps and a field to tell Melo something, which reaches the model with the next result; a card over the
 * current app when Melo needs a yes or no, or needs the user to do a step; and, when a reply ends while
 * Melo is not on screen, a short notice instead of bringing Melo back (user decision 2026-11-15).
 *
 * All of it is accessibility-overlay windows: the screen reader of this service skips them, and a gesture
 * of this service passes through them ([passThrough]). A button takes no touch in its first 600 ms, none
 * while this service is sending input, and none through another window drawn over it, so that neither the
 * agent nor a page can press it.
 */
internal class PhoneOverlay(private val context: Context, private val manager: WindowManager, private val onStop: () -> Unit) {
    private val density = context.resources.displayMetrics.density
    private fun dp(value: Int) = (value * density).toInt()
    private val steps = ArrayDeque<String>()
    private val said = mutableListOf<String>()
    private var paused = false
    fun isPaused() = paused
    private var resumed: CompletableDeferred<Unit>? = null
    private var typedAt = 0L
    private var touchedAt = 0L
    private var shownAt = 0L
    private val windows = mutableListOf<View>()

    private val status = TextView(context).apply { setTextColor(Color.WHITE); textSize = 13f; maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; maxWidth = dp(230) }
    private val pause = button("暂停") { setPaused(!paused) }
    private val stop = button("停止") { onStop() }
    private val capsule = LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(14), dp(4), dp(4), dp(4))
        background = panel(dp(22)); addView(status); addView(pause); addView(stop)
        status.setOnClickListener { if (card == null) openCard() else closeCard() }
    }
    private var card: View? = null
    private var cardInput: EditText? = null
    private var prompt: View? = null

    fun show() {
        add(capsule, bottom(dp(88)))
        status.text = "Melo 准备操作手机"; shownAt = SystemClock.uptimeMillis()
    }
    fun close() {
        resumed?.complete(Unit); resumed = null
        for (view in windows.toList()) runCatching { manager.removeView(view) }
        windows.clear(); card = null; cardInput = null; prompt = null
    }

    /** What Melo does now, in a few words. The capsule dims after a while without news. */
    fun status(text: String) {
        status.text = if (paused) "已暂停 · $text" else "Melo 正在$text"
        capsule.alpha = 1f
        capsule.removeCallbacks(dim); capsule.postDelayed(dim, 3000)
    }
    private val dim = Runnable { if (card == null && prompt == null) capsule.alpha = 0.6f }
    fun step(text: String) {
        steps.addLast(text); while (steps.size > 6) steps.removeFirst()
        refreshCard()
    }

    // ----- pause -----
    private fun setPaused(on: Boolean) {
        paused = on; pause.text = if (on) "继续" else "暂停"
        status.text = if (on) "已暂停：点「继续」后 Melo 再操作" else "Melo 继续操作"
        if (!on) { resumed?.complete(Unit); resumed = null }
    }
    /** Waits while the user has paused the task: at most ten minutes, as dsh-Go waits. False when still paused then. */
    suspend fun awaitRunning(): Boolean {
        if (!paused) return true
        val wait = resumed ?: CompletableDeferred<Unit>().also { resumed = it }
        withTimeoutOrNull(600_000) { wait.await() }
        return !paused
    }

    // ----- telling Melo something -----
    /** Lets the user finish a sentence before the next step: up to 8 s after the last key, as dsh-Go does. */
    suspend fun awaitTypingIdle() {
        val until = SystemClock.uptimeMillis() + 8000
        while (cardInput?.hasFocus() == true && SystemClock.uptimeMillis() - typedAt < 2500 && SystemClock.uptimeMillis() < until) delay(200)
    }
    /** What the user typed since the last result; each line goes to the model once. */
    fun drainSaid(): List<String> = said.toList().also { said.clear() }
    fun hasSaid() = said.isNotEmpty()

    private fun openCard() {
        val input = EditText(context).apply {
            hint = "告诉 Melo…"; contentDescription = "告诉 Melo…"; setHintTextColor(Color.rgb(170, 160, 140)); setTextColor(Color.WHITE); textSize = 14f
            inputType = InputType.TYPE_CLASS_TEXT; imeOptions = EditorInfo.IME_ACTION_SEND; setSingleLine(true)
            setOnTouchListener { view, event -> if (event.action == MotionEvent.ACTION_DOWN) focusable(view); false }
            setOnKeyListener { _, _, _ -> typedAt = SystemClock.uptimeMillis(); false }
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) { typedAt = SystemClock.uptimeMillis(); touchedAt = typedAt }
                override fun afterTextChanged(s: android.text.Editable?) {}
            })
            setOnEditorActionListener { view, action, _ -> if (action == EditorInfo.IME_ACTION_SEND) { send(view as EditText); true } else false }
        }
        val list = TextView(context).apply { setTextColor(Color.rgb(230, 225, 215)); textSize = 13f; setLineSpacing(0f, 1.15f) }
        val view = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(14), dp(12), dp(14), dp(10)); background = panel(dp(16))
            addView(TextView(context).apply { text = "Melo 最近的操作"; setTextColor(Color.rgb(222, 184, 100)); textSize = 13f })
            addView(list)
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                addView(input, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                addView(button("发送") { send(input) })
                addView(button("收起") { closeCard() })
            })
            tag = list
            setOnTouchListener { _, _ -> touchedAt = SystemClock.uptimeMillis(); false }
        }
        card = view; cardInput = input; touchedAt = SystemClock.uptimeMillis()
        add(view, bottom(dp(140)).apply { width = (context.resources.displayMetrics.widthPixels * 0.92f).toInt() })
        refreshCard(); collapseLater()
    }
    private fun refreshCard() {
        val list = card?.tag as? TextView ?: return
        list.text = if (steps.isEmpty()) "还没有操作" else steps.joinToString("\n") { "· $it" }
    }
    private fun collapseLater() {
        card?.postDelayed({
            val idle = SystemClock.uptimeMillis() - touchedAt >= 8000
            if (card != null && idle && cardInput?.text.isNullOrEmpty()) closeCard() else if (card != null) collapseLater()
        }, 2000)
    }
    private fun closeCard() {
        val view = card ?: return
        cardInput?.let { (context.getSystemService(InputMethodManager::class.java))?.hideSoftInputFromWindow(it.windowToken, 0) }
        remove(view); card = null; cardInput = null
    }
    private fun send(input: EditText) {
        val text = input.text?.toString().orEmpty().trim().take(500)
        if (text.isEmpty()) return
        said += text; step("你：$text"); input.setText("")
        closeCard(); status("收到你的话，下一步会看到")
    }
    /** The card's window takes key input only once the user touches its field, so it never takes focus from the app below by itself. */
    private fun focusable(field: View) {
        val view = card ?: return
        val params = view.layoutParams as WindowManager.LayoutParams
        if (params.flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE != 0) {
            params.flags = params.flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE.inv()
            runCatching { manager.updateViewLayout(view, params) }
            field.post { field.requestFocus(); context.getSystemService(InputMethodManager::class.java)?.showSoftInput(field, 0) }
        }
    }

    // ----- asking the user -----
    /**
     * A card over the app in front. [choices] are the buttons, left to right; the result is the index of
     * the one pressed, or null when [timeoutMs] passed (a confirmation counts that as no, as in dsh-Go).
     */
    suspend fun ask(title: String, message: String, choices: List<String>, timeoutMs: Long, reply: CompletableDeferred<Int?> = CompletableDeferred()): Int? {
        prompt?.let(::remove)
        val armedAt = SystemClock.uptimeMillis() + 600
        val view = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(14), dp(16), dp(10)); background = panel(dp(16))
            addView(TextView(context).apply { text = title; setTextColor(Color.rgb(222, 184, 100)); textSize = 13f })
            // Full shell commands can be long. Keep the decision buttons visible without truncating the command.
            addView(object : android.widget.ScrollView(context) {
                override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
                    val limit = minOf(View.MeasureSpec.getSize(heightMeasureSpec), dp(320))
                    super.onMeasure(widthMeasureSpec, View.MeasureSpec.makeMeasureSpec(limit, View.MeasureSpec.AT_MOST))
                }
            }.apply {
                addView(TextView(context).apply { text = message; setTextColor(Color.WHITE); textSize = 15f; textDirection = View.TEXT_DIRECTION_LTR; setPadding(0, dp(6), 0, dp(8)) })
            })
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END
                choices.forEachIndexed { index, choice -> addView(button(choice, guarded = { armedAt }) { reply.complete(index) }) }
            })
        }
        prompt = view; capsule.alpha = 1f
        add(view, bottom(dp(140)).apply { width = (context.resources.displayMetrics.widthPixels * 0.92f).toInt() })
        return try { withTimeoutOrNull(timeoutMs) { reply.await() } } finally { remove(view); if (prompt === view) prompt = null }
    }

    // ----- the agent's own input -----
    /** During a gesture of this service every overlay window lets touches through to the app below. */
    fun passThrough(on: Boolean, durationMs: Long = 0) {
        if (on) InjectGuard.mark(durationMs)
        for (view in windows) {
            val params = view.layoutParams as? WindowManager.LayoutParams ?: continue
            params.flags = if (on) params.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE else params.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
            runCatching { manager.updateViewLayout(view, params) }
        }
    }
    /** Out of a whole-display screenshot (Android 13 and older cannot take one of a single window). */
    fun hidden(on: Boolean) { for (view in windows) view.visibility = if (on) View.INVISIBLE else View.VISIBLE }

    // ----- building blocks -----
    private fun panel(radius: Int) = GradientDrawable().apply { cornerRadius = radius.toFloat(); setColor(Color.argb(235, 32, 26, 18)); setStroke(dp(1), Color.argb(120, 222, 184, 100)) }
    private fun button(label: String, guarded: (() -> Long)? = null, onPress: () -> Unit) = Button(context).apply {
        text = label; isAllCaps = false; textSize = 13f; setTextColor(Color.rgb(250, 228, 170)); minWidth = 0; minimumWidth = 0
        setPadding(dp(12), 0, dp(12), 0); background = null; filterTouchesWhenObscured = true
        setOnTouchListener { _, event ->
            // Refused: the agent's own input, a touch through a window drawn over this one, or a press in the first 600 ms.
            event.flags and MotionEvent.FLAG_WINDOW_IS_OBSCURED != 0 || InjectGuard.active() || guarded != null && SystemClock.uptimeMillis() < guarded()
        }
        // A click by an accessibility service counts only for a person using TalkBack, and never while this service sends input.
        accessibilityDelegate = object : View.AccessibilityDelegate() {
            override fun performAccessibilityAction(host: View, action: Int, args: android.os.Bundle?): Boolean {
                val reader = context.getSystemService(android.view.accessibility.AccessibilityManager::class.java)?.isTouchExplorationEnabled == true
                return if (action == android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK && (!reader || InjectGuard.active())) false else super.performAccessibilityAction(host, action, args)
            }
        }
        setOnClickListener { touchedAt = SystemClock.uptimeMillis(); onPress() }
    }
    private fun bottom(y: Int) = WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
        PixelFormat.TRANSLUCENT).apply { gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL; this.y = y; title = "Melo phone overlay" }
    private fun add(view: View, params: WindowManager.LayoutParams) { runCatching { manager.addView(view, params); windows += view }.onFailure { android.util.Log.w("MeloOverlay", "window not shown", it) } }
    private fun remove(view: View) { runCatching { manager.removeView(view) }; windows.remove(view) }

    companion object {
        /** A step in the user's words, for the capsule and the card. [label] is the element's text when it has one. */
        fun describe(action: String, arguments: JsonObject, label: String?): String {
            fun text(key: String) = (arguments[key] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val named = label?.replace(Regex("\\s+"), " ")?.trim()?.take(16)?.takeIf(String::isNotBlank)
            return when (action) {
                "observe" -> "看屏幕"
                "list_apps" -> "查找 App"
                "open_app" -> "打开「${text("app_name").ifBlank { text("package_name") }.take(16)}」"
                "open_link" -> "打开视频链接"
                "intent" -> "交给系统：" + mapOf("alarm" to "闹钟", "timer" to "计时器", "navigate" to "导航", "settings" to "设置", "dial" to "拨号", "sms" to "短信", "share" to "分享", "calendar" to "日程")[text("kind")].orEmpty()
                "tap" -> (if (text("long") == "true") "长按" else "点") + (named?.let { "「$it」" } ?: "屏幕")
                "type_text" -> "输入文字"
                "submit_input" -> "提交输入"
                "scroll" -> "滚动列表"
                "collect" -> "读取列表"
                "swipe" -> "滑动"
                "back" -> "按返回键"; "home" -> "回到桌面"; "recents" -> "打开最近任务"; "notifications" -> "打开通知栏"
                "wait" -> "等页面加载"
                "handoff" -> "等你操作"
                "notify" -> "发通知"
                "clipboard" -> if (text("get") == "true") "读剪贴板" else "写剪贴板"
                else -> action
            }
        }

        /**
         * A reply that ended while Melo was not on screen: a short notice over the app in front for ten
         * seconds, instead of bringing Melo back. Tapping it opens the conversation.
         */
        fun notice(context: Context, manager: WindowManager, title: String, body: String, onOpen: () -> Unit) {
            val density = context.resources.displayMetrics.density
            fun dp(value: Int) = (value * density).toInt()
            lateinit var view: LinearLayout
            val gone = { runCatching { manager.removeView(view) }; Unit }
            view = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(12), dp(16), dp(12))
                background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(Color.argb(240, 32, 26, 18)); setStroke(dp(1), Color.argb(120, 222, 184, 100)) }
                addView(TextView(context).apply { text = title; setTextColor(Color.rgb(222, 184, 100)); textSize = 13f })
                addView(TextView(context).apply { text = body; setTextColor(Color.WHITE); textSize = 14f; maxLines = 4; ellipsize = android.text.TextUtils.TruncateAt.END; setPadding(0, dp(4), 0, 0) })
                filterTouchesWhenObscured = true
                setOnClickListener { gone(); onOpen() }
                postDelayed({ gone() }, 10_000)
            }
            val params = WindowManager.LayoutParams((context.resources.displayMetrics.widthPixels * 0.92f).toInt(), WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY, WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                PixelFormat.TRANSLUCENT).apply { gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL; y = dp(48); this.title = "Melo reply notice" }
            runCatching { manager.addView(view, params) }
        }
    }
}
