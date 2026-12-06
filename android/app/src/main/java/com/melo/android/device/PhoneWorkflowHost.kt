package com.melo.android.device

import android.content.Context
import com.melo.android.core.*
import com.melo.android.data.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import java.security.MessageDigest

/** Per-turn adapter for saved phone workflows (`run_workflow` / `phone_workflow`). Core owns validation & catalog formatting. */
internal class PhoneWorkflowHost(
    private val context: Context,
    private val repository: Repository,
    private val agent: DeviceAgent,
    private val binding: ChatDeviceContext? = null,
    private val executor: DeviceExecutor? = DeviceAccess.service,
    private val owner: Job? = null,
    private val explicitScope: String? = null,
    private val displayId: Int = 0,
    private val validateStandalone: (() -> Boolean)? = null,
    private val directSession: (() -> DeviceActionSession?)? = null,
) {
    private val scope: String = explicitScope ?: binding?.let {
        MessageDigest.getInstance("SHA-256").digest("${it.chat.agentId}|${it.chat.projectId.orEmpty()}|$displayId|${it.scopeInstructions}".toByteArray()).joinToString("") { b -> "%02x".format(b) }
    }.orEmpty()

    private fun ownerCurrent(): Boolean {
        if (executor == null || executor is MeloAccessibilityService && executor !== DeviceAccess.service) return false
        if (validateStandalone != null) return validateStandalone.invoke()
        val bound = binding ?: return false
        val state = repository.data.value
        val chat = state.chats.find { it.id == bound.chat.id } ?: return false
        return chat.phoneUseEnabled && chat.agentId == bound.chat.agentId && chat.projectId == bound.chat.projectId && repository.instructions(chat, state) == bound.scopeInstructions
    }

    suspend fun catalog(): List<JsonObject> = withContext(Dispatchers.Main.immediate) {
        if (!ownerCurrent() || scope.isBlank()) return@withContext emptyList()
        val scripts = repository.data.value.deviceScripts.filter { runCatching { ScriptValidator.validate(it) }.isSuccess }
        val environment = executor!!.cacheEnvironment(displayId, scripts.flatMap { it.packages() }.toSet())
        SharedCoreRuntime.open(context).use { runtime ->
            runtime.value("workflowCatalog", buildJsonObject {
                put("catalog", buildJsonObject {
                    put("scope", scope)
                    environment?.let { put("environment", MeloJson.encodeToJsonElement(it)) }
                    put("scripts", JsonArray(scripts.map { script ->
                        buildJsonObject {
                            put("id", script.id); put("revision", script.revision); put("name", script.name)
                            if (script.description.isNotBlank()) put("description", script.description)
                            put("goalTemplate", script.goalTemplate); put("cacheKind", script.cacheKind)
                            put("scope", script.scope); put("enabled", script.enabled); put("verified", script.verified); put("invalidated", script.invalidated)
                            put("parameters", JsonArray(script.parameters.map(::JsonPrimitive)))
                            script.environment?.let { saved -> put("environment", MeloJson.encodeToJsonElement(saved)) }
                        }
                    }))
                })
            }).jsonArray.map { it.jsonObject }
        }
    }

    suspend fun invoke(arguments: JsonObject): DeviceToolResult = withContext(Dispatchers.Main.immediate) {
        if (!ownerCurrent()) return@withContext DeviceToolResult.error("Workflow 的权限或作用域已改变。", "WORKFLOW_SCOPE_CHANGED")
        val currentCatalog = catalog()
        val prepared = SharedCoreRuntime.open(context).use { runtime ->
            runtime.evaluate(buildJsonObject {
                put("version", 1); put("op", "workflowCall")
                put("call", buildJsonObject { put("catalog", JsonArray(currentCatalog)); put("args", arguments) })
            })
        }
        if (prepared["ok"]?.jsonPrimitive?.booleanOrNull != true) {
            val error = prepared["error"]?.jsonObject
            return@withContext DeviceToolResult.error(error?.text("message") ?: "Workflow 不可用。", error?.text("code") ?: "WORKFLOW_NOT_AVAILABLE")
        }
        currentCoroutineContext().ensureActive()
        val plan = prepared.getValue("value").jsonObject
        val session = directSession?.invoke()
        if (session != null) {
            val script = repository.data.value.deviceScripts.find { it.id == plan.text("scriptId") }
            if (script == null || script.revision != plan["revision"]?.jsonPrimitive?.intOrNull || !script.enabled || !script.verified || script.invalidated)
                return@withContext DeviceToolResult.error("Workflow 已修改、删除或停用。", "WORKFLOW_REVISION_CHANGED")
            val parameters = plan["parameters"]!!.jsonObject.mapValues { it.value.jsonPrimitive.content }
            return@withContext session.replay(script, parameters)
        }
        val bound = binding ?: return@withContext DeviceToolResult.error("设备会话不可用。", "device_unavailable")
        val budget = currentCoroutineContext()[SharedRunBudget.Scope]?.budget
        agent.invokeWorkflow(plan, bound.copy(budget = budget ?: bound.budget), executor, owner)
    }
}
