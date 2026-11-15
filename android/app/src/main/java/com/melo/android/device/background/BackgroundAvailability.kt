package com.melo.android.device.background

/** Fail closed before effects; cleanup is still allowed when state is locked or cannot be queried. */
internal class BackgroundAvailability(private val locked: () -> Boolean, private val interactive: () -> Boolean) {
    fun allowed(operation: String): Boolean = operation == "release" ||
        (!BackgroundApiFailure.at("keyguard", locked) && BackgroundApiFailure.at("power", interactive))
}
