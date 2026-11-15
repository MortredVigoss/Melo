package com.melo.android.device

/**
 * One exported accessibility node, in the order the screen was walked. [id] is the number of its
 * `node_id` ("n12" is 12); [parent] is the position in the same list of the nearest exported ancestor.
 * [bounds] are left, top, right, bottom in image pixels.
 */
data class OutlineNode(
    val id: Int, val parent: Int? = null, val text: String = "", val description: String = "", val viewId: String = "", val className: String = "",
    val bounds: List<Int> = listOf(0, 0, 0, 0), val clickable: Boolean = false, val editable: Boolean = false, val scrollable: Boolean = false,
    val enabled: Boolean = true, val focused: Boolean = false, val checkable: Boolean = false, val checked: Boolean = false, val selected: Boolean = false,
    val sensitive: Boolean = false, val submit: Boolean = false,
    /** Which ways a list says it can move now: "down", "up/down", "left/right"…; empty when it does not say. */
    val scrolls: String = "",
    /** null means an older/unknown observation; empty means no offered supported action. */
    val actions: List<String>? = null,
)

/** [marks]: the number and box of every element that has a line of its own, for the numbers drawn on a screenshot. */
class ScreenOutlineResult(val text: String, val keys: Set<String>, val shown: Int, val omitted: Int, val marks: List<Pair<Int, List<Int>>> = emptyList())

/**
 * What the model reads of a screen: one line per element, not one JSON object per node.
 *
 *   [3] button "返回"
 *   [4] input "搜索" value="瑞幸" focused submit
 *   list [6] scrolls down
 *     [7] item "瑞幸咖啡(科技园店)" "4.6分" "320m"
 *       [9] button "路线"
 *     +[12] item "星巴克" "1.2km"
 *
 * A control that can be tapped takes the texts of the plain nodes inside it, as a screen reader reads
 * a row; those nodes get no line of their own. Every quoted string is the exact text or description of
 * one node unless it ends in "…", so it can be given back as completion evidence. `!` marks a control
 * the host confirms with the user before tapping, `+` one that was not on the previous screen, and
 * `@x,y` is the centre and `box=left,top,right,bottom` the extent of an element in image pixels.
 */
object ScreenOutline {
    const val LABEL_CHARS = 80
    const val BUDGET_CHARS = 6000
    private const val LINE_STRINGS = 8
    private const val MAX_DEPTH = 6

    private fun passive(node: OutlineNode) = !node.clickable && !node.editable && !node.scrollable
    private fun quote(value: String): String {
        val flat = value.replace(Regex("\\s+"), " ").trim()
        return "\"" + (if (flat.length > LABEL_CHARS) flat.take(LABEL_CHARS) + "…" else flat) + "\""
    }
    private fun role(node: OutlineNode): String {
        val kind = node.className.substringAfterLast('.')
        return when {
            node.editable -> "input"
            node.checkable -> when { "Switch" in kind -> "switch"; "CheckBox" in kind -> "checkbox"; "Radio" in kind -> "radio"; else -> "toggle" }
            node.scrollable -> "list"
            node.clickable -> when { "Button" in kind -> "button"; "Tab" in kind -> "tab"; kind.startsWith("Image") -> "image"; else -> "item" }
            kind.startsWith("Image") -> "image"
            else -> ""
        }
    }

