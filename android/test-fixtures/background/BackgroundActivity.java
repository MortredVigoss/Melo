package com.melo.test.background;

import android.app.Activity;
import android.os.Bundle;
import android.view.MotionEvent;
import android.view.View;
import android.widget.*;

/** Public fixed test data only; no accounts, storage or network permissions. Installed on an owned emulator only. */
public class BackgroundActivity extends Activity {
    private TextView counter;
    private int count = 0;
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout root = new LinearLayout(this); root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(24, 24, 24, 24); root.setBackgroundColor(android.graphics.Color.WHITE);
        count = state == null ? 0 : state.getInt("counter", 0);
        counter = new TextView(this); counter.setText("Counter " + count); counter.setTextSize(24);
        root.addView(counter);
        Button increment = new Button(this); increment.setText("Increment"); increment.setAllCaps(false);
        increment.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View view) { count++; counter.setText("Counter " + count); }
        }); root.addView(increment);
        EditText input = new EditText(this); input.setId(1); input.setHint("Probe input"); input.setSingleLine(true);
        input.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override public boolean onEditorAction(TextView view, int action, android.view.KeyEvent event) {
                counter.setText("Submitted " + view.getText().length()); return true;
            }
        }); root.addView(input);
        final TextView attempts = new TextView(this); attempts.setText("Unsupported input attempts 0"); root.addView(attempts);
        EditText inspectable = new EditText(this) {
            private int unexpected = 0;
            @Override public void onInitializeAccessibilityNodeInfo(android.view.accessibility.AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(info);
                info.removeAction(android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_TEXT);
            }
            @Override public boolean performAccessibilityAction(int action, Bundle arguments) {
                if (action == android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT || action == android.view.accessibility.AccessibilityNodeInfo.ACTION_FOCUS) {
                    attempts.setText("Unsupported input attempts " + (++unexpected));
                }
                return super.performAccessibilityAction(action, arguments);
            }
        };
        inspectable.setSingleLine(true); inspectable.setContentDescription("Inspectable field"); inspectable.setText("Original field value"); root.addView(inspectable);
        // This view has no ACTION_CLICK: a real injected gesture must reach this display for the counter to change.
        View gesture = new View(this); gesture.setContentDescription("Gesture target"); gesture.setBackgroundColor(android.graphics.Color.CYAN);
        gesture.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View view, MotionEvent event) {
                if (event.getAction() == MotionEvent.ACTION_UP) { count++; counter.setText("Counter " + count); }
                return true;
            }
        });
        root.addView(gesture, new LinearLayout.LayoutParams(-1, 120));
        ScrollView scroll = new ScrollView(this); scroll.setContentDescription("Test list");
        LinearLayout rows = new LinearLayout(this); rows.setOrientation(LinearLayout.VERTICAL);
        for (int i = 0; i < 30; i++) { TextView row = new TextView(this); row.setText("List row " + i); row.setTextSize(20); row.setPadding(0, 12, 0, 12); rows.addView(row); }
        scroll.addView(rows); root.addView(scroll, new LinearLayout.LayoutParams(-1, 400));
        setContentView(root);
    }
    @Override public void onBackPressed() { counter.setText("Back observed"); }
    @Override public void onSaveInstanceState(Bundle state) { state.putInt("counter", count); super.onSaveInstanceState(state); }
}
