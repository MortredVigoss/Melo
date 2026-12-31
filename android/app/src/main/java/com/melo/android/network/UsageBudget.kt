package com.melo.android.network

import android.content.Context
import android.util.AtomicFile
import com.melo.android.core.SharedCoreRuntime
import com.melo.android.data.Connection
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import java.io.File
import java.util.UUID
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext

/** The user's own usage limits do not allow a request, or cannot be checked. Nothing was sent. */
class UsageBudgetRefusal(message: String) : IllegalStateException(message)

object UsageBudget {
    class Task(val id: String) : AbstractCoroutineContextElement(Key) { companion object Key : CoroutineContext.Key<Task> }
    data class Reservation(val id: String, val connection: Connection)
    @Volatile private var context: Context? = null
    private val mutex = Mutex()
    private val active = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private var resolveConnection: ((String) -> Connection?)? = null
    fun initialize(value: Context, resolver: (String) -> Connection?) { context = value.applicationContext; resolveConnection=resolver }
    private suspend fun evaluate(context: Context, fields: JsonObject): JsonObject = SharedCoreRuntime.open(context).use { core ->
        val result = core.evaluate(JsonObject(fields + mapOf("op" to JsonPrimitive("usageBudget"), "version" to JsonPrimitive(1))))
        if (result["ok"]?.jsonPrimitive?.boolean != true) throw UsageBudgetRefusal(result["error"]?.jsonObject?.get("message")?.jsonPrimitive?.content ?: "Usage budget unavailable; request stopped.")
        result.getValue("value").jsonObject
    }
    suspend fun validate(policy: JsonObject) {
        val ctx = context ?: error("Usage budget storage unavailable.")
        evaluate(ctx, buildJsonObject { put("action", "policy"); put("policy", policy) })
    }
    private suspend fun change(fields: JsonObject): JsonObject = mutex.withLock {
        val ctx = context ?: error("Usage budget storage unavailable; request stopped.")
        withContext(Dispatchers.IO) {
            val file = AtomicFile(File(ctx.filesDir, "usage-ledger.json"))
            val state = if (file.baseFile.exists()) file.openRead().use { Json.parseToJsonElement(it.readBytes().decodeToString()).jsonObject }
                else buildJsonObject { put("version", 1); put("entries", buildJsonArray {}) }
            val result = evaluate(ctx, JsonObject(fields + mapOf("state" to state)))
            val stream = file.startWrite()
            try { stream.write(result.toString().toByteArray()); file.finishWrite(stream) }
            catch (e: Throwable) { file.failWrite(stream); throw e }
            result
        }
    }
    suspend fun summary(connection: Connection): JsonObject = mutex.withLock {
        val ctx=context ?: error("Usage storage unavailable.")
        val file=AtomicFile(File(ctx.filesDir,"usage-ledger.json"))
        val state=if(file.baseFile.exists()) file.openRead().use { Json.parseToJsonElement(it.readBytes().decodeToString()).jsonObject } else buildJsonObject { put("version",1);put("entries",buildJsonArray {}) }
        evaluate(ctx,buildJsonObject { put("action","summary");put("state",state);put("connection",connection.id);put("policy",connection.usageBudget);put("now",System.currentTimeMillis()) })
    }
    suspend fun reconcile(connection: Connection,id: String,cost: Double,quantities: JsonObject,confirmed: Boolean) {
        check(!active.contains(id)) { "请求仍在运行，请先停止再核对。" }
        change(buildJsonObject {put("action","reconcile");put("policy",connection.usageBudget);put("connection",connection.id);put("id",id);put("cost",cost);put("quantities",quantities);put("confirmed",confirmed);put("now",System.currentTimeMillis())})
    }
    suspend fun begin(requestConnection: Connection): Reservation? {
        val connection = resolveConnection?.let { resolver -> val saved=resolver(requestConnection.id) ?: error("连接已移除，请重新选择。"); requestConnection.copy(usageBudget=saved.usageBudget) } ?: requestConnection
        currentCoroutineContext().ensureActive()
        if (connection.protocol == "fixture") return null
        if (context == null && connection.usageBudget.isEmpty()) return null // Pure JVM transport fixtures have no Android storage.
        val id = UUID.randomUUID().toString()
        val task = currentCoroutineContext()[Task]?.id ?: id
        change(buildJsonObject { put("action","reserve"); put("policy",connection.usageBudget); put("id",id); put("connection",connection.id); put("model",connection.model); put("task",task); put("now",System.currentTimeMillis()) })
        active.add(id)
        return Reservation(id,connection)
    }
    // Only a terminal admission decision that won the race with sending
    // can release the pending request without billing.
    internal suspend fun releaseUnsent(reservation: Reservation?) {
        if (reservation == null) return
        try { withContext(NonCancellable) {
            check(active.contains(reservation.id))
            change(buildJsonObject {
                put("action","release"); put("id",reservation.id); put("connection",reservation.connection.id)
                put("dispatched",false); put("now",System.currentTimeMillis())
            })
        } } finally { active.remove(reservation.id) }
    }
    suspend fun settle(reservation: Reservation?, usage: JsonObject?, status: String) {
        if (reservation == null) return
        try { withContext(NonCancellable) {
            val ctx = context ?: error("Usage budget storage unavailable.")
            val quantities = evaluate(ctx,buildJsonObject { put("action","meters"); usage?.let { put("usage",it) } })
            change(buildJsonObject { put("action","settle"); put("policy",reservation.connection.usageBudget); put("id",reservation.id); put("quantities",quantities); put("status",status); put("now",System.currentTimeMillis()) })
        } } catch (e: Exception) {
            if(status=="completed") throw e
            android.util.Log.w("MeloUsage", "Settlement failed; reservation remains pending.")
        } finally { active.remove(reservation.id) }
    }
}
