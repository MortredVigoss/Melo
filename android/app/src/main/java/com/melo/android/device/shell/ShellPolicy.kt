package com.melo.android.device.shell

object ShellPolicy {
    const val DESCRIPTOR = "com.melo.android.shell"
    const val REVISION = "melo-shell-1"
    const val MAX_OUTPUT = 65536
    val operations = setOf("probe", "start", "poll", "cancel")
    fun validate(command: String, timeoutMs: Int) {
        require(command.isNotBlank() && command.toByteArray(Charsets.UTF_8).size <= 2048) { "shell_command_length" }
        require(command.none { it.isISOControl() || it in '\u202a'..'\u202e' || it in '\u2066'..'\u2069' }) { "shell_control_character" }
        require(timeoutMs in 100..60000) { "shell_timeout_range" }
    }
    /** /proc's stat names can contain spaces/parentheses, so fields begin after its final closing parenthesis. */
    fun childGroup(stat: String, status: String, expectedParent: Int, expectedUid: Int): Int? {
        val pid = stat.substringBefore(' ').toIntOrNull() ?: return null
        val tail = stat.substringAfterLast(") ").split(Regex("\\s+"))
        if (tail.size < 4 || tail[1].toIntOrNull() != expectedParent || tail[2].toIntOrNull() != pid || tail[3].toIntOrNull() != pid) return null
        val uid = status.lineSequence().firstOrNull { it.startsWith("Uid:") }?.substringAfter(':')?.trim()?.split(Regex("\\s+"))?.firstOrNull()?.toIntOrNull()
        return pid.takeIf { it > 1 && uid == expectedUid }
    }
}
