package com.melo.android

import com.melo.android.device.shell.ShellPolicy
import com.melo.android.device.PhoneTools
import com.melo.android.device.DeviceTools
import com.melo.android.data.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ShellPolicyTest {
    @Test fun stdoutAndStderrShareOneBoundedBudgetAndExcessStillMayBeDrained() {
        val output = com.melo.android.device.shell.ShellOutput()
        output.append(false, "hello".toByteArray(), 5)
        output.append(true, "bad".toByteArray(), 3)
        output.append(false, ByteArray(ShellPolicy.MAX_OUTPUT) { 'x'.code.toByte() }, ShellPolicy.MAX_OUTPUT)
        assertEquals(ShellPolicy.MAX_OUTPUT, output.text(false).toByteArray().size + output.text(true).toByteArray().size)
        assertTrue(output.truncated); assertEquals("bad", output.text(true))
        output.append(true, "more".toByteArray(), 4)
        assertEquals("bad", output.text(true)); assertTrue(output.text(false).startsWith("hello"))
    }
    @Test fun byteAndTimeoutLimitsAreValidatedWithoutRunningACommand() {
        ShellPolicy.validate("printf hello", 100)
        ShellPolicy.validate("x".repeat(2048), 60000)
        for (command in listOf("", "x".repeat(2049), "中".repeat(683), "echo\nhello", "echo \u202ehello", "echo\u0000hello"))
            assertTrue(command.take(20), runCatching { ShellPolicy.validate(command, 30000) }.isFailure)
        for (timeout in listOf(0, 99, 60001)) assertTrue(runCatching { ShellPolicy.validate("echo hello", timeout) }.isFailure)
    }
    @Test fun onlyTheHelpersOwnVerifiedSessionAndUidCanBeKilled() {
        val stat = "42 (a helper) S 17 42 42 0 0 0"
        val status = "Name:\thelper\nUid:\t2000\t2000\t2000\t2000\n"
        assertEquals(42, ShellPolicy.childGroup(stat, status, 17, 2000))
        assertNull(ShellPolicy.childGroup(stat, status, 18, 2000)); assertNull(ShellPolicy.childGroup(stat, status, 17, 0))
        assertNull(ShellPolicy.childGroup("42 (helper) S 17 41 42 0", status, 17, 2000))
        assertNull(ShellPolicy.childGroup("42 (helper) S 17 42 17 0", status, 17, 2000))
        assertNull(ShellPolicy.childGroup("bad", status, 17, 2000))
    }
    @Test fun theModelToolMapsToACanonicalStepButNotToScreenCoordinates() {
        val args = PhoneTools.canonical("android_shell", buildJsonObject { put("command", "ls /sdcard/Download"); put("timeout_ms", 1000) })!!
        assertEquals("shell", args.text("action")); assertNull(args["screen_id"])
        DeviceTools.validate(args)
        assertTrue(runCatching { DeviceTools.validate(buildJsonObject { put("action", "shell"); put("command", "echo hello"); put("timeout_ms", "1000") }) }.isFailure)
        assertTrue(com.melo.android.device.DeviceSafetyPolicy.readOnly("moe.shizuku.privileged.api"))
    }
    @Test fun shellProgressTracksItsReceiptRatherThanAnEmptyUiTree() {
        fun result(stdout: String) = com.melo.android.device.DeviceToolResult(buildJsonObject { put("ok", true); put("action", "shell"); put("stdout", stdout); put("done", true); put("exitCode", 0) })
        val first = com.melo.android.device.DeviceProgress.fingerprint(result("file-a"))
        assertNotEquals(first, com.melo.android.device.DeviceProgress.fingerprint(result("file-b")))
        assertEquals(first, com.melo.android.device.DeviceProgress.fingerprint(result("file-a")))
    }
}
