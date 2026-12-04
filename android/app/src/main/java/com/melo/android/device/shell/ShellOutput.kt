package com.melo.android.device.shell

import java.io.ByteArrayOutputStream

/** Shared byte budget for both streams. Excess bytes are discarded while the caller continues draining the pipes. */
internal class ShellOutput {
    private val out = ByteArrayOutputStream()
    private val err = ByteArrayOutputStream()
    var truncated = false; private set
    @Synchronized fun append(stderr: Boolean, bytes: ByteArray, size: Int) {
        val available = ShellPolicy.MAX_OUTPUT - out.size() - err.size()
        val take = minOf(size, available).coerceAtLeast(0)
        (if (stderr) err else out).write(bytes, 0, take)
        if (take < size) truncated = true
    }
    @Synchronized fun markIncomplete() { truncated = true }
    @Synchronized fun text(stderr: Boolean) = (if (stderr) err else out).toString("UTF-8")
}