    fun render(nodes: List<OutlineNode>, previousKeys: Set<String>? = null, budget: Int = BUDGET_CHARS, places: Boolean = false): ScreenOutlineResult {
        val children = List(nodes.size) { mutableListOf<Int>() }
        val roots = mutableListOf<Int>()
        nodes.forEachIndexed { index, node -> if (node.parent != null && node.parent in 0 until index) children[node.parent] += index else roots += index }
        // A tappable control reads as one unit together with the plain nodes inside it.
        val absorbed = BooleanArray(nodes.size)
        val inside = List(nodes.size) { mutableListOf<OutlineNode>() }
        fun absorb(host: Int, at: Int) {
            for (child in children[at]) if (passive(nodes[child])) { absorbed[child] = true; inside[host] += nodes[child]; absorb(host, child) }
        }
        nodes.forEachIndexed { index, node -> if (node.clickable && !node.editable && !node.scrollable && !absorbed[index]) absorb(index, index) }

        class Line(val text: String, val control: Boolean, val key: String, val mark: Pair<Int, List<Int>>?)
        val lines = mutableListOf<Line>()
        fun emit(index: Int, depth: Int) {
            val node = nodes[index]
            val strings = mutableListOf<String>()
            fun add(value: String) {
                val flat = value.replace(Regex("\\s+"), " ").trim()
                // A row's own description usually repeats the texts inside it.
                if (flat.isNotEmpty() && strings.size < LINE_STRINGS && strings.none { it == flat || flat.length >= 3 && flat in it }) strings += flat
            }
            if (!node.editable) add(node.text)
            add(node.description)
            for (part in inside[index]) { add(part.text); add(part.description) }
            // An unlabeled tappable box around other controls is layout, not a target.
            val wrapper = strings.isEmpty() && node.clickable && !node.editable && !node.scrollable && children[index].any { !absorbed[it] }
            val printed = !absorbed[index] && !wrapper
            if (printed) {
                val kind = role(node)
                val state = inside[index].firstOrNull { it.checkable } ?: node
                val parts = mutableListOf<String>()
                if (node.scrollable) parts += "list [${node.id}] scrolls" + (if (node.scrolls.isEmpty()) "" else " " + node.scrolls) else parts += "[${node.id}]" + if (kind.isEmpty()) "" else " $kind"
                parts += strings.map(::quote)
                if (node.editable) parts += if (node.text.isBlank()) "empty" else "value=" + quote(node.text)
                if (strings.isEmpty() && !node.editable && !node.scrollable) {
                    val tail = node.viewId.substringAfterLast('/').substringAfterLast(':')
                    parts += if (tail.isNotBlank()) "#$tail" else "(no label)"
                }
                // Where an element is, in image pixels: its box when asked, else the centre of a control nothing else names.
                if (places) parts += "box=" + node.bounds.joinToString(",")
                else if (strings.isEmpty() && node.clickable && !node.editable && !node.scrollable) parts += "@${(node.bounds[0] + node.bounds[2]) / 2},${(node.bounds[1] + node.bounds[3]) / 2}"
                if (state.checkable) parts += if (state.checked) "checked" else "unchecked"
                if (node.selected) parts += "selected"
                if (node.focused) parts += "focused"
                if (node.submit) parts += "submit"
                node.actions?.takeIf { node.editable || it.isNotEmpty() }?.let { parts += "actions=" + if (it.isEmpty()) "none" else it.joinToString(",") }
                if (!node.enabled) parts += "disabled"
                val key = kind + "|" + strings.firstOrNull().orEmpty() + "|" + node.viewId.substringAfterLast('/')
                val fresh = previousKeys != null && key !in previousKeys
                lines += Line("  ".repeat(depth.coerceAtMost(MAX_DEPTH)) + (if (fresh) "+" else "") + (if (node.sensitive) "!" else "") + parts.joinToString(" "),
                    node.clickable || node.editable || node.scrollable, key, if (node.scrollable) null else node.id to node.bounds)
            }
            for (child in children[index]) emit(child, if (printed) depth + 1 else depth)
        }
        for (root in roots) emit(root, 0)

        val keys = lines.map { it.key }.toSet()
        // A screen that is mostly new is another page: marking every line says nothing.
        val marked = previousKeys != null && lines.isNotEmpty() && lines.count { it.key !in previousKeys } * 10 <= lines.size * 6
        val out = StringBuilder()
        var used = 0; var shown = 0; var omittedText = 0; var omittedControls = 0
        val marks = mutableListOf<Pair<Int, List<Int>>>()
        for (line in lines) {
            val text = if (marked) line.text else line.text.replaceFirst(Regex("^(\\s*)\\+"), "$1")
            val fits = used + text.length + 1 <= budget || line.control && used + text.length + 1 <= budget * 3 / 2
            if (fits) { out.append(text).append('\n'); used += text.length + 1; shown++; line.mark?.let(marks::add) }
            else if (line.control) omittedControls++ else omittedText++
        }
        if (lines.isEmpty()) out.append("(no readable elements; the screen may be drawn without accessibility data)\n")
        if (omittedText + omittedControls > 0) out.append("… not shown: $omittedText text lines, $omittedControls controls. Scroll to bring them up.\n")
        return ScreenOutlineResult(out.toString().trimEnd('\n'), keys, shown, omittedText + omittedControls, marks)
    }
}
