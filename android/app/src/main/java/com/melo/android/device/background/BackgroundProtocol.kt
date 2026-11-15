package com.melo.android.device.background

/** Fixed operations only; this endpoint never accepts a command or a caller-selected display id. */
object BackgroundProtocol {
    const val DESCRIPTOR = "com.melo.android.background"
    const val REVISION = "melo-background-1"
    const val EXECUTE = 1
    const val SHIZUKU_DESTROY = 16777115
    val operations = setOf("probe", "self_check")
    fun acceptedUid(uid: Int) = uid == 2000 || uid == 0
    fun validRequest(revision: String?, operation: String?) = revision == REVISION && operation in operations
}
