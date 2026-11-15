package com.melo.android.device.background

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.IBinder
import android.os.Parcel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import rikka.shizuku.Shizuku
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class BackgroundStatus(val running: Boolean = false, val granted: Boolean = false, val busy: Boolean = false, val result: String = "尚未自检")

/** User-operated entry point. No permission request or process start happens on a model call. */
class BackgroundAccess(private val context: Context) {
    private val mutable = MutableStateFlow(BackgroundStatus())
    val status = mutable.asStateFlow()
    private val received = Shizuku.OnBinderReceivedListener { refresh() }
    private val died = Shizuku.OnBinderDeadListener { mutable.value = mutable.value.copy(running = false, granted = false, result = "Shizuku 已断开，请启动后重试。") }
    private val permission = Shizuku.OnRequestPermissionResultListener { code, _ -> if (code == PERMISSION) refresh() }

    fun attach() {
        Shizuku.addBinderReceivedListenerSticky(received)
        Shizuku.addBinderDeadListener(died)
        Shizuku.addRequestPermissionResultListener(permission)
        refresh()
    }
    fun detach() {
        Shizuku.removeBinderReceivedListener(received)
        Shizuku.removeBinderDeadListener(died)
        Shizuku.removeRequestPermissionResultListener(permission)
    }
    fun refresh() {
        val running = runCatching { Shizuku.pingBinder() }.getOrDefault(false)
        val granted = running && runCatching { Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED }.getOrDefault(false)
        mutable.value = mutable.value.copy(running = running, granted = granted)
    }
    fun requestPermission() {
        if (!status.value.running) { mutable.value = status.value.copy(result = "请先打开 Shizuku，按它的说明启动服务。"); return }
        runCatching { Shizuku.requestPermission(PERMISSION) }.onFailure { mutable.value = status.value.copy(result = "授权请求失败：${it.javaClass.simpleName}") }
    }

    /** Bind, probe actual identity, create/release one empty display, then unbind. Never opens another app. */
    suspend fun selfCheck() = withContext(Dispatchers.Main.immediate) {
        refresh()
        if (status.value.busy || !status.value.granted) return@withContext
        mutable.value = status.value.copy(busy = true, result = "连接后台进程…")
        // The version follows the installed APK; Shizuku must not load an old service after an update.
        val version = context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime.hashCode()
        val args = Shizuku.UserServiceArgs(ComponentName(context, BackgroundService::class.java))
            // A self-check never removes a task's active UserService, even if a task starts while this UI awaits binding.
            .tag("melo.background_check").processNameSuffix("background_check").version(version).daemon(false)
        var bound = false
        lateinit var connection: ServiceConnection
        try {
            val binder = withTimeout(15_000) {
                suspendCancellableCoroutine<IBinder> { wait ->
                    connection = object : ServiceConnection {
                        override fun onServiceConnected(name: ComponentName, service: IBinder) { if (wait.isActive) wait.resume(service) }
                        override fun onServiceDisconnected(name: ComponentName) { if (wait.isActive) wait.resumeWithException(IllegalStateException("service_disconnected")) }
                    }
                    // Mark before binding so that a partial bind is also removed on every exit.
                    bound = true
                    try { Shizuku.bindUserService(args, connection) }
                    catch (error: Exception) { if (wait.isActive) wait.resumeWithException(error) }
                }
            }
            val probe = withContext(Dispatchers.IO) { exchange(binder, "probe") }
            check(probe.getBoolean("ok") && probe.getString("revision") == BackgroundProtocol.REVISION && BackgroundProtocol.acceptedUid(probe.getInt("uid", -1))) { "invalid_probe" }
            mutable.value = status.value.copy(result = "通道已连接，创建并释放测试屏…")
            val checked = withContext(Dispatchers.IO) { exchange(binder, "self_check") }
            mutable.value = status.value.copy(result = if (checked.getBoolean("ok") && checked.getBoolean("created"))
                "建屏并释放通过（UID ${probe.getInt("uid")}）。尚未验证读屏、输入或后台 App 操作。"
                else "自检未通过：${checked.getString("code", "invalid_reply")}，${checked.getString("exceptionType", "")}\n" +
                    "步骤：${checked.getString("stage", "unknown")} · UID ${probe.getInt("uid")} · Main Looper ${checked.getBoolean("mainLooper")}\n" + checked.getString("detail", ""))
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            mutable.value = status.value.copy(result = "自检取消或连接等待超时；未启动其他 App。")
            throw cancelled
        } catch (error: Exception) {
            mutable.value = status.value.copy(result = "自检失败：${error.javaClass.simpleName}。请检查 Shizuku 状态后重试。")
        } finally {
            withContext(NonCancellable + Dispatchers.Main.immediate) {
                if (bound) {
                    // Detach the callback, then remove the non-daemon service (Shizuku 13.1.5).
                    val cleanup = runCatching {
                        Shizuku.unbindUserService(args, connection, false)
                        Shizuku.unbindUserService(args, connection, true)
                    }.exceptionOrNull()
                    if (cleanup != null) mutable.value = status.value.copy(result = status.value.result +
                        "\n后台进程解绑未确认：${cleanup.javaClass.simpleName}。请在 Shizuku 中停止该服务后重试。")
                }
                mutable.value = status.value.copy(busy = false)
            }
        }
    }

    private fun exchange(binder: IBinder, operation: String): Bundle {
        val request = Parcel.obtain(); val reply = Parcel.obtain()
        try {
            request.writeInterfaceToken(BackgroundProtocol.DESCRIPTOR)
            request.writeBundle(Bundle().apply { putString("revision", BackgroundProtocol.REVISION); putString("op", operation) })
            check(binder.transact(BackgroundProtocol.EXECUTE, request, reply, 0)) { "transaction_refused" }
            reply.readException()
            return reply.readBundle(javaClass.classLoader) ?: error("empty_reply")
        } finally { request.recycle(); reply.recycle() }
    }
    companion object { private const val PERMISSION = 4601 }
}
