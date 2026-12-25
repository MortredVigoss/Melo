package com.melo.android.pet

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Point
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.ImageView
import com.melo.android.MainActivity
import com.melo.android.MeloApplication
import com.melo.android.OngoingNotice
import com.melo.android.R
import com.melo.android.data.MeloJson
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.Locale
import kotlin.math.roundToInt

/** Everything an instrumentation test (or the settings page) can observe about the floating pet. */
data class PetOverlayState(
    val attached: Boolean = false, val skin: String = "", val clip: String = "", val mode: PetMode = PetMode.IDLE, val token: Int = 0,
    val playing: Boolean = false, val videoWidth: Int = 0, val videoHeight: Int = 0, val bubble: String = "", val menu: Boolean = false,
    val viewportWidth: Int = 0, val viewportHeight: Int = 0,
    val window: Rect = Rect(), val body: Rect = Rect(), val transcript: String = "", val reply: String = "", val error: String = "", val microphone: Boolean = false,
    val staticDisplay: Boolean = false, val playerAllocated: Boolean = false,
)

/**
 * Foreground service that keeps 金冬天 (or 大肥鱼) floating over other apps.
 * The pet window is only as large as the opaque part of the current clip; a
 * second window carries the speech bubble and a third the long-press menu, so
 * the rest of the screen keeps receiving touches. Playback is a transparent
 * WebView showing the packaged VP9+alpha WebM clips.
 */
class PetOverlayService : Service() {
    companion object {
        const val ACTION_START = "com.melo.android.pet.START"
        const val ACTION_STOP = "com.melo.android.pet.STOP"
        const val NOTIFICATION_ID = 1301
        private const val UTTERANCE = "pet-reply"
        private const val TAG = "MeloPet"
        private const val PLAYER_URL = "https://appassets.androidplatform.net/assets/pet/player.html"
        val state = kotlinx.coroutines.flow.MutableStateFlow(PetOverlayState())
        /** Replaces the system recognizer (instrumentation on emulators without one). */
        @Volatile var speechInputFactory: ((Context) -> PetSpeechInput)? = null
        private var instance: PetOverlayService? = null
        fun taskActive() = instance?.isTaskActive() == true
        /** Whether the pet itself is waiting for the reply of [chatId], and will say it in its bubble. */
        fun answers(chatId: String) = instance?.let { it.conversation?.isActive == true && it.preferences.value.chatId == chatId } == true
        fun beginRecording(): Boolean = instance?.recordVoice() == true
        fun voiceNotice(message: String) { instance?.bubble(message, 5000) }
        fun startVoice(): String? = instance?.startVoiceSession()
        fun voicePartial(id: String, text: String) { instance?.let { if (it.voiceSession.accepts(id)) it.bubble(text, 0) } }
        fun submitVoice(id: String, text: String): Boolean {
            val service = instance ?: return false
            if (service.isTaskActive() || !service.voiceSession.finish(id)) return false
            service.ensureForeground(false); service.ask(text); return true
        }
        fun cancelVoice(id: String) { instance?.let { if (it.voiceSession.cancel(id)) { it.ensureForeground(false); it.play(it.scheduler.idle()); it.hideBubble() } } }
        fun cancelTask() { instance?.cancelCurrentTask() }
        /** Test-only observation of the displayed drawable, excluding changing pixels of the app behind its alpha plane. */
        internal fun staticFrameHash(): String? {
            val service = instance ?: return null
            val view = service.imageView ?: return null
            if (!service.imageMode || view.visibility != View.VISIBLE || view.parent == null) return null
            val bitmap = (view.drawable as? android.graphics.drawable.BitmapDrawable)?.bitmap ?: return null
            val pixels = IntArray(bitmap.width * bitmap.height)
            bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
            val bytes = java.nio.ByteBuffer.allocate(pixels.size * 4 + 8).putInt(bitmap.width).putInt(bitmap.height)
            pixels.forEach(bytes::putInt)
            return java.security.MessageDigest.getInstance("SHA-256").digest(bytes.array()).joinToString("") { "%02x".format(it) }
        }
        fun canDraw(context: Context) = Settings.canDrawOverlays(context)
        fun start(context: Context) { context.startForegroundService(Intent(context, PetOverlayService::class.java).setAction(ACTION_START)) }
        fun stop(context: Context) { context.stopService(Intent(context, PetOverlayService::class.java)) }
    }

