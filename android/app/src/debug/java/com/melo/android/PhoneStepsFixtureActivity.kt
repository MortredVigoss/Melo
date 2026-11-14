package com.melo.android

import android.app.Activity
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.*

/**
 * Local runtime fixture for the phone steps of 2026-11-14, excluded from the delivered Release APK:
 * a search field, a button that answers a long press, a row with a switch, a verification-code field,
 * and a list of sixty rows of which only a few fit on the screen.
 */
class PhoneStepsFixtureActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN or android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(30, 100, 30, 30) }
        val status = TextView(this).apply { text = "Status idle"; textSize = 20f }
        val search = EditText(this).apply {
            hint = "Search rows"; contentDescription = "Search rows"; setSingleLine(true)
            imeOptions = android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH
            setImeActionLabel("Search", android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH)
            setOnEditorActionListener { view, action, _ -> if (action == android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH) { status.text = "Searched ${view.text}"; true } else false }
        }
        val hold = Button(this).apply {
            text = "Hold me"; isAllCaps = false
            setOnClickListener { status.text = "Tapped" }; setOnLongClickListener { status.text = "Held"; true }
        }
        val toggle = Switch(this).apply { isClickable = false; isFocusable = false }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; isClickable = true; setPadding(0, 20, 0, 20)
            addView(TextView(context).apply { text = "Night mode"; textSize = 18f }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            addView(toggle)
            setOnClickListener { toggle.isChecked = !toggle.isChecked }
        }
        val code = EditText(this).apply { hint = "Verification code"; contentDescription = "Verification code"; setSingleLine(true) }
        val list = ListView(this).apply {
            id = View.generateViewId()
            adapter = ArrayAdapter(context, android.R.layout.simple_list_item_1, (1..60).map { "Row $it" })
            setOnItemClickListener { _, _, position, _ -> status.text = "Opened Row ${position + 1}" }
        }
        val idle = Button(this).apply { text = "Does nothing"; isAllCaps = false; setOnClickListener { } }
        val send = Button(this).apply { text = "Send now"; isAllCaps = false; setOnClickListener { status.text = "Sent" } }
        val pair = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; addView(idle); addView(send) }
        val card = TextView(this).apply { text = "Card 4111 1111 1111 1111"; textSize = 14f }
        column.addView(status); column.addView(search); column.addView(hold); column.addView(row); column.addView(code); column.addView(pair); column.addView(card)
        column.addView(list, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(column)
    }
}
