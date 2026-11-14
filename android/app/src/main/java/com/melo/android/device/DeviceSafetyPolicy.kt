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
    /**
     * System surfaces that grant permissions, install software or guard the phone: they can be read, never
     * operated, so that nothing on a page can talk the model into granting itself anything. The packages of
     * dsh-Go's ProtectedPages, which cover the usual vendors.
     */
    val readOnlyApps = setOf(
        "com.android.permissioncontroller", "com.google.android.permissioncontroller",
        "com.android.packageinstaller", "com.google.android.packageinstaller", "com.miui.packageinstaller",
        "com.samsung.android.packageinstaller", "com.oplus.packageinstaller", "com.coloros.packageinstaller",
        "com.lbe.security.miui", "com.miui.securitycenter", "com.miui.securityadd",
        "com.coloros.securitypermission", "com.oplus.securitypermission", "com.coloros.safecenter", "com.oplus.safecenter",
        "com.iqoo.secure", "com.vivo.permissionmanager", "com.vivo.safecenter",
        "com.huawei.systemmanager", "com.hihonor.systemmanager", "com.huawei.securitymgr",
        "com.android.settings.intelligence",
    )
    /** Settings apps stay operable, except on the pages whose title names one of [protectedTitles]. */
    val settingsApps = setOf("com.android.settings", "com.miui.settings", "com.coloros.settings", "com.oplus.settings",
        "com.vivo.settings", "com.huawei.settings", "com.hihonor.settings", "com.samsung.android.settings")
    val protectedTitles = listOf("无障碍", "辅助功能", "开发者选项", "开发人员选项", "设备管理", "权限", "安装未知应用", "未知来源",
        "安装外部来源", "特殊应用权限", "锁屏", "屏幕锁定", "密码", "指纹", "人脸", "生物识别", "安全", "隐私",
        "Accessibility", "Developer options", "Device admin", "Permission", "Install unknown", "Security", "Privacy")
    private val secret = Regex("otp|one[- ]?time|verification code|security code|passcode|(^|[^a-z])pin([^a-z]|$)|cvv|cvc|card number|验证码|校验码|动态码|安全码|支付密码|交易密码|银行卡号|卡号", RegexOption.IGNORE_CASE)

    fun protectedApp(packageName: String) = packageName in protectedApps
    fun readOnly(packageName: String) = packageName in readOnlyApps
    /** [titles]: where the page names itself (the window title, headings near the top, texts at the top outside lists). */
    fun readOnly(packageName: String, titles: List<String>) = readOnly(packageName) ||
        packageName in settingsApps && titles.any { title -> protectedTitles.any { title.contains(it, ignoreCase = true) } }

    /**
     * An input for a one-time code, a card number or a payment code. A password field never reaches this
     * question: it is not exported at all. Only the field's own name is read, never what is typed in it.
     */
    fun secretField(target: DeviceTarget): Boolean = target.editable &&
        secret.containsMatchIn(target.description + " " + target.viewId.substringAfterLast('/').replace('_', ' '))

    const val PROTECTED_APP = "这个 App 保管你的密码或验证码，Melo 不读取也不操作它。需要其中的内容时请你自己查看。"
    const val READ_ONLY = "这是系统的权限、安全或安装界面，Melo 只读不操作。需要时请用 handoff 交给用户。"
    const val SECRET_FIELD = "这是验证码、卡号或支付密码输入框，Melo 不代填。请用 handoff 交给用户输入。"
}
