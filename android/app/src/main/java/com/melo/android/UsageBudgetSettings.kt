package com.melo.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import com.melo.android.data.Connection
import com.melo.android.network.UsageBudget
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

@Composable fun UsageBudgetSettings(connection: Connection, model: String, raw: String, changed: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    var advanced by remember { mutableStateOf(false) }
    var status by remember { mutableStateOf("") }
    var records by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var correctionID by remember { mutableStateOf("") }
    var correctionCost by remember { mutableStateOf("") }
    var correctionUsage by remember { mutableStateOf("{}") }
    var confirmed by remember { mutableStateOf(false) }
    val scope=rememberCoroutineScope()
    val policy=runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrDefault(buildJsonObject {})
    fun update(key: String,value: JsonElement) { changed(JsonObject(policy + (key to value)).toString()) }
    TextButton(onClick={expanded=!expanded}) { Text("用量与预算") }
    if(expanded) {
        Text("本机独立额度；其他设备请分配各自份额。未知费用不会当成零。")
        OutlinedTextField(policy["currency"]?.jsonPrimitive?.content ?: "USD",{update("currency",JsonPrimitive(it))},label={Text("币种")},modifier=Modifier.fillMaxWidth())
        OutlinedTextField(policy["timeZone"]?.jsonPrimitive?.content ?: "UTC",{update("timeZone",JsonPrimitive(it))},label={Text("预算时区")},modifier=Modifier.fillMaxWidth())
        listOf(Triple("day","cost","每日金额上限"),Triple("month","cost","每月金额上限"),Triple("task","cost","每次任务金额上限"),Triple("day","tokens","每日 Token 上限"),Triple("day","requests","每日请求次数上限")).forEach { (period,metric,label) ->
            val rows=policy["limits"] as? JsonArray ?: buildJsonArray {}
            val previous=rows.firstOrNull { it.jsonObject["period"]?.jsonPrimitive?.content==period && it.jsonObject["metric"]?.jsonPrimitive?.content==metric }?.jsonObject?.get("max")?.jsonPrimitive?.content.orEmpty()
            var text by remember(connection.id,period,metric) { mutableStateOf(previous) }
            OutlinedTextField(text,{v->text=v;update("limits",buildJsonArray {
                rows.filterNot { it.jsonObject["period"]?.jsonPrimitive?.content==period && it.jsonObject["metric"]?.jsonPrimitive?.content==metric }.forEach(::add)
                if(v.isNotBlank())add(buildJsonObject { put("period",period);put("metric",metric);put("max",v.toDoubleOrNull()?.let(::JsonPrimitive) ?: JsonPrimitive(v)) })
            })},label={Text(label)},modifier=Modifier.fillMaxWidth())
        }
        Text("上限留空表示不限；0 停止新请求。价格和预留按当前模型保存。")
        listOf("input" to "普通输入", "output" to "输出", "cached" to "缓存读取", "cacheWrite" to "缓存写入").forEach { (metric,label) ->
            val prices=policy["prices"] as? JsonObject ?: buildJsonObject {}
            val row=prices[model] as? JsonObject ?: buildJsonObject {}
            val meters=row["meters"] as? JsonArray ?: buildJsonArray {}
            var price by remember(connection.id,model,metric) { mutableStateOf(meters.firstOrNull { it.jsonObject["metric"]?.jsonPrimitive?.content==metric }?.jsonObject?.get("price")?.jsonPrimitive?.content.orEmpty()) }
            OutlinedTextField(price,{v->price=v;val next=buildJsonArray {meters.filterNot { it.jsonObject["metric"]?.jsonPrimitive?.content==metric }.forEach(::add);if(v.isNotBlank())add(buildJsonObject {put("metric",metric);put("price",v.toDoubleOrNull()?.let(::JsonPrimitive) ?: JsonPrimitive(v));put("per",1000000)})};update("prices",JsonObject(prices.toMutableMap().apply {if(next.isEmpty())remove(model) else put(model,buildJsonObject {put("meters",next)})}))},label={Text("$label / 百万 Token")},modifier=Modifier.fillMaxWidth())
            val reserve=policy["reserve"] as? JsonObject ?: buildJsonObject {}
            var reservation by remember(connection.id,"reserve",metric) { mutableStateOf(reserve[metric]?.jsonPrimitive?.content.orEmpty()) }
            OutlinedTextField(reservation,{v->reservation=v;update("reserve",JsonObject(reserve.toMutableMap().apply {if(v.isBlank())remove(metric) else put(metric,v.toDoubleOrNull()?.let(::JsonPrimitive) ?: JsonPrimitive(v))}))},label={Text("预留$label Token")},modifier=Modifier.fillMaxWidth())
        }
        TextButton(onClick={advanced=!advanced}) { Text("其他计费单位 / 配置 JSON") }
        if(advanced)OutlinedTextField(raw,changed,label={Text("预算与价格 JSON")},modifier=Modifier.fillMaxWidth(),maxLines=5)
        TextButton(onClick={scope.launch {status=runCatching {val summary=UsageBudget.summary(connection.copy(usageBudget=policy));records=(summary["recent"] as? JsonArray).orEmpty().map {it.jsonObject}.filter {it["cost"]==JsonNull || it["status"]?.jsonPrimitive?.content=="pending"};val totals=summary["totals"]?.jsonObject.orEmpty();totals.entries.joinToString("\n") { (period,value)->val row=value.jsonObject;"$period: ${row["estimatedCost"]?.takeUnless {it==JsonNull} ?: "未知"} ${summary["currency"]?.jsonPrimitive?.content.orEmpty()} · ${row["requests"]} 次" }}.getOrElse {it.message ?: "读取用量失败"}}}) { Text("查看用量") }
        if(status.isNotEmpty())Text(status)
        if(records.isNotEmpty()) {
            Text("核对未知用量：仅在核对供应商记录后填写；保留原回执。")
            records.take(10).forEach { row ->
                val id=row.getValue("id").jsonPrimitive.content
                Row { RadioButton(selected=correctionID==id,onClick={correctionID=id});Text("${row["model"]?.jsonPrimitive?.content} · ${row["at"]} · ${row["status"]?.jsonPrimitive?.content}") }
            }
            OutlinedTextField(correctionCost,{correctionCost=it},label={Text("已核对金额")},modifier=Modifier.fillMaxWidth())
            OutlinedTextField(correctionUsage,{correctionUsage=it},label={Text("已核对用量 JSON")},modifier=Modifier.fillMaxWidth(),maxLines=4)
            Row { Checkbox(confirmed,{confirmed=it});Text("我已核对该调用的金额和用量") }
            TextButton(enabled=confirmed&&correctionID.isNotBlank(),onClick={scope.launch { status=runCatching {
                UsageBudget.reconcile(connection.copy(usageBudget=policy),correctionID,correctionCost.toDouble(),Json.parseToJsonElement(correctionUsage).jsonObject,confirmed)
                records=emptyList();confirmed=false;"核对结果已保存。"
            }.getOrElse {it.message ?: "保存失败"} }}) {Text("保存核对结果")}
        }
    }
}
