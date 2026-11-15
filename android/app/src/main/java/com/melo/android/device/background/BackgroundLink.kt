package com.melo.android.device.background

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.*
import kotlinx.coroutines.*
import rikka.shizuku.Shizuku
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** One task's Shizuku binding. Permission is checked, never requested, on a model call. */
internal interface BackgroundPeer {
    suspend fun connect()
    suspend fun request(arguments: Bundle): Bundle
    suspend fun close()
}

internal class BackgroundLink(private val context: Context, serviceClass: Class<*> = BackgroundService::class.java,
                              private val descriptor: String = BackgroundProtocol.DESCRIPTOR,
                              private val revision: String = BackgroundProtocol.REVISION,
                              tag: String = "melo.background") : BackgroundPeer {
    private var binder: IBinder? = null
    private var connection: ServiceConnection? = null
    private var retired = false
    private val worker = Executors.newSingleThreadExecutor { body -> Thread(body, "melo-background-rpc").apply { isDaemon = true } }
    private val args = Shizuku.UserServiceArgs(ComponentName(context, serviceClass))
        .tag(tag).processNameSuffix(tag.substringAfterLast('.'))
        .version(context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime.hashCode()).daemon(false)

    override suspend fun connect(): Unit = withContext(Dispatchers.Main.immediate) {
        check(!retired) { "background_link_closed" }
        if (binder != null) return@withContext
        check(Shizuku.pingBinder() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) { "shizuku_not_authorized" }
        try {
            binder = withTimeout(15_000) {
                suspendCancellableCoroutine { wait ->
                    val listener = object : ServiceConnection {
                        override fun onServiceConnected(name: ComponentName, service: IBinder) { if (wait.isActive) wait.resume(service) }
                        override fun onServiceDisconnected(name: ComponentName) { binder = null; if (wait.isActive) wait.resumeWithException(IllegalStateException("background_disconnected")) }
                    }
                    connection = listener
                    try { Shizuku.bindUserService(args, listener) } catch (error: Exception) { if (wait.isActive) wait.resumeWithException(error) }
                }
            }
            val probe = request(Bundle().apply { putString("op", "probe") })
            check(probe.getBoolean("ok") && BackgroundProtocol.acceptedUid(probe.getInt("uid", -1)) && probe.getString("revision") == revision) { "invalid_background_probe" }
        } catch (error: Exception) { close(); throw error }
    }
    override suspend fun request(arguments: Bundle): Bundle {
        check(!retired) { "background_link_closed" }
        if (arguments.getString("op") != "release" && (!Shizuku.pingBinder() || Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED)) {
            close(); error("shizuku_not_authorized")
        }
        val service = binder ?: error("background_disconnected")
        val sent = Bundle(arguments).apply { putString("revision", revision) }
        val future = worker.submit<Bundle> {
            val data = Parcel.obtain(); val reply = Parcel.obtain()
            try {
                data.writeInterfaceToken(descriptor); data.writeBundle(sent)
                check(service.transact(BackgroundProtocol.EXECUTE, data, reply, 0)) { "background_transaction_refused" }
                reply.readException()
                reply.readBundle(javaClass.classLoader) ?: error("empty_background_reply")
            } finally { data.recycle(); reply.recycle() }
        }
        return try {
            val response = runInterruptible(Dispatchers.IO) { future.get(30, TimeUnit.SECONDS) }
            currentCoroutineContext().ensureActive()
            check(!retired && response.getString("revision") == revision) { "background_protocol_changed" }
            response
        } catch (error: Exception) {
            future.cancel(true)
            // Binder cancellation alone cannot stop a dispatched action. Remove its owning process, rather than start another or retry.
            close(); throw error
        }
    }
    override suspend fun close(): Unit = withContext(NonCancellable + Dispatchers.Main.immediate) {
        if (retired) return@withContext
        retired = true; binder = null
        try {
            connection?.let { listener ->
                var failure: Exception? = null
                try { Shizuku.unbindUserService(args, listener, false) } catch (error: Exception) { failure = error }
                try { Shizuku.unbindUserService(args, listener, true) } catch (error: Exception) { failure = error }
                if (failure != null) throw IllegalStateException("background_cleanup_unconfirmed", failure)
            }
        } finally { connection = null; worker.shutdownNow() }
    }
}
