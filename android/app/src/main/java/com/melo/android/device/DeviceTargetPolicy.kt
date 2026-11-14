package com.melo.android.device

/** Captured before refresh: equality prevents silently retargeting a recycled node. */
data class DeviceTarget(val window: Int, val viewId: String, val className: String, val text: String, val description: String,
                        val bounds: List<Int>, val clickable: Boolean, val editable: Boolean, val enabled: Boolean, val visible: Boolean, val password: Boolean, val inputType: Int = 0)

object DeviceTargetPolicy {
    fun unchanged(before: DeviceTarget?, after: DeviceTarget): Boolean = before != null && before == after && after.visible && after.enabled && !after.password
    fun submitNeedsConfirmation(label: String, inputType: Int = 0, browserAddress: Boolean = false, imeAction: Int? = null): Boolean {
        val action = label.trim().lowercase()
        // EditorInfo comes only from the currently focused native input owner.
        // IME_ACTION_SEND (4) always wins over misleading labels or URI hints.
        if (imeAction == 4 || action in setOf("send", "发送", "傳送")) return true
        if (imeAction == 3) return false // IME_ACTION_SEARCH
        if (action in setOf("search", "搜索", "搜尋", "検索", "검색")) return false
        // Android TYPE_CLASS_TEXT | TYPE_TEXT_VARIATION_URI. A generic Enter in
        // a message/form remains a possible commit and retains confirmation.
        val uriEditor = inputType and 0xff == 0x11
        return !((uriEditor || browserAddress) && action in setOf("enter", "go", "前往", "转到", "前往网址", "回车"))
    }
    fun browserAddress(viewId: String, owner: String, browsers: Set<String>): Boolean = owner in browsers &&
        viewId in setOf("$owner:id/url_bar", "$owner:id/urlbar_edit_text", "$owner:id/mozac_browser_toolbar_url_view")
    // An active user-requested task authorizes ordinary navigation. Sensitive
    // native controls keep their confirmation even when addressed by coordinates.
    fun needsConfirmation(action: String, target: DeviceTarget?): Boolean = action == "tap" && target != null && !target.editable &&
        sensitiveWord(target.text.ifBlank { target.description }, target.viewId) != null

    /*
     * The word lists of dsh-Go's SensitiveWords, with the words Melo asked about before (remove, withdraw,
     * 汇款, 提现, confirm payment). One list serves the confirmation and the outline's `!`, so they agree.
     */
    private val confirmWords = listOf("发送", "发布", "提交", "支付", "付款", "购买", "下单", "转账", "红包", "删除", "清空", "卸载", "注销", "退出登录",
        "授权", "同意", "拨打", "汇款", "提现")
    private val confirmIdWords = setOf("send", "publish", "submit", "pay", "payment", "checkout", "purchase", "buy", "transfer", "redpacket", "hongbao",
        "delete", "uninstall", "logout", "signout", "unregister", "authorize", "agree", "dial", "remove", "withdraw")
    private val confirmEnglish = (confirmIdWords + setOf("post", "clear", "call", "log out", "sign out", "place order", "red packet", "confirm payment"))
        .map { word -> word to Regex("(?<![\\p{L}\\p{N}_])" + word.split(' ').joinToString("\\s+") { Regex.escape(it) } + "(?![\\p{L}\\p{N}_])", RegexOption.IGNORE_CASE) }
    /** A label longer than this is content (a message, a card), not a control: a word counts there only at its start or end. */
    const val SHORT_LABEL = 24

    /** The word that makes tapping this target a step to confirm, or null. [label] is its text, else its description. */
    fun sensitiveWord(label: String, viewId: String): String? {
        val text = label.trim()
        if (text.isNotEmpty()) {
            confirmWords.firstOrNull { it in text && (text.length <= SHORT_LABEL || text.startsWith(it) || text.endsWith(it)) }?.let { return it }
            for ((word, pattern) in confirmEnglish) for (found in pattern.findAll(text))
                if (text.length <= SHORT_LABEL || found.range.first == 0 || found.range.last == text.lastIndex) return word
        }
        return idWords(viewId).firstOrNull { it in confirmIdWords }
    }
    /** `com.app:id/btn_sendMsg` gives btn, send, msg, btnsend, sendmsg: the id split on separators and camel case, and each pair joined. */
    fun idWords(viewId: String): List<String> {
        val tail = viewId.substringAfterLast(":id/").substringAfterLast('/')
        val words = Regex("[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])").findAll(tail).map { it.value.lowercase() }.toList()
        return words + words.zipWithNext { a, b -> a + b }
    }
}
