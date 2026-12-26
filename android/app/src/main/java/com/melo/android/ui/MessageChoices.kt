package com.melo.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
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

/** The draft with an answer in front, for the user to add their conditions (shared choices.js `draftWithOption`). */
fun draftWithOption(draft: String, label: String, labels: List<String>): String =
    "$label + " + draft.removePrefix(labels.map { "$it + " }.firstOrNull(draft::startsWith).orEmpty())

/**
 * The answers to a question, or messages the user may want to send next, right below what the last answer says.
 * Tapping sends one. An answer is one card: its words send it, the plus beside them takes it into the composer
 * (`onExtend`: the answer, and all of them). They come into view when the page follows the conversation (`reveal`).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable fun MessageChoices(message: Message, reveal: () -> Boolean, onExtend: (String, List<String>) -> Unit, onPick: (String) -> Unit) {
    val context = LocalContext.current
    // Whoever wrote the field, the shared rules say what of it may be shown.
    val choices by produceState<JsonObject?>(null, message.id, message.choices) {
        value = try {
            SharedCoreRuntime.open(context).use { it.askUser("normalize", buildJsonObject { put("choices", message.choices ?: JsonNull) }) as? JsonObject }
        } catch (error: Exception) { if (error is CancellationException) throw error; null }
    }
    val shown = choices ?: return
    val question = shown.text("kind") == "question"
    val place = remember { BringIntoViewRequester() }
    LaunchedEffect(shown) { withFrameNanos { }; if (reveal()) place.bringIntoView() }
    Column(Modifier.padding(top = 8.dp).widthIn(max = 760.dp).bringIntoViewRequester(place).testTag("chat-choices"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (!question) Text("接下来可以说", color = MeloMuted, style = MaterialTheme.typography.labelSmall)
        val options = shown.getValue("options").jsonArray.map { it.jsonObject }
        options.forEach { option ->
            val recommended = option["recommended"] == JsonPrimitive(true)
            Surface(shape = RoundedCornerShape(14.dp), color = MeloGold.copy(alpha = if (recommended) .12f else .05f),
                border = BorderStroke(1.dp, MeloGold.copy(alpha = if (recommended) .55f else .28f)),
                modifier = if (question) Modifier.fillMaxWidth() else Modifier) {
                Row(Modifier.height(IntrinsicSize.Min)) {
                    Row((if (question) Modifier.weight(1f) else Modifier).heightIn(min = 48.dp).clickable(role = Role.Button) { onPick(option.text("label")) }.testTag("chat-choice")
                        .padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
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
                        Box(Modifier.width(48.dp).fillMaxHeight().clickable(role = Role.Button) { onExtend(option.text("label"), options.map { it.text("label") }) }.testTag("chat-choice-extend"), contentAlignment = Alignment.Center) {
                            Icon(Icons.Outlined.Add, "${option.text("label")} + 加上条件", Modifier.size(18.dp), tint = MeloMuted)
                        }
                    }
                }
            }
        }
        if (question) Text("点一下就按它做；点 ＋ 加上你的条件，也可以直接打字", color = MeloMuted, style = MaterialTheme.typography.labelSmall)
    }
}