    private val handler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val preferences by lazy { (application as MeloApplication).petPreferences }
    private lateinit var catalog: PetCatalog
    private lateinit var skin: PetSkin
    private lateinit var scheduler: PetScheduler
    private lateinit var windowManager: WindowManager
    private var petView: PetView? = null
    private var webView: WebView? = null
    private var imageView: ImageView? = null
    private var imageBitmap: android.graphics.Bitmap? = null
    private var imageMode = false
    private var requestedImage = ""
    private var imageLoad: Job? = null
    private var imageWidth = 0
    private var imageHeight = 0
    private var renderKey = ""
    private var staticSequence = 0
    private var staticClip: PetClip? = null
    private val voiceSession = PetVoiceSession()
    private var voiceInput: PetSpeechInput? = null
    private var recordingId: String? = null
    private var captureReady = false
    private var endingCapture = false
    private var dictation: PetDictation? = null
    private var busyRetries = 0
    private val recognitionTimeout = Runnable { pauseRecording("语音服务没有及时返回，已保留文字。") }
    private val dictationIdleTimeout = Runnable { pauseRecording("长时间没有检测到语音，已保留文字。") }
    private val restartRecognition = Runnable { if (recordingId != null && dictation?.finishing == false && state.value.microphone) startRecognitionSegment() }
    private val safeScreen = Rect()
    private var layoutHeld = false
    private var deferredLayout = false
    private val releaseLayout = Runnable { layoutHeld = false; if (deferredLayout) { deferredLayout = false; layoutFor(currentPlayback) } }
    private var petParams: WindowManager.LayoutParams? = null
    private var bubbleView: TextView? = null
    private var bubbleParams: WindowManager.LayoutParams? = null
    private var menuView: LinearLayout? = null
    private val screen = Point()
    private var scale = 1f
    private var anchor = Point()
    private var bodyBox = PetBox(0, 0, 1, 1)
    private var playerReady = false
    private var currentPlayback: PetPlayback? = null
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var ttsLanguage: String? = null
    private var conversation: Job? = null
    private var bubbleTimeout: Runnable? = null
    private var preferenceWatcher: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        OngoingNotice.channel(this, OngoingNotice.PET, "pet", "Melo 桌宠", "桌宠常驻时的通知")
        ensureForeground(microphone = false)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> { preferences.update { it.copy(enabled = false) }; stopSelf(); return START_NOT_STICKY }
        }
        if (!preferences.value.enabled || !canDraw(this)) { stopSelf(); return START_NOT_STICKY }
        if (petView == null) runCatching { attach() }.onFailure { failure -> setState { it.copy(error = failure.message ?: failure.toString()) }; stopSelf(); return START_NOT_STICKY }
        return START_STICKY
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        releaseVoiceInput(); voiceSession.clear(); handler.removeCallbacks(releaseLayout); imageLoad?.cancel()
        if (isTaskActive()) (application as MeloApplication).engine.cancel(preferences.value.chatId)
        preferenceWatcher?.cancel(); conversation?.cancel(); scope.cancel()
        tts?.stop(); tts?.shutdown(); tts = null; ttsReady = false
        hideMenu(); hideBubble()
        petView?.let { runCatching { windowManager.removeView(it) } }
        webView?.let { runCatching { it.loadUrl("about:blank"); it.destroy() } }
        petView = null; webView = null; petParams = null
        imageView?.setImageDrawable(null); imageView = null; imageBitmap = null
        setState { PetOverlayState(error = it.error) }
        super.onDestroy()
    }

    // ----- foreground notification -----
    private fun ensureForeground(microphone: Boolean): Boolean {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val voice = PendingIntent.getActivity(this, 2, Intent(this, PetVoiceActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val stop = PendingIntent.getService(this, 1, Intent(this, PetOverlayService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        val name = if (imageMode && preferences.value.customImage.isNotBlank()) "自定义桌宠" else if (::skin.isInitialized) skin.name else "桌宠"
        val notification = Notification.Builder(this, OngoingNotice.PET).setSmallIcon(R.drawable.ic_melo).setContentTitle("$name 在屏幕上")
            .setContentText(if (microphone) "正在听你说话" else "单击换动作 · 双击说话 · 长按菜单 · 拖动移动").setContentIntent(open).setOngoing(true)
            .addAction(Notification.Action.Builder(null, "语音指令", voice).build())
            .addAction(Notification.Action.Builder(null, "关闭桌宠", stop).build()).build()
        val attempt = runCatching {
            when {
                Build.VERSION.SDK_INT >= 34 -> startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or if (microphone) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
                Build.VERSION.SDK_INT >= 29 -> startForeground(NOTIFICATION_ID, notification, if (microphone) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
                else -> startForeground(NOTIFICATION_ID, notification)
            }
        }
        setState { it.copy(microphone = microphone && attempt.isSuccess, error = if (attempt.isFailure) (if (microphone) "无法启动麦克风服务，请双击重试或检查麦克风权限。" else "无法启动桌宠常驻服务。") else it.error) }
        return attempt.isSuccess
    }

    // ----- window setup -----
    private fun attach() {
        windowManager = getSystemService(WindowManager::class.java)
        catalog = PetCatalog.load(this)
        val saved = preferences.value
        skin = catalog.skin(saved.skin)
        scheduler = PetScheduler(catalog.animationsFor(skin)).apply { autoActions = saved.autoActions; restMinMs = saved.restMinMs; restMaxMs = saved.restMaxMs }
        measureScreen()
        applySize(saved.sizeDp)
        bodyBox = skin.clips[catalog.animationsFor(skin).idle.first()]?.box ?: PetBox(0, 0, catalog.stage.width, catalog.stage.height)
        anchor = if (saved.anchorX < 0 || saved.anchorY < 0) defaultAnchor() else clampAnchor(Point(saved.anchorX, saved.anchorY))
        val view = PetView(this)
        val web = createPlayer()
        view.addView(web, FrameLayout.LayoutParams(stageWidthPx(), stageHeightPx()))
        imageView = ImageView(this).apply { visibility = View.GONE; scaleType = ImageView.ScaleType.FIT_CENTER; contentDescription = "自定义桌宠" }
            .also { view.addView(it, FrameLayout.LayoutParams(1, 1)) }
        val params = WindowManager.LayoutParams(1, 1, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT).apply { gravity = Gravity.TOP or Gravity.START; title = "Melo desktop pet" }
        petView = view; webView = web; petParams = params
        layoutFor(null, add = true)
        web.loadUrl(PLAYER_URL)
        setState { it.copy(attached = true, skin = skin.id, error = "", playerAllocated = true) }
        ensureForeground(microphone = false)
        // Selecting the voice is a blocking call into the TTS service (slow on first use); do it once now, not when a reply arrives.
        tts = TextToSpeech(applicationContext) { status -> ttsReady = status == TextToSpeech.SUCCESS; if (ttsReady) handler.post { applyTtsLanguage() } }.apply {
            setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {}
                override fun onDone(utteranceId: String?) { handler.post { if (scheduler.mode == PetMode.SPEAK) play(scheduler.done()) } }
                @Deprecated("Deprecated in Java") override fun onError(utteranceId: String?) { handler.post { if (scheduler.mode == PetMode.SPEAK) play(scheduler.done()) } }
                override fun onError(utteranceId: String?, errorCode: Int) { onError(utteranceId) }
            })
        }
        preferenceWatcher = scope.launch { preferences.settings.collect { applyPreferences(it) } }
    }

    private fun createPlayer() = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.domStorageEnabled = false
            settings.cacheMode = android.webkit.WebSettings.LOAD_NO_CACHE
            isHorizontalScrollBarEnabled = false; isVerticalScrollBarEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER
            isFocusable = false; isFocusableInTouchMode = false; isClickable = false
            addJavascriptInterface(Bridge(), "PetBridge")
            webChromeClient = android.webkit.WebChromeClient()
            val assets = androidx.webkit.WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", androidx.webkit.WebViewAssetLoader.AssetsPathHandler(this@PetOverlayService)).build()
            webViewClient = object : android.webkit.WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: android.webkit.WebResourceRequest): android.webkit.WebResourceResponse =
                    assets.shouldInterceptRequest(request.url) ?: android.webkit.WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", emptyMap(), java.io.ByteArrayInputStream(ByteArray(0)))
                override fun shouldOverrideUrlLoading(view: WebView, request: android.webkit.WebResourceRequest): Boolean =
                    request.url.scheme != "https" || request.url.host != "appassets.androidplatform.net" || !request.url.path.orEmpty().startsWith("/assets/pet/")
            }
        }

    private fun applyPreferences(settings: PetSettings) {
        if (petView == null) return
        if (!settings.enabled) { stopSelf(); return }
        if (imageMode) { anchor = clampAnchor(anchor); layoutFor(currentPlayback) }
        scheduler.autoActions = settings.autoActions; scheduler.restMinMs = settings.restMinMs; scheduler.restMaxMs = settings.restMaxMs
        var relayout = false
        if (settings.skin != skin.id && catalog.hasSkin(settings.skin)) {
            skin = catalog.skin(settings.skin); bodyBox = skin.clips[catalog.animationsFor(skin).idle.first()]?.box ?: bodyBox
            setState { it.copy(skin = skin.id, staticDisplay = if (settings.staticDisplay && settings.customImage.isBlank()) false else it.staticDisplay) }; ensureForeground(state.value.microphone)
            val next = scheduler.changeAnimations(catalog.animationsFor(skin))
            if (playerReady && !imageMode) play(next)
            relayout = true
        }
        if (settings.sizeDp.toFloat() != currentSizeDp) { applySize(settings.sizeDp); relayout = true }
        val nextKey = PetRenderPolicy.key(settings)
        if (nextKey != renderKey) {
            renderKey = nextKey; staticSequence++; imageLoad?.cancel()
            when {
                settings.customImage.isNotBlank() -> loadImage(settings.customImage)
                settings.staticDisplay -> prepareStaticFrame()
                else -> loadImage("")
            }
        }
        if (relayout) { anchor = clampAnchor(anchor); layoutFor(currentPlayback) }
    }

    private fun restorePlayer() {
        if (webView == null) {
            val web = createPlayer()
            petView?.addView(web, 0, FrameLayout.LayoutParams(stageWidthPx(), stageHeightPx()))
            webView = web; playerReady = false
            web.loadUrl(PLAYER_URL)
            setState { it.copy(playerAllocated = true) }
        }
        webView?.visibility = View.VISIBLE
    }
    private fun destroyPlayer() {
        val web = webView ?: return
        webView = null; playerReady = false
        petView?.removeView(web)
        web.stopLoading(); web.removeJavascriptInterface("PetBridge"); web.loadUrl("about:blank"); web.destroy()
        setState { it.copy(playerAllocated = false) }
    }
    private fun prepareStaticFrame() {
        requestedImage = ""; imageMode = false
        setState { it.copy(staticDisplay = false, playing = false) }
        staticClip = skin.clips[catalog.animationsFor(skin).idle.first()] ?: return
        restorePlayer()
        if (playerReady) requestStaticFrame()
    }
    private fun requestStaticFrame() {
        val clip = staticClip ?: return
        val file = MeloJson.encodeToString(String.serializer(), clip.file)
        webView?.evaluateJavascript("window.petPlayer && petPlayer.freeze($file, $staticSequence)", null)
    }
    private fun receiveStaticFrame(event: kotlinx.serialization.json.JsonObject) {
        if (event["token"]?.jsonPrimitive?.content?.toIntOrNull() != staticSequence || !preferences.value.staticDisplay || preferences.value.customImage.isNotBlank()) return
        val clip = staticClip ?: return
        val encoded = event["png"]?.jsonPrimitive?.content ?: return
        try {
            require(encoded.length <= 1_000_000)
            val bytes = android.util.Base64.decode(encoded, android.util.Base64.NO_WRAP)
            val frame = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: error("静态帧无法解码。")
            var cropped: android.graphics.Bitmap? = null
            try {
                require(frame.width == catalog.stage.width && frame.height == catalog.stage.height)
                cropped = android.graphics.Bitmap.createBitmap(frame, clip.box.x, clip.box.y, clip.box.w, clip.box.h)
            } finally { if (cropped !== frame) frame.recycle() }
            val image = cropped ?: error("静态帧不可用。")
            val old = bodyRect()
            imageBitmap = image; imageWidth = image.width; imageHeight = image.height; imageMode = true
            imageView?.setImageBitmap(image); imageView?.visibility = View.VISIBLE
            destroyPlayer()
            anchor = clampAnchor(Point(old.left, old.top)); layoutFor(currentPlayback)
            setState { it.copy(skin = skin.id, clip = "static", playing = true, staticDisplay = true, videoWidth = image.width, videoHeight = image.height, error = "") }
        } catch (_: Exception) { destroyPlayer(); setState { it.copy(error = "无法生成静态图片，请关闭静态显示后重试。") } }
    }

    private fun loadImage(id: String) {
        val previous = requestedImage
        requestedImage = id; imageLoad?.cancel()
        val store = PetImageStore(this)
        if (id.isBlank()) {
            restorePlayer()
            if (imageMode) {
                val old = bodyRect(); imageMode = false; imageBitmap = null
                imageView?.setImageDrawable(null); imageView?.visibility = View.GONE
                webView?.visibility = View.VISIBLE; playerReady = false
                restorePlayer()
                val box = bodyRect(Point(0, 0)); anchor = clampAnchor(Point(old.left - box.left, old.top - box.top))
                webView?.loadUrl(PLAYER_URL)
                setState { it.copy(skin = skin.id) }; layoutFor(currentPlayback); ensureForeground(state.value.microphone)
            }
            setState { it.copy(staticDisplay = false) }
            if (previous.isNotBlank()) store.delete(previous)
            return
        }
        imageLoad = scope.launch {
            val bitmap = withContext(Dispatchers.IO) { store.load(id) }
            if (preferences.value.customImage != id || petView == null) return@launch
            if (bitmap == null) {
                preferences.update { it.copy(customImage = "") }
                bubble("自定义图片不可用，已恢复内置形象。", 5000)
                return@launch
            }
            val old = bodyRect()
            imageBitmap = bitmap; imageWidth = bitmap.width; imageHeight = bitmap.height; imageMode = true
            destroyPlayer()
            imageView?.setImageBitmap(bitmap); imageView?.visibility = View.VISIBLE
            anchor = clampAnchor(Point(old.left, old.top)); layoutFor(currentPlayback)
            setState { it.copy(skin = "custom", clip = "static", playing = true, staticDisplay = true, videoWidth = bitmap.width, videoHeight = bitmap.height) }
            ensureForeground(state.value.microphone)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (petView == null) return
        val old = Rect(state.value.body)
        val x = (old.left - safeScreen.left).toFloat() / (safeScreen.width() - old.width()).coerceAtLeast(1)
        val y = (old.top - safeScreen.top).toFloat() / (safeScreen.height() - old.height()).coerceAtLeast(1)
        measureScreen(); applySize(preferences.value.sizeDp)
        val box = bodyRect(Point(0, 0))
        anchor = clampAnchor(Point(safeScreen.left + ((safeScreen.width() - box.width()).coerceAtLeast(0) * x.coerceIn(0f, 1f)).roundToInt() - box.left,
            safeScreen.top + ((safeScreen.height() - box.height()).coerceAtLeast(0) * y.coerceIn(0f, 1f)).roundToInt() - box.top))
        layoutHeld = false; deferredLayout = false; layoutFor(currentPlayback)
        preferences.update { it.copy(anchorX = anchor.x, anchorY = anchor.y) }
    }

    private var currentSizeDp = 0f
    private fun dp(value: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, resources.displayMetrics)
    private fun applySize(sizeDp: Int) {
        currentSizeDp = sizeDp.toFloat()
        scale = dp(sizeDp.toFloat()) / catalog.stage.width
        webView?.layoutParams = FrameLayout.LayoutParams(stageWidthPx(), stageHeightPx())
    }
    private fun stageWidthPx() = (catalog.stage.width * scale).roundToInt()
    private fun stageHeightPx() = (catalog.stage.height * scale).roundToInt()
    private fun measureScreen() {
        if (Build.VERSION.SDK_INT >= 30) {
            val metrics = windowManager.currentWindowMetrics; val bounds = metrics.bounds; screen.set(bounds.width(), bounds.height())
            val insets = metrics.windowInsets.getInsetsIgnoringVisibility(android.view.WindowInsets.Type.systemBars() or android.view.WindowInsets.Type.displayCutout())
            safeScreen.set(insets.left, insets.top, screen.x - insets.right, screen.y - insets.bottom)
        } else { val metrics = resources.displayMetrics; screen.set(metrics.widthPixels, metrics.heightPixels); safeScreen.set(0, 0, screen.x, screen.y) }
    }
    private fun bodyRect(at: Point = anchor): Rect {
        if (imageMode) {
            val width = dp(PetRenderPolicy.imageWidth(preferences.value, staticClip?.box?.w ?: bodyBox.w, catalog.stage.width)).roundToInt().coerceAtLeast(1).coerceAtMost(safeScreen.width().coerceAtLeast(1))
            val height = (width.toDouble() * imageHeight.coerceAtLeast(1) / imageWidth.coerceAtLeast(1)).roundToInt().coerceIn(dp(48f).roundToInt().coerceAtMost(safeScreen.height()).coerceAtLeast(1), minOf(dp(160f).roundToInt(), safeScreen.height()).coerceAtLeast(1))
            return Rect(at.x, at.y, at.x + width, at.y + height)
        }
        val box = currentPlayback?.let { skin.clips[it.clip]?.box } ?: bodyBox
        val originX = if (currentPlayback?.mirrored == true) catalog.stage.width - box.x - box.w else box.x
        val left = at.x + (originX * scale).roundToInt(); val top = at.y + (box.y * scale).roundToInt()
        return Rect(left, top, left + (box.w * scale).roundToInt(), top + (box.h * scale).roundToInt())
    }

    private fun defaultAnchor(): Point {
        val body = bodyRect(Point(0, 0))
        return clampAnchor(Point(screen.x - body.right, (screen.y * 0.55f).roundToInt() - body.top))
    }
    private fun clampAnchor(point: Point): Point {
        val body = bodyRect(Point(0, 0))
        val x = point.x.coerceIn(safeScreen.left - body.left, (safeScreen.right - body.right).coerceAtLeast(safeScreen.left - body.left))
        val y = point.y.coerceIn(safeScreen.top - body.top, (safeScreen.bottom - body.bottom).coerceAtLeast(safeScreen.top - body.top))
        return Point(x, y)
    }
    private fun snapToEdge() {
        measureScreen()
        val body = bodyRect()
        val left = body.centerX() < screen.x / 2
        val target = Point(if (left) safeScreen.left - bodyRect(Point(0, 0)).left else safeScreen.right - bodyRect(Point(0, 0)).right, anchor.y)
        anchor = clampAnchor(target)
        preferences.update { it.copy(anchorX = anchor.x, anchorY = anchor.y, edge = if (left) "left" else "right") }
        layoutFor(currentPlayback)
    }

    /** The window covers only the opaque box of the clip (plus a small margin); the stage is offset inside it. */
    private fun layoutFor(playback: PetPlayback?, add: Boolean = false) {
        val view = petView ?: return; val params = petParams ?: return
        if (layoutHeld && !add) { deferredLayout = true; return }
        if (imageMode) {
            val body = bodyRect(); params.x = body.left; params.y = body.top; params.width = body.width(); params.height = body.height()
            imageView?.layoutParams = FrameLayout.LayoutParams(body.width(), body.height())
            if (add) windowManager.addView(view, params) else windowManager.updateViewLayout(view, params)
            setState { it.copy(viewportWidth = screen.x, viewportHeight = screen.y, window = Rect(body), body = Rect(body)) }; positionBubble(); return
        }
        val web = webView ?: return
        val clipBox = playback?.let { skin.clips[it.clip]?.box } ?: bodyBox
        val mirroredX = if (playback?.mirrored == true) catalog.stage.width - clipBox.x - clipBox.w else clipBox.x
        val margin = 6
        val x0 = (mirroredX - margin).coerceAtLeast(0); val y0 = (clipBox.y - margin).coerceAtLeast(0)
        val x1 = (mirroredX + clipBox.w + margin).coerceAtMost(catalog.stage.width); val y1 = (clipBox.y + clipBox.h + margin).coerceAtMost(catalog.stage.height)
        val vx = (x0 * scale).roundToInt(); val vy = (y0 * scale).roundToInt()
        params.width = ((x1 - x0) * scale).roundToInt().coerceAtLeast(1); params.height = ((y1 - y0) * scale).roundToInt().coerceAtLeast(1)
        params.x = anchor.x + vx; params.y = anchor.y + vy
        web.translationX = -vx.toFloat(); web.translationY = -vy.toFloat()
        if (add) windowManager.addView(view, params) else windowManager.updateViewLayout(view, params)
        setState { it.copy(viewportWidth = screen.x, viewportHeight = screen.y, window = Rect(params.x, params.y, params.x + params.width, params.y + params.height), body = bodyRect()) }
        positionBubble()
    }

    // ----- playback -----
    private inner class Bridge {
        @JavascriptInterface fun onEvent(json: String) { handler.post { handleWebEvent(json) } }
    }
    private fun handleWebEvent(json: String) {
        if (petView == null || imageMode) return
        val event = runCatching { MeloJson.parseToJsonElement(json).jsonObject }.getOrNull() ?: return
        if (event["type"]?.jsonPrimitive?.content !in setOf("playing", "static_frame")) android.util.Log.d(TAG, "web event $json")
        val type = event["type"]?.jsonPrimitive?.content ?: return
        val token = event["token"]?.jsonPrimitive?.content?.toIntOrNull() ?: -1
        when (type) {
            "ready" -> { playerReady = true; if (preferences.value.staticDisplay && preferences.value.customImage.isBlank()) { staticClip = skin.clips[catalog.animationsFor(skin).idle.first()]; requestStaticFrame() } else play(scheduler.resume()) }
            "static_frame" -> receiveStaticFrame(event)
            "static_error" -> if (token == staticSequence) { destroyPlayer(); setState { it.copy(error = "静态图片解码失败，请关闭静态显示后重试。") } }
            "playing" -> if (token == currentPlayback?.token) setState { it.copy(playing = true, videoWidth = event["width"]?.jsonPrimitive?.content?.toIntOrNull() ?: 0, videoHeight = event["height"]?.jsonPrimitive?.content?.toIntOrNull() ?: 0) }
            "ended" -> scheduler.clipEnded(token)?.let(::play)
            "error" -> if (token == currentPlayback?.token) {
                setState { it.copy(playing = false, error = "播放失败：${event["message"]?.jsonPrimitive?.content.orEmpty()} (${currentPlayback?.clip})") }
                handler.postDelayed({ if (petView != null && currentPlayback?.token == token) play(scheduler.idle()) }, 1500)
            }
        }
    }
    private fun play(playback: PetPlayback) {
        currentPlayback = playback
        if (imageMode) {
            layoutFor(playback)
            setState { it.copy(clip = "static", skin = "custom", mode = playback.mode, token = playback.token, playing = true) }
            if (playback.mode in setOf(PetMode.CLICK, PetMode.DONE, PetMode.FAIL, PetMode.ACTION)) handler.postDelayed({
                if (imageMode && currentPlayback?.token == playback.token) play(scheduler.idle())
            }, 900)
            return
        }
        if (preferences.value.staticDisplay && preferences.value.customImage.isBlank()) return
        val web = webView ?: return
        val clip = skin.clips[playback.clip] ?: run { setState { it.copy(error = "缺少动作 ${playback.clip}") }; return }
        currentPlayback = playback
        layoutFor(playback)
        val file = MeloJson.encodeToString(String.serializer(), clip.file)
        web.evaluateJavascript("window.petPlayer && petPlayer.play($file, ${playback.token}, ${playback.mirrored})", null)
        setState { it.copy(clip = playback.clip, mode = playback.mode, token = playback.token, playing = false) }
    }

    // ----- touch -----
    private inner class PetView(context: Context) : FrameLayout(context) {
        private var downX = 0f; private var downY = 0f
        private var startAnchor = Point()
        private var dragging = false
        private val detector = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent) = true
            override fun onSingleTapConfirmed(e: MotionEvent): Boolean { android.util.Log.d(TAG, "tap"); onTap(); return true }
            override fun onDoubleTap(e: MotionEvent): Boolean { android.util.Log.d(TAG, "double tap"); onDoubleTap(); return true }
            override fun onLongPress(e: MotionEvent) { android.util.Log.d(TAG, "long press dragging=$dragging"); if (!dragging) showMenu() }
            override fun onScroll(e1: MotionEvent?, e2: MotionEvent, distanceX: Float, distanceY: Float): Boolean {
                layoutHeld = false
                if (!dragging) { dragging = true; hideMenu(); if (scheduler.mode in setOf(PetMode.IDLE, PetMode.ACTION, PetMode.CLICK, PetMode.DONE, PetMode.FAIL)) play(scheduler.dragStart()) }
                anchor = clampAnchor(Point(startAnchor.x + (e2.rawX - downX).roundToInt(), startAnchor.y + (e2.rawY - downY).roundToInt()))
                layoutFor(currentPlayback)
                return true
            }
        })
        init { clipChildren = true; clipToPadding = true }
        override fun onInterceptTouchEvent(ev: MotionEvent) = true
        override fun onTouchEvent(event: MotionEvent): Boolean {
            if (event.actionMasked == MotionEvent.ACTION_DOWN) { handler.removeCallbacks(releaseLayout); layoutHeld = true; downX = event.rawX; downY = event.rawY; startAnchor = Point(anchor); dragging = false }
            detector.onTouchEvent(event)
            if ((event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) && dragging) {
                dragging = false
                if (scheduler.mode == PetMode.DRAG) play(scheduler.dragEnd())
                snapToEdge()
            }
            if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) handler.postDelayed(releaseLayout, android.view.ViewConfiguration.getDoubleTapTimeout().toLong() + 30)
            return true
        }
    }

    private fun onTap() {
        hideMenu()
        if (recordingId != null) { stopRecording(); return }
        if (scheduler.mode == PetMode.SPEAK) { stopSpeaking(); return }
        scheduler.tap()?.let(::play)
    }
    private fun onDoubleTap() {
        hideMenu()
        if (recordingId != null) cancelRecording("已取消录音。") else beginListening()
    }

    // ----- bubble -----
    private fun bubble(text: String, durationMs: Long) {
        bubbleTimeout?.let(handler::removeCallbacks); bubbleTimeout = null
        if (text.isBlank()) { hideBubble(); return }
        val view = bubbleView ?: TextView(this).apply {
            setTextColor(0xFFEDE8DF.toInt()); setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f); setLineSpacing(0f, 1.2f)
            setPadding(dp(14f).roundToInt(), dp(10f).roundToInt(), dp(14f).roundToInt(), dp(10f).roundToInt())
            maxLines = 6; ellipsize = android.text.TextUtils.TruncateAt.END
            background = GradientDrawable().apply { cornerRadius = dp(14f); setColor(0xF215171C.toInt()); setStroke(dp(1f).roundToInt(), 0x66D1B27D) }
        }.also { bubbleView = it }
        view.maxWidth = minOf((screen.x * 0.72f).roundToInt(), dp(300f).roundToInt())
        view.text = if (state.value.microphone) "$text\n单击结束 · 双击取消" else text
        val params = bubbleParams ?: WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL, PixelFormat.TRANSLUCENT)
            .apply { gravity = Gravity.TOP or Gravity.START; title = "Melo desktop pet bubble" }.also { bubbleParams = it }
        if (view.parent == null) windowManager.addView(view, params)
        positionBubble()
        setState { it.copy(bubble = text) }
        if (durationMs > 0) { val timeout = Runnable { hideBubble() }; bubbleTimeout = timeout; handler.postDelayed(timeout, durationMs) }
    }
    private fun positionBubble() {
        val view = bubbleView ?: return; val params = bubbleParams ?: return
        if (view.parent == null) return
        view.measure(View.MeasureSpec.makeMeasureSpec(view.maxWidth, View.MeasureSpec.AT_MOST), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
        val body = bodyRect(); val gap = dp(6f).roundToInt()
        params.x = (body.centerX() - view.measuredWidth / 2).coerceIn(0, (screen.x - view.measuredWidth).coerceAtLeast(0))
        params.y = if (body.top - view.measuredHeight - gap >= 0) body.top - view.measuredHeight - gap else body.bottom + gap
        windowManager.updateViewLayout(view, params)
    }
    private fun hideBubble() {
        bubbleTimeout?.let(handler::removeCallbacks); bubbleTimeout = null
        bubbleView?.let { if (it.parent != null) runCatching { windowManager.removeView(it) } }
        setState { it.copy(bubble = "") }
    }

    // ----- long-press menu -----
    private fun showMenu() {
        android.util.Log.d(TAG, "show menu")
        hideMenu()
        val other = catalog.skins.values.firstOrNull { it.id != skin.id }
        val items = buildList {
            add("关闭桌宠" to { preferences.update { it.copy(enabled = false) } })
            if (state.value.microphone) {
                add("结束录音" to { stopRecording() })
                add("取消录音" to { cancelRecording("已取消录音。") })
            } else if (recordingId != null) {
                add("发送已识别文字" to { stopRecording() })
                add("继续录音" to { beginListening() })
                add("取消录音" to { cancelRecording("已取消录音。") })
            } else add("语音指令" to { beginListening() })
            if (isTaskActive()) add("停止当前任务" to { cancelCurrentTask() })
            if (imageMode) add("恢复内置形象" to { preferences.update { it.copy(customImage = "") } })
            if (other != null) add("换成${other.name}" to { preferences.update { it.copy(skin = other.id, customImage = "") } })
            add("打开 Melo" to { openApp(null) })
            add("桌宠设置" to { openApp("pet") })
            if (scheduler.mode == PetMode.SPEAK) add("停止朗读" to { stopSpeaking() })
        }
        val menu = object : LinearLayout(this) {
            override fun onTouchEvent(event: MotionEvent): Boolean { if (event.actionMasked == MotionEvent.ACTION_OUTSIDE) hideMenu(); return super.onTouchEvent(event) }
        }.apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply { cornerRadius = dp(14f); setColor(0xF815171C.toInt()); setStroke(dp(1f).roundToInt(), 0x66D1B27D) }
            setPadding(dp(6f).roundToInt(), dp(6f).roundToInt(), dp(6f).roundToInt(), dp(6f).roundToInt())
            items.forEach { (label, action) -> addView(TextView(context).apply {
                text = label; setTextColor(0xFFEDE8DF.toInt()); setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                setPadding(dp(18f).roundToInt(), dp(12f).roundToInt(), dp(18f).roundToInt(), dp(12f).roundToInt())
                contentDescription = label
                setOnClickListener { hideMenu(); action() }
            }) }
        }
        val params = WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH, PixelFormat.TRANSLUCENT)
            .apply { gravity = Gravity.TOP or Gravity.START; title = "Melo desktop pet menu" }
        menu.measure(View.MeasureSpec.makeMeasureSpec(screen.x, View.MeasureSpec.AT_MOST), View.MeasureSpec.makeMeasureSpec(screen.y, View.MeasureSpec.AT_MOST))
        val body = bodyRect(); val gap = dp(8f).roundToInt()
        params.x = if (body.centerX() < screen.x / 2) (body.right + gap).coerceAtMost(screen.x - menu.measuredWidth) else (body.left - gap - menu.measuredWidth).coerceAtLeast(0)
        params.y = (body.top).coerceIn(0, (screen.y - menu.measuredHeight).coerceAtLeast(0))
        windowManager.addView(menu, params)
        menuView = menu
        setState { it.copy(menu = true) }
    }
    private fun hideMenu() {
        menuView?.let { runCatching { windowManager.removeView(it) } }
        menuView = null
        setState { it.copy(menu = false) }
    }
    private fun openApp(page: String?) {
        val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (page != null) intent.putExtra("melo_page", page)
        runCatching { startActivity(intent) }.onFailure { bubble("请从通知或桌面打开 Melo。", 4000) }
    }

    // ----- speech -> Melo -> reading -----
    private fun beginListening() {
        if (isTaskActive()) { bubble("任务正在执行，长按桌宠可停止当前任务。", 5000); return }
        runCatching { PetVoiceActivity.open(this) }.onFailure { bubble("无法开始语音输入，请从 Melo 的桌宠设置重试。", 5000) }
    }
    private fun isTaskActive(): Boolean = conversation?.isActive == true || (application as MeloApplication).engine.runtime.value.turns.containsKey(preferences.value.chatId)
    private fun startVoiceSession(): String? {
        if (petView == null || isTaskActive() || recordingId != null) return null
        val id = voiceSession.begin(); stopSpeaking()
        if (!ensureForeground(true)) { voiceSession.clear(); bubble(state.value.error, 5000); return null }
        setState { it.copy(transcript = "", reply = "", error = "") }
        play(scheduler.listen()); bubble("正在启动语音识别…", 0)
        return id
    }
    /** Called only by the resumed user-gesture bootstrap, never a background timer. */
    private fun recordVoice(): Boolean {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) { bubble("需要麦克风权限，请到桌宠设置授权。", 5000); return false }
        if (recordingId != null) {
            if (state.value.microphone) return true
            if (!ensureForeground(true)) return false
            dictation?.resume()
        } else {
            recordingId = startVoiceSession() ?: return false
            dictation = PetDictation()
        }
        busyRetries = 0; touchDictation(); startRecognitionSegment()
        return true
    }
    private fun touchDictation() {
        handler.removeCallbacks(dictationIdleTimeout)
        handler.postDelayed(dictationIdleTimeout, 90_000)
    }
    private fun showDictation() {
        val text = dictation?.text.orEmpty()
        setState { it.copy(transcript = text) }
        bubble(text.ifBlank { "我在听…" }, 0)
    }
    private fun startRecognitionSegment() {
        val id = recordingId ?: return
        val draft = dictation ?: return
        val generation = draft.begin() ?: return
        captureReady = false; endingCapture = false
        val input = (speechInputFactory?.invoke(this) ?: SystemSpeechInput(this)).also { voiceInput = it }
        fun valid() = recordingId == id && dictation === draft && draft.accepts(generation)
        fun ended(text: String) {
            if (!valid()) return
            draft.end(generation, text); closeSegmentInput(); showDictation()
            if (draft.finishing) sendDictation() else handler.postDelayed(restartRecognition, 250)
        }
        handler.removeCallbacks(recognitionTimeout); handler.postDelayed(recognitionTimeout, 15_000)
        input.start(preferences.value.speechLanguage, object : PetSpeechListener {
            override fun onReady() { handler.post {
                if (!valid()) return@post
                captureReady = true; handler.removeCallbacks(recognitionTimeout)
                if (draft.finishing) { awaitRecognition(); input.stop() } else showDictation()
            } }
            override fun onSpeechActivity() { handler.post { if (valid() && !draft.finishing) touchDictation() } }
            // A provider's end-of-speech is a segment boundary, never the user's send gesture.
            override fun onSpeechEnd() {}
            override fun onPartial(text: String) { handler.post {
                if (valid()) {
                    draft.partial(generation, text); if (!draft.finishing) touchDictation()
                    setState { it.copy(transcript = draft.text) }; if (!draft.finishing) showDictation()
                }
            } }
            override fun onSegment(text: String) { handler.post {
                if (valid()) { draft.segment(generation, text); busyRetries = 0; if (!draft.finishing) touchDictation(); showDictation() }
            } }
            override fun onResult(text: String) { handler.post { if (valid()) { busyRetries = 0; if (text.isNotBlank() && !draft.finishing) touchDictation(); ended(text) } } }
            override fun onSessionEnd() { handler.post { ended("") } }
            override fun onRecognitionError(code: Int, message: String) { handler.post {
                if (!valid()) return@post
                val retry = code == android.speech.SpeechRecognizer.ERROR_NO_MATCH || code == android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT ||
                    (code == android.speech.SpeechRecognizer.ERROR_RECOGNIZER_BUSY && busyRetries++ < 2)
                if (retry) ended("") else pauseRecording(message)
            } }
            override fun onError(message: String) { handler.post { if (valid()) pauseRecording(message) } }
        })
    }
    private fun awaitRecognition() {
        endingCapture = true; bubble("正在识别…", 0)
        handler.removeCallbacks(recognitionTimeout); handler.postDelayed(recognitionTimeout, 10_000)
    }
    private fun stopRecording() {
        val draft = dictation ?: return
        if (endingCapture) return
        draft.finish(); handler.removeCallbacks(restartRecognition); handler.removeCallbacks(dictationIdleTimeout)
        if (draft.active == null || voiceInput == null) { sendDictation(); return }
        awaitRecognition()
        if (captureReady) voiceInput?.stop()
    }
    private fun sendDictation() {
        val id = recordingId ?: return
        val text = dictation?.text.orEmpty().trim()
        releaseVoiceInput()
        if (text.isBlank()) { cancelVoice(id); bubble("没有识别到文字，请双击重试。", 5000); return }
        if (!submitVoice(id, text)) { cancelVoice(id); bubble("当前请求未发送，请双击重试。", 5000) }
    }
    private fun closeSegmentInput() {
        captureReady = false; handler.removeCallbacks(recognitionTimeout)
        voiceInput?.cancel(); voiceInput?.destroy(); voiceInput = null
    }
    private fun pauseRecording(message: String) {
        val draft = dictation ?: return
        draft.active?.let { draft.end(it, "") }
        closeSegmentInput(); endingCapture = false
        handler.removeCallbacks(restartRecognition); handler.removeCallbacks(dictationIdleTimeout)
        if (draft.text.isBlank()) { cancelRecording(message); return }
        ensureForeground(false); play(scheduler.wait())
        setState { it.copy(transcript = draft.text, error = message) }
        bubble("$message\n${draft.text}\n单击发送 · 双击取消 · 长按继续录音", 0)
    }
    private fun releaseVoiceInput() {
        recordingId = null; dictation = null; endingCapture = false
        handler.removeCallbacks(restartRecognition); handler.removeCallbacks(dictationIdleTimeout)
        closeSegmentInput()
    }
    private fun cancelRecording(message: String) {
        val old = recordingId; releaseVoiceInput()
        if (old != null) cancelVoice(old)
        if (message.isNotBlank()) bubble(message, 5000)
    }
    private fun cancelCurrentTask() {
        releaseVoiceInput(); voiceSession.clear(); conversation?.cancel(); conversation = null
        (application as MeloApplication).engine.cancel(preferences.value.chatId)
        ensureForeground(false); stopSpeaking(); play(scheduler.idle()); bubble("已停止；已执行的步骤不会撤销。", 5000)
    }
    private fun ask(text: String) {
        conversation?.cancel()
        conversation = scope.launch {
            val app = application as MeloApplication
            try {
                // Two bounded waits, neither with withTimeout: it throws a CancellationException, which the catch
                // below must rethrow, so a timeout ended this coroutine silently and left the pet in "想想看…",
                // deaf to taps until it was closed and reopened. Without a model connection that was every time.
                if (PetDialogue.awaitState(app.engine.runtime, 15_000) { it.initialized } == null) {
                    fail(app.engine.runtime.value.error ?: "Melo 还没准备好，请稍后再试。"); return@launch
                }
                val chatId = PetChat.ensure(app.repository, preferences)
                setState { it.copy(transcript = text) }
                play(scheduler.think()); bubble("想想看…", 0)
                val runsBefore = app.repository.data.value.runs.filter { it.chatId == chatId }.map { it.id }.toSet()
                if (!app.engine.send(chatId, text)) { fail(app.engine.runtime.value.error ?: "Melo 现在没法回复。"); return@launch }
                // The turn gets its run id, or the engine takes it away again (no connection, no credential, no
                // model name: it fails before it starts a run and leaves its reason in runtime.error).
                PetDialogue.awaitState(app.engine.runtime, 10_000) { runtime -> runtime.turns[chatId].let { it == null || it.runId != null } }
                val runId = PetDialogue.startedRunId(app.engine.runtime.value.turns[chatId]?.runId, app.repository.data.value, chatId, runsBefore)
                if (runId == null) { fail(app.engine.runtime.value.error ?: "这次没收到回复，再试一次吧。"); return@launch }
                var streaming = false
                combine(app.engine.runtime, app.repository.data) { runtime, data -> runtime to data }.first { (runtime, data) ->
                    val turn = runtime.turns[chatId]
                    if (turn?.runId == runId && turn.partial.isNotBlank() && !streaming) { streaming = true; play(scheduler.wait()) }
                    data.runs.any { it.id == runId && it.status != "running" } && turn?.runId != runId
                }
                val reply = PetDialogue.replyOutcome(app.repository.data.value, chatId, runId)
                PetChat.keepTitle(app.repository, chatId)
                if (reply?.ok == true) deliver(reply.text) else fail(PetDialogue.failureText(reply))
            } catch (error: kotlinx.coroutines.CancellationException) { throw error }
            catch (error: Exception) { fail(error.message ?: "这次没收到回复。") }
        }
    }
    private fun deliver(text: String) {
        setState { it.copy(reply = text) }
        bubble(PetDialogue.bubblePreview(text), (12_000L + text.length * 60L).coerceAtMost(40_000L))
        if (preferences.value.speakReplies && speak(text)) play(scheduler.speak()) else play(scheduler.done())
    }
    private fun fail(message: String) {
        setState { it.copy(error = message) }
        play(scheduler.fail()); bubble(message, 6000)
    }
    private fun applyTtsLanguage() {
        val engine = tts ?: return
        if (!ttsReady) return
        val language = preferences.value.speechLanguage
        if (ttsLanguage == language) return
        val locale = if (language.isBlank()) Locale.getDefault() else Locale.forLanguageTag(language)
        val support = runCatching { engine.setLanguage(locale) }.getOrDefault(TextToSpeech.LANG_NOT_SUPPORTED)
        if (support == TextToSpeech.LANG_MISSING_DATA || support == TextToSpeech.LANG_NOT_SUPPORTED) runCatching { engine.setLanguage(Locale.getDefault()) }
        ttsLanguage = language
    }
    private fun speak(text: String): Boolean {
        val engine = tts ?: return false
        if (!ttsReady) return false
        applyTtsLanguage()
        val spoken = PetDialogue.speechText(text).take(TextToSpeech.getMaxSpeechInputLength() - 1)
        if (spoken.isBlank()) return false
        return engine.speak(spoken, TextToSpeech.QUEUE_FLUSH, null, UTTERANCE) == TextToSpeech.SUCCESS
    }
    private fun stopSpeaking() {
        tts?.let { runCatching { it.stop() } }
        if (::scheduler.isInitialized && scheduler.mode == PetMode.SPEAK) { hideBubble(); play(scheduler.idle()) }
    }

    private fun setState(transform: (PetOverlayState) -> PetOverlayState) { state.value = transform(state.value) }
}
