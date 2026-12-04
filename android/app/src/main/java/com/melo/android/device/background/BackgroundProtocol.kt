package com.melo.android.device.background

/** Fixed operations only; this endpoint never accepts a command or a caller-selected display id. */
object BackgroundProtocol {
    const val DESCRIPTOR = "com.melo.android.background"
    const val REVISION = "melo-background-2"
    const val EXECUTE = 1
    const val SHIZUKU_DESTROY = 16777115
    val operations = setOf("probe", "self_check", "launch", "observe", "tap", "text", "scroll", "back", "release", "deliver")
    fun acceptedUid(uid: Int) = uid == 2000 || uid == 0
    fun validRequest(revision: String?, operation: String?) = revision == REVISION && operation in operations
    fun validOwner(owner: String?) = owner != null && runCatching { java.util.UUID.fromString(owner).toString() == owner }.getOrDefault(false)
    fun validPackage(name: String?) = name != null && Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+").matches(name)
    /** A node index is meaningless without the fingerprint captured for that screen. */
    fun sameTarget(expected: String?, actual: String?) = !expected.isNullOrBlank() && expected == actual
}
