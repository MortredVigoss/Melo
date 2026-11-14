package com.melo.android.device

/**
 * Limits the host keeps whatever the model was told. Text on a page can talk a model into a tap; it
 * cannot talk this code into one. Sensitive buttons are confirmed step by step in [DeviceTargetPolicy];
 * what is here is refused outright, and the model is told to hand the step to the user.
 */
object DeviceSafetyPolicy {
    /** Apps whose screens are never read or operated: they hold the keys to the user's other accounts. */
    val protectedApps = setOf(
        "com.google.android.apps.authenticator2", "com.azure.authenticator", "com.authy.authy", "com.duosecurity.duomobile",
        "org.fedorahosted.freeotp", "com.beemdevelopment.aegis", "com.yubico.yubioath",
        "com.agilebits.onepassword", "com.onepassword.android", "com.x8bit.bitwarden", "com.lastpass.lpandroid", "com.dashlane",
        "keepass2android.keepass2android", "com.kunzisoft.keepass.free", "com.samsung.android.samsungpass",
    )
    /** System surfaces that grant permissions or install software: they can be read, never operated. */
    val readOnlyApps = setOf(
        "com.android.permissioncontroller", "com.google.android.permissioncontroller",
        "com.android.packageinstaller", "com.google.android.packageinstaller",
    )
    private val secret = Regex("otp|one[- ]?time|verification code|security code|passcode|(^|[^a-z])pin([^a-z]|$)|cvv|cvc|card number|验证码|校验码|动态码|安全码|支付密码|交易密码|银行卡号|卡号", RegexOption.IGNORE_CASE)

    fun protectedApp(packageName: String) = packageName in protectedApps
    fun readOnly(packageName: String) = packageName in readOnlyApps

    /**
     * An input for a one-time code, a card number or a payment code. A password field never reaches this
     * question: it is not exported at all. Only the field's own name is read, never what is typed in it.
     */
    fun secretField(target: DeviceTarget): Boolean = target.editable &&
        secret.containsMatchIn(target.description + " " + target.viewId.substringAfterLast('/').replace('_', ' '))

    const val PROTECTED_APP = "这个 App 保管你的密码或验证码，Melo 不读取也不操作它。需要其中的内容时请你自己查看。"
    const val READ_ONLY = "这是系统的权限或安装界面，Melo 只读不操作。需要授权或安装时请你自己确认。"
    const val SECRET_FIELD = "这是验证码、卡号或支付密码输入框，Melo 不代填。请用 handoff 交给用户输入。"
}
