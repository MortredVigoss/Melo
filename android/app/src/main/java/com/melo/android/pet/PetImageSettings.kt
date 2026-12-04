package com.melo.android.pet

import android.graphics.Bitmap
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.melo.android.ui.MeloGold
import com.melo.android.ui.MeloMuted
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable private fun PetImagePreview(store: PetImageStore, id: String) {
    val bitmap by produceState<Bitmap?>(null, id) { value = withContext(Dispatchers.IO) { store.load(id) } }
    bitmap?.let { Image(it.asImageBitmap(), "自定义桌宠预览", Modifier.fillMaxWidth().height(150.dp).testTag("pet-image-preview"), contentScale = ContentScale.Fit) }
}

@Composable fun PetImageSettings(preferences: PetPreferences, settings: PetSettings) {
    val context = LocalContext.current
    val store = remember { PetImageStore(context) }
    val scope = rememberCoroutineScope()
    var draft by rememberSaveable { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    var importing by remember { mutableStateOf(false) }
    var width by remember(settings.imageSizeDp) { mutableFloatStateOf(settings.imageSizeDp.toFloat()) }
    LaunchedEffect(Unit) { val keep = setOf(settings.customImage, draft); withContext(Dispatchers.IO) { store.prune(keep) } }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) scope.launch {
            importing = true; error = ""
            val result = withContext(Dispatchers.IO) { runCatching { store.importImage(uri) } }
            importing = false
            result.onSuccess { id ->
                if (draft.isNotBlank() && draft != preferences.value.customImage) store.delete(draft)
                draft = id
            }.onFailure { error = (it as? IllegalArgumentException)?.message ?: "无法读取或保存图片，请重试。" }
        }
    }
    Text("自定义静态形象", style = MaterialTheme.typography.titleMedium, color = MeloGold)
    Text("选择 PNG、JPG 或静态 WebP；保留透明背景。图片仅保存在本机。", color = MeloMuted)
    if (settings.customImage.isNotBlank()) {
        PetImagePreview(store, settings.customImage)
        Text("图片宽度 ${width.toInt()} dp")
        Slider(width, { width = it }, onValueChangeFinished = { preferences.update { it.copy(imageSizeDp = width.toInt()) } }, valueRange = 48f..160f, modifier = Modifier.testTag("pet-image-size"))
    }
    Row {
        TextButton(onClick = { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }, enabled = !importing, modifier = Modifier.testTag("pet-image-select")) { Text(if (importing) "正在读取…" else "选择图片") }
        if (settings.customImage.isNotBlank()) TextButton(onClick = {
            val old = preferences.value.customImage
            preferences.update { it.copy(customImage = "") }; store.delete(old)
        }, modifier = Modifier.testTag("pet-image-reset")) { Text("恢复内置形象") }
    }
    if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
    if (draft.isNotBlank()) AlertDialog(onDismissRequest = { store.delete(draft); draft = "" }, title = { Text("预览桌宠形象") }, text = { PetImagePreview(store, draft) }, confirmButton = {
        TextButton(onClick = {
            if (store.file(draft) == null) { error = "预览图片已失效，请重新选择。"; draft = ""; return@TextButton }
            val old = preferences.value.customImage
            preferences.update { it.copy(customImage = draft) }; draft = ""
            if (old.isNotBlank() && old != preferences.value.customImage) store.delete(old)
        }, modifier = Modifier.testTag("pet-image-apply")) { Text("应用") }
    }, dismissButton = { TextButton(onClick = { store.delete(draft); draft = "" }) { Text("取消") } })
}
