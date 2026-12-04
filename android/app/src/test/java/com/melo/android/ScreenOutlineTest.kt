package com.melo.android

import com.melo.android.device.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ScreenOutlineTest {
    private fun lines(nodes: List<OutlineNode>, previous: Set<String>? = null, budget: Int = ScreenOutline.BUDGET_CHARS) = ScreenOutline.render(nodes, previous, budget).text.lines()

    @Test fun aTappableRowReadsAsOneLineWithTheTextsInsideIt() {
        val out = lines(listOf(
            OutlineNode(1, null, className = "android.view.ViewGroup", clickable = true),
            OutlineNode(2, 0, text = "瑞幸咖啡(科技园店)"), OutlineNode(3, 0, text = "4.6分"), OutlineNode(4, 0, text = "320m"),
            OutlineNode(5, 0, text = "路线", className = "android.widget.Button", clickable = true),
        ))
        assertEquals(listOf("[1] item \"瑞幸咖啡(科技园店)\" \"4.6分\" \"320m\"", "  [5] button \"路线\""), out)
    }
    @Test fun everyQuotedStringIsOneNodesExactTextSoItCanBeGivenBackAsEvidence() {
        val nodes = listOf(OutlineNode(1, null, clickable = true), OutlineNode(2, 0, text = "Navigation active"), OutlineNode(3, 0, text = "12 min"))
        val quoted = Regex("\"([^\"]*)\"").findAll(ScreenOutline.render(nodes).text).map { it.groupValues[1] }.toList()
        assertEquals(listOf("Navigation active", "12 min"), quoted)
        assertTrue(quoted.all { text -> nodes.any { it.text == text } })
    }
    @Test fun aRowsOwnDescriptionIsNotRepeatedByTheTextsItSummarises() {
        val out = lines(listOf(OutlineNode(1, null, description = "Wi-Fi, Connected", clickable = true), OutlineNode(2, 0, text = "Wi-Fi"), OutlineNode(3, 0, text = "Connected")))
        assertEquals(listOf("[1] item \"Wi-Fi, Connected\""), out)
    }
    @Test fun aSwitchInsideARowGivesTheRowItsState() {
        val out = lines(listOf(OutlineNode(1, null, clickable = true), OutlineNode(2, 0, text = "Bluetooth"),
            OutlineNode(3, 0, className = "android.widget.Switch", checkable = true, checked = true)))
        assertEquals(listOf("[1] item \"Bluetooth\" checked"), out)
        val off = lines(listOf(OutlineNode(1, null, text = "Dark mode", className = "android.widget.CheckBox", clickable = true, checkable = true)))
        assertEquals(listOf("[1] checkbox \"Dark mode\" unchecked"), off)
    }
    @Test fun aListIsAHeadingAndItsRowsAreIndentedUnderIt() {
        val out = lines(listOf(OutlineNode(1, null, text = "返回", className = "android.widget.ImageButton", clickable = true),
            OutlineNode(2, null, className = "androidx.recyclerview.widget.RecyclerView", scrollable = true),
            OutlineNode(3, 1, text = "First", clickable = true), OutlineNode(4, 1, text = "Second", clickable = true),
            OutlineNode(5, null, text = "Footer")))
        assertEquals(listOf("[1] button \"返回\"", "list [2] scrolls", "  [3] item \"First\"", "  [4] item \"Second\"", "[5] \"Footer\""), out)
    }
    @Test fun anInputShowsItsNameItsValueAndWhetherItCanSubmit() {
        val out = lines(listOf(OutlineNode(1, null, text = "瑞幸", description = "搜索", className = "android.widget.EditText", editable = true, focused = true, submit = true),
            OutlineNode(2, null, description = "Email", className = "android.widget.EditText", editable = true)))
        assertEquals(listOf("[1] input \"搜索\" value=\"瑞幸\" focused submit", "[2] input \"Email\" empty"), out)
    }
    @Test fun inputCapabilitiesDistinguishWholeTextInputUnsupportedAndUnknown() {
        val nodes = listOf(
            OutlineNode(1, description = "Query", editable = true, actions = listOf("focus", "set_text", "submit")),
            OutlineNode(2, text = "Existing", description = "Inspectable", editable = true, actions = emptyList()),
            OutlineNode(3, description = "Legacy", editable = true),
        )
        assertEquals(listOf("[1] input \"Query\" empty actions=focus,set_text,submit", "[2] input \"Inspectable\" value=\"Existing\" actions=none", "[3] input \"Legacy\" empty"), lines(nodes))
        assertEquals(listOf("Query", "Inspectable", "Existing", "Legacy"), Regex("\"([^\"]*)\"").findAll(ScreenOutline.render(nodes).text).map { it.groupValues[1] }.toList())
        val model = DeviceModelText.render(buildJsonObject { put("ok", true); put("screen_id", "s"); put("outline", ScreenOutline.render(nodes).text) })
        assertTrue(model.contains("actions=focus,set_text,submit")); assertTrue(model.contains("actions=none"))
    }
    @Test fun anUnlabeledBoxAroundOtherControlsIsNotATarget() {
        val out = lines(listOf(OutlineNode(1, null, clickable = true), OutlineNode(2, 0, text = "Open", className = "android.widget.Button", clickable = true)))
        assertEquals(listOf("[2] button \"Open\""), out)
    }
    @Test fun aControlWithoutAnyTextIsNamedByItsIdAndPlace() {
        val out = lines(listOf(OutlineNode(1, null, viewId = "fixture.app:id/btn_more", className = "android.widget.ImageButton", bounds = listOf(900, 100, 1000, 200), clickable = true)))
        assertEquals(listOf("[1] button #btn_more @950,150"), out)
    }
    @Test fun askedForPlacesEveryElementCarriesItsBox() {
        val nodes = listOf(OutlineNode(1, null, text = "Volume", bounds = listOf(40, 300, 960, 360), clickable = true), OutlineNode(2, null, text = "Caption", bounds = listOf(40, 400, 500, 440)))
        assertEquals(listOf("[1] item \"Volume\" box=40,300,960,360", "[2] \"Caption\" box=40,400,500,440"), ScreenOutline.render(nodes, places = true).text.lines())
        assertEquals(listOf("[1] item \"Volume\"", "[2] \"Caption\""), ScreenOutline.render(nodes).text.lines())
    }
    @Test fun whatIsNewSinceThePreviousScreenIsMarkedAndAWhollyNewPageIsNot() {
        val before = ScreenOutline.render(listOf(OutlineNode(1, null, text = "A", clickable = true), OutlineNode(2, null, text = "B", clickable = true), OutlineNode(3, null, text = "C", clickable = true)))
        val scrolled = lines(listOf(OutlineNode(1, null, text = "B", clickable = true), OutlineNode(2, null, text = "C", clickable = true), OutlineNode(3, null, text = "D", clickable = true)), before.keys)
        assertEquals(listOf("[1] item \"B\"", "[2] item \"C\"", "+[3] item \"D\""), scrolled)
        val other = lines(listOf(OutlineNode(1, null, text = "X", clickable = true), OutlineNode(2, null, text = "Y", clickable = true)), before.keys)
        assertTrue(other.none { it.startsWith("+") })
    }
    @Test fun aControlTheHostConfirmsIsMarkedAndALongTextIsCutVisibly() {
        val out = lines(listOf(OutlineNode(1, null, text = "发送", className = "android.widget.Button", clickable = true, sensitive = true), OutlineNode(2, null, text = "x".repeat(200))))
        assertEquals("![1] button \"发送\"", out[0])
        assertTrue(out[1].endsWith("…\"")); assertTrue(out[1].length < 100)
    }
    @Test fun overTheBudgetControlsAreKeptLongerThanPlainTextAndTheRestIsCounted() {
        val nodes = (1..200).map { OutlineNode(it, null, text = "Paragraph number $it of the article body") } + OutlineNode(201, null, text = "Next", className = "android.widget.Button", clickable = true)
        val result = ScreenOutline.render(nodes, budget = 600)
        assertTrue(result.text.contains("[201] button \"Next\""))
        assertTrue(result.omitted > 150); assertTrue(result.text.lines().last().startsWith("… not shown: ${result.omitted} text lines, 0 controls"))
        assertTrue(result.text.length < 1100)
    }
    @Test fun anEmptyScreenSaysSo() { assertTrue(ScreenOutline.render(emptyList()).text.startsWith("(no readable elements")) }

    @Test fun aResultWithAScreenIsAReceiptLineThenTheOutlineAndTheNodeListStaysNative() {
        val data = buildJsonObject {
            put("ok", true); put("action", "tap"); put("screen_id", "s-1"); put("package_name", "fixture.app"); put("stable", true); put("screenshot_available", false)
            put("goal", "a long user request"); put("run_id", "run"); put("coordinate_space", "pixels")
            put("nodes", buildJsonArray { add(buildJsonObject { put("node_id", "n1"); put("text", "Start") }) }); put("outline", "[1] button \"Start\"")
            put("media_playback", buildJsonObject { put("state", "unknown") })
            put("applied_effects", buildJsonArray {
                add(buildJsonObject { put("action", "open_app"); put("target_package", "fixture.app") })
                add(buildJsonObject { put("action", "type_text"); put("input", "query"); put("target", buildJsonObject { put("description", "Search") }) })
            })
        }
        val text = DeviceModelText.render(data)
        val receipt = DeviceModelText.receipt(text)!!
        assertEquals(setOf("ok", "action", "screen_id", "package_name"), receipt.keys)
        assertEquals(listOf("Effects applied so far in this task: open_app fixture.app; type_text \"query\" on \"Search\"", "Screen:", "[1] button \"Start\""), text.lines().drop(1))
        assertFalse(text.contains("node_id")); assertFalse(text.contains("a long user request"))
    }
    @Test fun aResultWithoutAScreenStaysItsJson() {
        val error = DeviceToolResult.error("missing", "app_not_found").data
        assertEquals(error.toString(), DeviceModelText.render(error))
        assertEquals(error, DeviceModelText.receipt(error.toString()))
    }
}
