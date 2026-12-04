package tv.danmaku.bili;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Emulator-only link receiver. It does not search, network or play media. */
public class MediaLinkActivity extends Activity {
    @Override public void onCreate(Bundle state) { super.onCreate(state); render(); }
    @Override public void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); render(); }
    private void render() {
        LinearLayout view = new LinearLayout(this);
        view.setOrientation(LinearLayout.VERTICAL); view.setPadding(24, 120, 24, 24);
        TextView title = new TextView(this); title.setText("Fixture media content"); title.setTextSize(24);
        TextView link = new TextView(this); link.setText(String.valueOf(getIntent().getData()));
        view.addView(title); view.addView(link); setContentView(view);
    }
}
