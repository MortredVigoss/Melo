package com.melo.android.device.shell

import android.content.Context
import android.os.*
import android.system.Os
import android.system.OsConstants
import com.melo.android.device.background.BackgroundProtocol
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** A separate Shizuku UserService for one non-interactive command. No display operations on this endpoint. */
class ShellService(private val context: Context) : Binder() {
    private val appUid = context.applicationInfo.uid
    private var job: ShellJob? = null
    private var startAttempted = false
    init { attachInterface(null, ShellPolicy.DESCRIPTOR) }
    override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
        if (code == INTERFACE_TRANSACTION) { reply?.writeString(ShellPolicy.DESCRIPTOR); return true }
        if (code != BackgroundProtocol.EXECUTE && code != BackgroundProtocol.SHIZUKU_DESTROY) return super.onTransact(code, data, reply, flags)
        if (getCallingUid() != appUid && getCallingUid() != Process.myUid()) throw SecurityException("caller_uid")
        if (code == BackgroundProtocol.SHIZUKU_DESTROY) { job?.cancel(); Process.killProcess(Process.myPid()); return true }
        data.enforceInterface(ShellPolicy.DESCRIPTOR)
        val request = data.readBundle(javaClass.classLoader) ?: Bundle()
        val response = synchronized(this) {
            val identity = clearCallingIdentity()
            try { execute(request) }
            catch (error: Exception) { receipt().apply { putBoolean("ok", false); putString("code", "shell_failed"); putBoolean("started", startAttempted); putString("exceptionType", error.javaClass.simpleName) } }
            finally { restoreCallingIdentity(identity) }
        }
        reply?.writeNoException(); reply?.writeBundle(response); return true
    }
    private fun execute(request: Bundle): Bundle {
        val op = request.getString("op")
        if (request.getString("revision") != ShellPolicy.REVISION || op !in ShellPolicy.operations) return failure("invalid_request")
        if (!BackgroundProtocol.acceptedUid(Process.myUid())) return failure("unexpected_uid")
        if (op == "probe") return receipt()
        val owner = request.getString("owner")
        if (!BackgroundProtocol.validOwner(owner)) return failure("invalid_owner")
        if (op == "start") {
            if (job != null) return failure("shell_busy")
            val command = request.getString("command").orEmpty(); val timeout = request.getInt("timeout_ms", 30000)
            ShellPolicy.validate(command, timeout)
            startAttempted = true
            job = ShellJob(context, owner!!, command, timeout)
            return job!!.result()
        }
        val current = job ?: return failure("no_shell_job")
        if (current.owner != owner) return failure("owner_mismatch")
        if (op == "cancel") current.cancel()
        return current.result()
    }
    private fun receipt() = Bundle().apply { putBoolean("ok", true); putString("revision", ShellPolicy.REVISION); putInt("uid", Process.myUid()) }
    private fun failure(code: String) = receipt().apply { putBoolean("ok", false); putString("code", code); putBoolean("started", false) }
}

/** Holds no stdout/stderr beyond the shared 64 KiB budget, but drains both pipes to keep the child moving. */
private class ShellJob(context: Context, val owner: String, command: String, private val timeout: Int) {
    private val output = ShellOutput()
    @Volatile private var cancelled = false
    @Volatile private var done = false
    @Volatile private var code: Int? = null
    @Volatile private var timedOut = false
    @Volatile private var errorCode: String? = null
    private val helper: java.lang.Process
    private val pid: Int
    private val startedAt: Long
    init {
        val classpath = (listOf(context.applicationInfo.sourceDir) + context.applicationInfo.splitSourceDirs.orEmpty()).joinToString(":")
        helper = ProcessBuilder("/system/bin/app_process", "/system/bin", ShellJobMain::class.java.name, timeout.toString(), command).apply {
            environment().clear(); environment()["CLASSPATH"] = classpath
            listOf("BOOTCLASSPATH", "ANDROID_ROOT", "ANDROID_DATA", "ANDROID_RUNTIME_ROOT", "ANDROID_ART_ROOT").forEach { key -> System.getenv(key)?.let { environment()[key] = it } }
        }.start()
        val handshake = Executors.newSingleThreadExecutor { task -> Thread(task, "melo-shell-handshake").apply { isDaemon = true } }
        try {
            val line = handshake.submit<String> {
                val text = StringBuilder()
                while (text.length < 100) { val next = helper.inputStream.read(); if (next < 0 || next == 10) break; text.append(next.toChar()) }
                text.toString()
            }.get(3, TimeUnit.SECONDS)
            pid = line.removePrefix("MELO_SHELL_READY ").toIntOrNull() ?: error("invalid_shell_handshake")
            check(line.startsWith("MELO_SHELL_READY ")) { "invalid_shell_handshake" }
            check(ShellPolicy.childGroup(File("/proc/$pid/stat").readText(), File("/proc/$pid/status").readText(), Process.myPid(), Process.myUid()) == pid) { "invalid_shell_process_group" }
            startedAt = SystemClock.elapsedRealtime()
            // The actual shell command starts only here, after verification and the user's preceding confirmation.
            helper.outputStream.write(1); helper.outputStream.flush()
        } catch (error: Exception) { helper.destroyForcibly(); throw error }
        finally { handshake.shutdownNow() }
        val outReader = drain(helper.inputStream, false); val errReader = drain(helper.errorStream, true)
        Thread({
            try {
                if (!helper.waitFor(timeout.toLong(), TimeUnit.MILLISECONDS)) { timedOut = true; killGroup() }
                helper.waitFor(); code = helper.exitValue()
                outReader.join(2000); errReader.join(2000)
                if (outReader.isAlive || errReader.isAlive) { helper.inputStream.close(); helper.errorStream.close(); output.markIncomplete(); errorCode = "output_incomplete" }
            } catch (_: Exception) { errorCode = "shell_monitor_failed" }
            finally { done = true }
        }, "melo-shell-result").apply { isDaemon = true }.start()
    }
    private fun drain(input: java.io.InputStream, stderr: Boolean): Thread = Thread({
        val buffer = ByteArray(4096)
        try {
            while (true) {
                val size = input.read(buffer); if (size < 0) break
                output.append(stderr, buffer, size)
            }
        } catch (_: java.io.IOException) { output.markIncomplete() }
    }, "melo-shell-output").apply { isDaemon = true; start() }
    private fun killGroup() { try { Os.kill(-pid, OsConstants.SIGKILL) } catch (error: android.system.ErrnoException) { if (error.errno != OsConstants.ESRCH) throw error } }
    fun cancel() { if (!done) { cancelled = true; killGroup() } }
    fun result(): Bundle = synchronized(this) {
        if (!done && SystemClock.elapsedRealtime() - startedAt >= timeout) { timedOut = true; killGroup() }
        Bundle().apply {
            putString("revision", ShellPolicy.REVISION); putInt("uid", Process.myUid()); putString("owner", owner)
            putBoolean("ok", !cancelled && !timedOut && errorCode == null && (!done || code == 0)); putBoolean("started", true); putBoolean("done", done)
            putString("stdout", output.text(false)); putString("stderr", output.text(true))
            code?.let { putInt("exitCode", it) }; putBoolean("timedOut", timedOut); putBoolean("cancelled", cancelled); putBoolean("truncated", output.truncated)
            errorCode?.let { putString("code", it) }
        }
    }
}
