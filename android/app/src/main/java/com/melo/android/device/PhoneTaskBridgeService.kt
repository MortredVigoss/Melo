package com.melo.android.device

import android.app.KeyguardManager
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import com.melo.android.MeloApplication
import java.security.MessageDigest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Voice handoff (2026-11-08): the user's voice assistant app (dev.andrewzhou.voice) hands Melo a phone goal
 * ("去小红书搜一下这家店"); Melo runs it as a standalone device task with its global model connection and its own
 * rules, and reports back. A sensitive step's confirmation is sent to the caller, which asks the user by voice and
 * answers with the same approval id: it completes the very request the dialog / floating button would, so nothing
 * here can skip a confirmation. Only allow-listed callers (package + signing certificate) are served.
 *
 * Messenger protocol (Bundle keys in brackets):
 *   in  START [goal, request]  APPROVE [approval, allow]  CANCEL
 *   out ACCEPTED [request]  PHASE [request, phase]  APPROVAL [request, approval, action, kind]
 *       kind: confirm (allow this one step?) | handoff (the user does the step named in action, then answers allow to go on)
 *       RESULT [request, status, answer, error]   status: achieved | blocked | needs_user | failed | cancelled | rejected
 */
class PhoneTaskBridgeService : Service() {
    companion object {
        const val START = 1; const val APPROVE = 2; const val CANCEL = 3
        const val ACCEPTED = 10; const val PHASE = 11; const val APPROVAL = 12; const val RESULT = 13

        /** Package -> SHA-256 of its signing certificate (hex, upper case). */
        internal val ALLOWED = mapOf(
            "dev.andrewzhou.voice" to "B7832C33BEA4426CABE97934C8FB6138FA6FD58B5F30E83F33AEA94039CA2D74",
        )

        /** True when [pkg] is allow-listed and one of its (single-signer) certificates hashes to the pinned digest. */
        internal fun trusted(allowed: Map<String, String>, pkg: String, multipleSigners: Boolean, certs: List<ByteArray>): Boolean {
            val pin = allowed[pkg] ?: return false
            if (multipleSigners) return false
            return certs.any { cert -> MessageDigest.getInstance("SHA-256").digest(cert).joinToString("") { "%02X".format(it) } == pin }
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var watch: Job? = null
    private var client: Messenger? = null
    private var request: String? = null
    private val agent get() = (application as MeloApplication).deviceAgent
    private val repository get() = (application as MeloApplication).repository

    private val messenger = Messenger(Handler(Looper.getMainLooper()) { msg ->
        if (!allowed(msg.sendingUid)) {
            reply(msg.replyTo, RESULT, Bundle().apply { putString("status", "rejected"); putString("error", "调用方没有授权使用 Melo 手机操作。") })
        } else when (msg.what) {
            START -> start(msg)
            APPROVE -> agent.confirmApproval(msg.data.getString("approval").orEmpty(), msg.data.getBoolean("allow", false))
            CANCEL -> if (request != null) agent.cancel()
        }
        true
    })

    override fun onBind(intent: Intent): IBinder = messenger.binder

    // The caller went away mid-task: nobody can answer a confirmation or hear the result, so stop.
    override fun onUnbind(intent: Intent): Boolean {
        if (request != null) agent.cancel()
        return false
    }

    override fun onDestroy() { scope.cancel(); super.onDestroy() }

    private fun allowed(uid: Int): Boolean = packageManager.getPackagesForUid(uid).orEmpty().any { pkg ->
        if (pkg !in ALLOWED) return@any false
        val signers = try {
            packageManager.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo
        } catch (_: PackageManager.NameNotFoundException) { null } ?: return@any false
        trusted(ALLOWED, pkg, signers.hasMultipleSigners(), signers.signingCertificateHistory.map { it.toByteArray() })
    }

    private fun start(msg: Message) {
        val goal = msg.data.getString("goal").orEmpty().trim()
        val id = msg.data.getString("request").orEmpty()
        val to = msg.replyTo
        fun fail(status: String, error: String) = reply(to, RESULT, Bundle().apply { putString("request", id); putString("status", status); putString("error", error) })
        if (goal.isEmpty() || id.isEmpty()) return fail("failed", "没有收到手机操作目标。")
        if (request != null) return fail("failed", "Melo 正在执行上一个语音交来的手机任务。")
        if (getSystemService(KeyguardManager::class.java).isKeyguardLocked) return fail("blocked", "手机锁着屏，Melo 没法操作。请先解锁手机再说一遍。")
        val before = repository.data.value.deviceRuns.map { it.id }.toSet()
        if (!agent.start(goal, 0, true)) return fail("failed", agent.runtime.value.error ?: "Melo 手机操作现在用不了（可能有任务在运行，或辅助功能没开）。")
        client = to; request = id
        reply(to, ACCEPTED, Bundle().apply { putString("request", id) })
        watch?.cancel()
        watch = scope.launch {
            var started = false
            var first = true
            var phase = ""
            var asked: String? = null
            agent.runtime.collect { rt ->
                if (rt.running) started = true
                val endedEarly = first && !rt.running          // failed before this watch subscribed
                first = false
                rt.approval?.let { a ->
                    if (a.id != asked) {
                        asked = a.id
                        reply(to, APPROVAL, Bundle().apply { putString("request", id); putString("approval", a.id); putString("action", a.action); putString("kind", a.kind) })
                    }
                }
                if (rt.running && rt.phase.isNotBlank() && rt.phase != phase) {
                    phase = rt.phase
                    reply(to, PHASE, Bundle().apply { putString("request", id); putString("phase", phase) })
                }
                if ((started || endedEarly) && !rt.running) {
                    val run = repository.data.value.deviceRuns.lastOrNull { it.id !in before && it.goal == goal }
                    reply(to, RESULT, Bundle().apply {
                        putString("request", id)
                        putString("status", run?.status ?: "failed")
                        putString("answer", run?.answer.orEmpty().take(4000))
                        putString("error", (run?.error ?: rt.error).orEmpty().take(1000))
                    })
                    request = null; client = null
                    watch?.cancel()
                }
            }
        }
    }

    private fun reply(to: Messenger?, what: Int, data: Bundle) {
        if (to == null) return
        try { to.send(Message.obtain(null, what).apply { this.data = data }) } catch (_: RemoteException) {
            if (request != null) agent.cancel()      // the caller died: same as unbinding
        }
    }
}
