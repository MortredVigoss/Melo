package com.melo.android.device

/**
 * Bank-card and Chinese resident-ID numbers are masked before a screen leaves the phone, as
 * `«银行卡 ****1234»` (the rule dsh-Go applies; written anew here). A task that needs the whole number
 * is one Melo does not do for the user.
 */
object ScreenMask {
    private val idNumber = Regex("(?<![0-9A-Za-z])[1-9][0-9]{5}(?:19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])[0-9]{3}[0-9Xx](?![0-9A-Za-z])")
    // 15 to 19 digits, possibly grouped by single spaces or hyphens.
    private val cardNumber = Regex("(?<![0-9A-Za-z])[0-9](?:[ -]?[0-9]){14,18}(?![0-9A-Za-z])")
    // A long number right after one of these is an order, parcel or serial number.
    private val notCard = listOf("订单", "单号", "运单", "物流", "快递", "编号", "流水", "交易号", "条码", "序列号", "No.", "NO.", "Order", "order", "Tracking", "tracking")

    fun mask(text: String): String {
        if (text.length < 15 || text.count(Char::isDigit) < 15) return text
        val ids = idNumber.replace(text) { found -> if (idChecksum(found.value)) "«身份证 ****${found.value.takeLast(4).uppercase()}»" else found.value }
        return cardNumber.replace(ids) { found ->
            val digits = found.value.filter(Char::isDigit)
            val before = ids.substring(maxOf(0, found.range.first - 10), found.range.first)
            if (digits.length in 15..19 && luhn(digits) && notCard.none { it in before }) "«银行卡 ****${digits.takeLast(4)}»" else found.value
        }
    }
    fun masked(text: String) = "«银行卡 " in text || "«身份证 " in text

    fun luhn(digits: String): Boolean = digits.reversed().mapIndexed { index, c ->
        val d = c - '0'
        if (index % 2 == 1) (d * 2).let { if (it > 9) it - 9 else it } else d
    }.sum() % 10 == 0

    /** The check character of an 18-digit resident ID (ISO 7064 MOD 11-2). */
    fun idChecksum(id: String): Boolean {
        if (id.length != 18 || !id.take(17).all(Char::isDigit)) return false
        val weights = intArrayOf(7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
        val sum = (0 until 17).sumOf { (id[it] - '0') * weights[it] }
        return id[17].uppercaseChar() == "10X98765432"[sum % 11]
    }
}
