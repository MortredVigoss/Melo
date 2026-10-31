package com.melo.android.pet

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.graphics.drawable.AnimatedImageDrawable
import android.graphics.drawable.BitmapDrawable
import android.net.Uri
import java.io.File
import java.io.InputStream
import java.nio.ByteBuffer
import java.util.UUID
import kotlin.math.roundToInt

/** Bounded local copies. Picker URI grants, original photos and portable state are never retained. */
class PetImageStore(context: Context) {
    private val resolver = context.applicationContext.contentResolver
    private val directory = File(context.applicationContext.filesDir, "pet-images")
    fun file(id: String): File? = if (ID.matches(id)) File(directory, id).takeIf { it.isFile } else null
    fun delete(id: String) { if (ID.matches(id)) File(directory, id).delete() }
    fun prune(keep: Set<String>, now: Long = System.currentTimeMillis()) {
        directory.listFiles()?.filter { ID.matches(it.name) && it.name !in keep && now - it.lastModified() > 86_400_000L }?.forEach { it.delete() }
    }
    fun load(id: String): Bitmap? = file(id)?.let { BitmapFactory.decodeFile(it.path) }
    fun importImage(uri: Uri): String {
        require(uri.scheme == "content") { "请使用系统图片选择器。" }
        return (resolver.openInputStream(uri) ?: error("无法读取这张图片。" )).use(::importImage)
    }
    fun importImage(input: InputStream): String {
        val bytes = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            total += n
            require(total <= MAX_BYTES) { "图片超过16MiB，请先缩小图片。" }
            bytes.write(buffer, 0, n)
        }
        val source = ImageDecoder.createSource(ByteBuffer.wrap(bytes.toByteArray()))
        val decoded = try {
            ImageDecoder.decodeDrawable(source) { decoder, info, _ ->
                require(info.mimeType in setOf("image/png", "image/jpeg", "image/webp")) { "仅支持静态 PNG、JPG、WebP。" }
                val size = info.size
                require(size.width > 0 && size.height > 0 && size.width.toLong() * size.height <= MAX_PIXELS) { "图片尺寸超过40MP，请先缩小图片。" }
                val factor = minOf(1.0, MAX_EDGE.toDouble() / maxOf(size.width, size.height))
                decoder.setTargetSize((size.width * factor).roundToInt().coerceAtLeast(1), (size.height * factor).roundToInt().coerceAtLeast(1))
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            }
        } catch (error: IllegalArgumentException) { throw error }
        catch (_: Exception) { throw IllegalArgumentException("无法解码这张图片，请选择有效的 PNG、JPG 或 WebP。") }
        require(decoded !is AnimatedImageDrawable && decoded is BitmapDrawable) { "本版仅支持静态图片。" }
        val bitmap = decoded.bitmap
        try {
            if (bitmap.hasAlpha()) {
                val row = IntArray(bitmap.width)
                var visible = false
                for (y in 0 until bitmap.height) {
                    bitmap.getPixels(row, 0, bitmap.width, 0, y, bitmap.width, 1)
                    if (row.any { it ushr 24 != 0 }) { visible = true; break }
                }
                require(visible) { "图片完全透明，无法显示为桌宠。" }
            }
            directory.mkdirs()
            val id = UUID.randomUUID().toString() + ".png"
            val target = File(directory, id)
            try { target.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) { "无法保存图片。" } } }
            catch (error: Exception) { target.delete(); throw error }
            return id
        } finally { bitmap.recycle() }
    }
    companion object {
        const val MAX_BYTES = 16 * 1024 * 1024
        const val MAX_PIXELS = 40_000_000L
        const val MAX_EDGE = 1024
        private val ID = Regex("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\\.png")
    }
}
