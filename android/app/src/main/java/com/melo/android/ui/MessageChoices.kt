package com.melo.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.melo.android.chat.askUser
import com.melo.android.core.SharedCoreRuntime
import com.melo.android.data.Message
import com.melo.android.data.text
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.*

/** The answers to a question, or messages the user may want to send next, below the last answer. Tapping sends one. */
@Composable fun MessageChoices(message: Message, onShown: suspend () -> Unit, onPick: (String) -> Unit) {
    val context = LocalContext.current
    // Whoever wrote the field, the shared rules say what of it may be shown.
    val choices by produceState<JsonObject?>(null, message.id, message.choices) {
        value = try {
            SharedCoreRuntime.open(context).use { it.askUser("normalize", buildJsonObject { put("choices", message.choices ?: JsonNull) }) as? JsonObject }
        } catch (error: Exception) { if (error is CancellationException) throw error; null }
    }
    val shown = choices ?: return
    val question = shown.text("kind") == "question"
    LaunchedEffect(shown) { onShown() }
    Column(Modifier.widthIn(max = 760.dp).testTag("chat-choices"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (!question) Text("接下来可以说", color = MeloMuted, style = MaterialTheme.typography.labelSmall)
        shown.getValue("options").jsonArray.map { it.jsonObject }.forEach { option ->
            val recommended = option["recommended"] == JsonPrimitive(true)
            Surface(onClick = { onPick(option.text("label")) }, shape = RoundedCornerShape(14.dp), color = MeloGold.copy(alpha = if (recommended) .12f else .05f),
                border = BorderStroke(1.dp, MeloGold.copy(alpha = if (recommended) .55f else .28f)),
                modifier = (if (question) Modifier.fillMaxWidth() else Modifier).heightIn(min = 48.dp).testTag("chat-choice")) {
                Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.Center) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(option.text("label"), Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium)
                        if (recommended) Text("推荐", color = MeloGold, style = MaterialTheme.typography.labelSmall)
                    }
                    option.text("detail").takeIf(String::isNotBlank)?.let { Text(it, color = MeloMuted, style = MaterialTheme.typography.bodySmall) }
                }
            }
        }
        if (question) Text("也可以直接打字回答", color = MeloMuted, style = MaterialTheme.typography.labelSmall)
    }
}
