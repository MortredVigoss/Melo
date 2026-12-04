package com.melo.android.device.shell

import android.content.Context
import android.os.Bundle
import com.melo.android.data.*
import com.melo.android.device.*
import com.melo.android.device.background.BackgroundLink
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import java.util.UUID

/** One separately enabled and individually confirmed command; never inherits a screen task's ordinary-tap approval. */
internal class ShellController(private val context: Context, private val foreground: DeviceExecutor, private val allowed: () -> Boolean) {
    suspend fun execute(arguments: JsonObject): DeviceToolResult {
        if (!context.getSharedPreferences("melo.shell", Context.MODE_PRIVATE).getBoolean("enabled", false))
            return DeviceToolResult.error("Android Shell 默认关闭；请用户在手机助手页开启并授权 Shizuku。", "shell_not_enabled")
        val command = arguments.text("command"); val timeout = arguments["timeout_ms"]?.jsonPrimitive?.intOrNull ?: 30000
        ShellPolicy.validate(command, timeout)
        val owner = UUID.randomUUID().toString()
        val peer = BackgroundLink(context, ShellService::class.java, ShellPolicy.DESCRIPTOR, ShellPolicy.REVISION, "melo.android_shell")
        var dispatched = false
        try {
            peer.connect()
            val probe = peer.request(Bundle().apply { putString("op", "probe") })
            val card = foreground as? MeloAccessibilityService ?: return DeviceToolResult.error("原生确认卡不可用，命令未执行。", "confirmation_unavailable")
            if (!card.prepareBackgroundStep("后台执行命令（Shizuku）")) return DeviceToolResult.error("任务暂停，命令未执行。", "paused")
            if (!card.confirmStep("Android Shell · Shizuku · UID ${probe.getInt("uid")}\n$command"))
                return DeviceToolResult.error("用户没有允许这条命令，未执行。", "user_declined")
            currentCoroutineContext().ensureActive()
            if (!allowed()) return DeviceToolResult.error("确认期间任务或授权已改变，命令未执行。", "device_scope_changed")
            if (card.isPhonePaused()) return DeviceToolResult.error("确认期间用户暂停，命令未执行。", "paused")
            if (!context.getSharedPreferences("melo.shell", Context.MODE_PRIVATE).getBoolean("enabled", false))
                return DeviceToolResult.error("用户已关闭 Android Shell，未执行。", "shell_not_enabled")
            dispatched = true
            var result = peer.request(Bundle().apply { putString("op", "start"); putString("owner", owner); putString("command", command); putInt("timeout_ms", timeout) })
            val started = android.os.SystemClock.elapsedRealtime()
            while (result.getBoolean("started") && !result.getBoolean("done") && result.getString("code") == null) {
                if (card.isPhonePaused()) {
                    result = peer.request(Bundle().apply { putString("op", "cancel"); putString("owner", owner) }); break
                }
                if (android.os.SystemClock.elapsedRealtime() - started > timeout + 3000) {
                    result = peer.request(Bundle().apply { putString("op", "cancel"); putString("owner", owner) }); break
                }
                delay(100)
                result = peer.request(Bundle().apply { putString("op", "poll"); putString("owner", owner) })
            }
            val receipt = DeviceToolResult(buildJsonObject {
                put("ok", result.getBoolean("ok") && result.getBoolean("done")); put("action", "shell"); put("backend", "shizuku"); put("uid", result.getInt("uid"))
                put("started", result.getBoolean("started")); put("done", result.getBoolean("done")); put("stdout", result.getString("stdout", "")); put("stderr", result.getString("stderr", ""))
                if (result.containsKey("exitCode")) put("exitCode", result.getInt("exitCode"))
                put("timedOut", result.getBoolean("timedOut")); put("cancelled", result.getBoolean("cancelled")); put("truncated", result.getBoolean("truncated"))
                result.getString("code")?.let { put("code", it) }; put("effect_state", if (result.getBoolean("started")) "unknown" else "not_started")
            })
            card.noteBackgroundStep(com.melo.android.device.background.BackgroundStepText.receipt("后台执行命令（Shizuku）", receipt.data))
            return receipt
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (error: Exception) {
            return DeviceToolResult(buildJsonObject { put("ok", false); put("code", "shell_transport_failed"); put("started", dispatched); put("effect_state", if (dispatched) "unknown" else "not_started")
                put("error", "命令未取得完整回执（${error.javaClass.simpleName}）。不自动重试或换通道，已发生的效果不会撤销。") })
        } finally {
            withContext(NonCancellable) {
                if (dispatched) try { peer.request(Bundle().apply { putString("op", "cancel"); putString("owner", owner) }) } catch (_: Exception) { /* Closing the owner process below is the final cleanup path. */ }
                peer.close()
            }
        }
    }
}
