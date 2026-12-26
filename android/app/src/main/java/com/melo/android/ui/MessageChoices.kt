package com.melo.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.melo.android.chat.askUser
import com.melo.android.core.SharedCoreRuntime
import com.melo.android.data.Message
import com.melo.android.data.text
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.*

/** The draft with the number of an answer in front, for the user to add their conditions (shared choices.js `draftWithNumber`). */
fun draftWithNumber(draft: String, number: Int, count: Int): String =
    "$number + " + draft.removePrefix((1..count).map { "$it + " }.firstOrNull(draft::startsWith).orEmpty())

/**
 * The answers to a question, or messages the user may want to send next, below the last answer. Tapping sends one.
 * An answer is one card: its number and words send it, the plus beside them takes its number into the composer
 * (`onExtend`: the number, and how many there are).
 */
@Composable fun MessageChoices(message: Message, onShown: suspend () -> Unit, onExtend: (Int, Int) -> Unit, onPick: (String) -> Unit) {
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
        val options = shown.getValue("options").jsonArray.map { it.jsonObject }
        options.forEachIndexed { index, option ->
            val recommended = option["recommended"] == JsonPrimitive(true)
            Surface(shape = RoundedCornerShape(14.dp), color = MeloGold.copy(alpha = if (recommended) .12f else .05f),
                border = BorderStroke(1.dp, MeloGold.copy(alpha = if (recommended) .55f else .28f)),
                modifier = if (question) Modifier.fillMaxWidth() else Modifier) {
                Row(Modifier.height(IntrinsicSize.Min)) {
                    Row((if (question) Modifier.weight(1f) else Modifier).heightIn(min = 48.dp).clickable(role = Role.Button) { onPick(option.text("label")) }.testTag("chat-choice")
                        .padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        if (question) Text("${index + 1}", color = MeloGold, style = MaterialTheme.typography.bodyMedium)
                        Column {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(option.text("label"), Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium)
                                if (recommended) Text("推荐", color = MeloGold, style = MaterialTheme.typography.labelSmall)
                            }
                            option.text("detail").takeIf(String::isNotBlank)?.let { Text(it, color = MeloMuted, style = MaterialTheme.typography.bodySmall) }
                        }
                    }
                    if (question) {
                        VerticalDivider(color = MeloGold.copy(alpha = .28f))
                        Box(Modifier.width(48.dp).fillMaxHeight().clickable(role = Role.Button) { onExtend(index + 1, options.size) }.testTag("chat-choice-extend"), contentAlignment = Alignment.Center) {
                            Icon(Icons.Outlined.Add, "${index + 1} + 加上条件", Modifier.size(18.dp), tint = MeloMuted)
                        }
                    }
                }
            }
        }
        if (question) Text("点一下就按它做；点 ＋ 加上你的条件，也可以直接打字", color = MeloMuted, style = MaterialTheme.typography.labelSmall)
    }
}
