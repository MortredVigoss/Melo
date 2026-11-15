package com.melo.android.pet

/** Rendering is independent from voice/task state; a custom image always remains a static image. */
object PetRenderPolicy {
    fun key(settings: PetSettings): String = when {
        settings.customImage.isNotBlank() -> "image:${settings.customImage}"
        settings.staticDisplay -> "static:${settings.skin}"
        else -> "animated:${settings.skin}"
    }
    fun imageWidth(settings: PetSettings, idleWidth: Int, stageWidth: Int): Float =
        if (settings.customImage.isBlank() && settings.staticDisplay) settings.sizeDp.toFloat() * idleWidth / stageWidth.coerceAtLeast(1)
        else settings.imageSizeDp.toFloat()
}
