package com.melo.android.pet

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts

/** User-gesture permission/FGS handoff only. The pet bubble is the recording UI. */
class PetVoiceActivity : ComponentActivity() {
    private var started = false
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) begin() else {
            PetOverlayService.voiceNotice("需要麦克风权限：到 Melo → 系统 → 桌宠 授权。")
            finish()
        }
    }
    companion object {
        fun open(context: Context) = context.startActivity(Intent(context, PetVoiceActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NO_ANIMATION))
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND)
        window.addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
        window.attributes = window.attributes.apply { gravity = Gravity.TOP or Gravity.START; x = 0; y = 0; width = 1; height = 1; dimAmount = 0f }
        if (savedInstanceState != null) { started = true; finish() }
    }
    override fun onResume() {
        super.onResume()
        if (started) return
        started = true
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            // Execute while this user-started Activity is resumed, before leaving
            // the microphone FGS to continue with its visible pet recording bubble.
            window.decorView.post { if (!isFinishing) begin() }
        } else permission.launch(Manifest.permission.RECORD_AUDIO)
    }
    private fun begin() { PetOverlayService.beginRecording(); finish() }
}
