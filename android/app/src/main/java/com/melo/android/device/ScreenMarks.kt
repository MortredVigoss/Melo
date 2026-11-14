package com.melo.android.device

import android.graphics.*

/**
 * The numbers of the listed elements drawn on a screenshot (as dsh-Go's ScreenShooter marks its images):
 * a blue frame around each element and its number in a label at the top left, so that a model that looks
 * at the image can name the element by number instead of guessing coordinates. Secret fields are
 * covered. Boxes are in image pixels.
 */
object ScreenMarks {
    private val frame = Color.rgb(30, 110, 230)
    private val label = Color.rgb(12, 45, 110)

    fun draw(image: Bitmap, marks: List<Pair<Int, List<Int>>>, secrets: List<List<Int>>, density: Float) {
        val canvas = Canvas(image)
        val cover = Paint().apply { color = Color.rgb(150, 150, 150); style = Paint.Style.FILL }
        for (box in secrets) if (box.size == 4) canvas.drawRect(box[0].toFloat(), box[1].toFloat(), box[2].toFloat(), box[3].toFloat(), cover)
        val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = frame; style = Paint.Style.STROKE; strokeWidth = 2f * density }
        val tag = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = label; style = Paint.Style.FILL }
        val digits = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.WHITE; textSize = 11f * density; typeface = Typeface.DEFAULT_BOLD }
        val pad = 2f * density
        for ((number, box) in marks) {
            if (box.size != 4 || box[2] <= box[0] || box[3] <= box[1]) continue
            val left = box[0].toFloat().coerceIn(0f, image.width - 1f); val top = box[1].toFloat().coerceIn(0f, image.height - 1f)
            canvas.drawRect(left, top, box[2].toFloat().coerceAtMost(image.width.toFloat()), box[3].toFloat().coerceAtMost(image.height.toFloat()), stroke)
            val text = number.toString()
            val width = digits.measureText(text) + pad * 2; val height = digits.textSize + pad * 2
            val x = left.coerceAtMost(image.width - width); val y = top.coerceAtMost(image.height - height)
            canvas.drawRoundRect(x, y, x + width, y + height, pad, pad, tag)
            canvas.drawText(text, x + pad, y + pad - digits.ascent() * 0.92f, digits)
        }
    }
}
