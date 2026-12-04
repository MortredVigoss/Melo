package com.melo.android.device.shell

import android.os.Process
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Separate helper; setsid never changes the UserService's own group. Host verifies the new group before releasing sh. */
object ShellJobMain {
    @JvmStatic fun main(arguments: Array<String>) {
        val timeout = arguments.getOrNull(0)?.toIntOrNull() ?: return
        val command = arguments.getOrNull(1) ?: return
        ShellPolicy.validate(command, timeout)
        Os.setsid()
        val pid = Process.myPid()
        fun kill() { Os.kill(-pid, OsConstants.SIGKILL) }
        val timers = Executors.newSingleThreadScheduledExecutor()
        // Also bound the period before the host releases execution, e.g. if its process dies during verification.
        timers.schedule({ kill() }, (timeout + 5000).toLong(), TimeUnit.MILLISECONDS)
        println("MELO_SHELL_READY $pid"); System.out.flush()
        if (System.`in`.read() != 1) { kill(); return }
        val child = ProcessBuilder("/system/bin/sh", "-c", command).apply {
            environment().clear()
            environment().putAll(mapOf("PATH" to "/system/bin:/system/xbin:/vendor/bin", "HOME" to "/data/local/tmp", "TMPDIR" to "/data/local/tmp", "LANG" to "C.UTF-8"))
            listOf("ANDROID_ROOT", "ANDROID_DATA", "ANDROID_RUNTIME_ROOT", "ANDROID_ART_ROOT").forEach { key -> System.getenv(key)?.let { environment()[key] = it } }
            directory(File("/data/local/tmp")); redirectInput(File("/dev/null")); redirectOutput(ProcessBuilder.Redirect.INHERIT); redirectError(ProcessBuilder.Redirect.INHERIT)
        }.start()
        timers.schedule({ kill() }, timeout.toLong(), TimeUnit.MILLISECONDS)
        // EOF after admission means that the host/channel went away. No interactive input reaches the child.
        Thread({ System.`in`.read(); if (child.isAlive) kill() }, "melo-shell-parent").apply { isDaemon = true }.start()
        val code = child.waitFor()
        timers.shutdownNow()
        kotlin.system.exitProcess(code)
    }
}
