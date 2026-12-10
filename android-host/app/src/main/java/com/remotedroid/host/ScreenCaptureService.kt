package com.remotedroid.host

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.util.DisplayMetrics
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class ScreenCaptureService : Service() {

    companion object {
        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_RESULT_DATA = "result_data"
        const val EXTRA_SERVER_URL = "server_url"
        const val EXTRA_ROOM_ID = "room_id"
        const val EXTRA_PASSCODE = "passcode"

        private const val NOTIFICATION_CHANNEL_ID = "remotedroid_capture_channel"
        private const val NOTIFICATION_ID = 1001

        @Volatile
        var currentStatus: String = "停止中"
            private set

        @Volatile
        var statusListener: ((String) -> Unit)? = null

        private fun updateStatus(text: String) {
            currentStatus = text
            statusListener?.invoke(text)
        }
    }

    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null

    private lateinit var captureThread: HandlerThread
    private lateinit var captureHandler: Handler

    private val okHttpClient = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var webSocket: WebSocket? = null
    private val isRunning = AtomicBoolean(false)
    private val isClientOnline = AtomicBoolean(false)
    private val isEncoding = AtomicBoolean(false)

    private var serverUrl = ""
    private var roomId = ""
    private var passcode = ""

    @Volatile private var targetFps = 12
    @Volatile private var jpegQuality = 55
    @Volatile private var captureScale = 0.5f

    @Volatile private var realWidth = 1080
    @Volatile private var realHeight = 1920
    private var densityDpi = 320
    private var captureWidth = 540
    private var captureHeight = 960
    private var lastFrameSentAt = 0L

    private val projectionCallback = object : MediaProjection.Callback() {
        override fun onStop() {
            updateStatus("画面キャプチャがシステムにより停止されました")
            stopSelf()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        captureThread = HandlerThread("RemoteDroidCapture").apply { start() }
        captureHandler = Handler(captureThread.looper)
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            stopSelf()
            return START_NOT_STICKY
        }

        val notification = buildNotification("リモート操作待機中...")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
        val resultData: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(EXTRA_RESULT_DATA)
        }

        serverUrl = intent.getStringExtra(EXTRA_SERVER_URL) ?: ""
        roomId = intent.getStringExtra(EXTRA_ROOM_ID) ?: ""
        passcode = intent.getStringExtra(EXTRA_PASSCODE) ?: ""

        if (resultCode != Activity.RESULT_OK || resultData == null || serverUrl.isBlank()) {
            updateStatus("開始パラメータが不足しています")
            stopSelf()
            return START_NOT_STICKY
        }

        isRunning.set(true)
        val projectionManager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        mediaProjection = projectionManager.getMediaProjection(resultCode, resultData)?.apply {
            registerCallback(projectionCallback, captureHandler)
        }

        refreshDisplayMetrics()
        setupVirtualDisplay()
        connectWebSocket()

        return START_NOT_STICKY
    }

    private fun refreshDisplayMetrics() {
        val windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = windowManager.currentWindowMetrics.bounds
            realWidth = bounds.width()
            realHeight = bounds.height()
            densityDpi = resources.displayMetrics.densityDpi
        } else {
            val metrics = DisplayMetrics()
            @Suppress("DEPRECATION")
            windowManager.defaultDisplay.getRealMetrics(metrics)
            realWidth = metrics.widthPixels
            realHeight = metrics.heightPixels
            densityDpi = metrics.densityDpi
        }
    }

    private fun setupVirtualDisplay() {
        captureHandler.post {
            virtualDisplay?.release()
            imageReader?.close()

            refreshDisplayMetrics()
            captureWidth = (realWidth * captureScale).toInt().coerceAtLeast(160)
            captureHeight = (realHeight * captureScale).toInt().coerceAtLeast(160)

            imageReader = ImageReader.newInstance(
                captureWidth,
                captureHeight,
                PixelFormat.RGBA_8888,
                2
            ).apply {
                setOnImageAvailableListener({ reader ->
                    processLatestFrame(reader)
                }, captureHandler)
            }

            virtualDisplay = mediaProjection?.createVirtualDisplay(
                "RemoteDroidDisplay",
                captureWidth,
                captureHeight,
                densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader?.surface,
                null,
                captureHandler
            )
        }
    }

    private fun processLatestFrame(reader: ImageReader) {
        val image = try {
            reader.acquireLatestImage()
        } catch (_: Exception) {
            null
        } ?: return

        try {
            val ws = webSocket
            if (!isRunning.get() || !isClientOnline.get() || ws == null) {
                return
            }

            val now = System.currentTimeMillis()
            val minIntervalMs = 1000L / targetFps.coerceIn(1, 30)
            if (now - lastFrameSentAt < minIntervalMs) {
                return
            }

            if (ws.queueSize() > 512 * 1024 || !isEncoding.compareAndSet(false, true)) {
                return
            }

            try {
                lastFrameSentAt = now
                val plane = image.planes[0]
                val buffer = plane.buffer
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * captureWidth

                val fullBitmap = Bitmap.createBitmap(
                    captureWidth + rowPadding / pixelStride,
                    captureHeight,
                    Bitmap.Config.ARGB_8888
                )
                fullBitmap.copyPixelsFromBuffer(buffer)

                val finalBitmap = if (rowPadding > 0) {
                    Bitmap.createBitmap(fullBitmap, 0, 0, captureWidth, captureHeight)
                } else {
                    fullBitmap
                }

                val baos = ByteArrayOutputStream()
                finalBitmap.compress(Bitmap.CompressFormat.JPEG, jpegQuality.coerceIn(20, 95), baos)
                val jpegBytes = baos.toByteArray()

                if (finalBitmap !== fullBitmap) {
                    finalBitmap.recycle()
                }
                fullBitmap.recycle()

                val packet = ByteBuffer.allocate(8 + jpegBytes.size)
                packet.putShort(realWidth.toShort())
                packet.putShort(realHeight.toShort())
                packet.putInt((now and 0xFFFFFFFFL).toInt())
                packet.put(jpegBytes)

                ws.send(packet.array().toByteString())
            } finally {
                isEncoding.set(false)
            }
        } finally {
            image.close()
        }
    }

    private fun connectWebSocket() {
        if (!isRunning.get()) return
        updateStatus("リレーサーバーへ接続中...")

        val request = Request.Builder().url(serverUrl).build()
        webSocket = okHttpClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                val authPayload = JSONObject().apply {
                    put("type", "auth")
                    put("role", "host")
                    put("roomId", roomId)
                    put("token", passcode)
                }
                ws.send(authPayload.toString())
            }

            override fun onMessage(ws: WebSocket, text: String) {
                handleControlMessage(text)
            }

            override fun onClosing(ws: WebSocket, code: Int, reason: String) {
                ws.close(1000, null)
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                isClientOnline.set(false)
                if (isRunning.get()) {
                    updateStatus("切断されました ($reason)。3秒後に再接続...")
                    scheduleReconnect()
                }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                isClientOnline.set(false)
                if (isRunning.get()) {
                    updateStatus("接続エラー: ${t.message}。3秒後に再接続...")
                    scheduleReconnect()
                }
            }
        })
    }

    private fun scheduleReconnect() {
        captureHandler.postDelayed({
            if (isRunning.get()) {
                connectWebSocket()
            }
        }, 3000L)
    }

    private fun toPixelX(json: JSONObject, normKey: String, absKey: String): Float {
        return if (json.has(normKey)) {
            (json.optDouble(normKey, 0.5).toFloat().coerceIn(0f, 1f)) * realWidth
        } else {
            json.optDouble(absKey, -1.0).toFloat()
        }
    }

    private fun toPixelY(json: JSONObject, normKey: String, absKey: String): Float {
        return if (json.has(normKey)) {
            (json.optDouble(normKey, 0.5).toFloat().coerceIn(0f, 1f)) * realHeight
        } else {
            json.optDouble(absKey, -1.0).toFloat()
        }
    }

    private fun handleControlMessage(text: String) {
        val json = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }

        val service = RemoteAccessibilityService.instance
        when (json.optString("type")) {
            "auth_ok" -> {
                val online = json.optBoolean("clientOnline", false)
                isClientOnline.set(online)
                updateStatus(if (online) "接続済み（PC閲覧中）" else "待機中（ルーム: $roomId）")
            }
            "auth_error" -> {
                val msg = json.optString("message", "認証エラー")
                updateStatus("認証失敗: $msg")
                isRunning.set(false)
                stopSelf()
            }
            "peer_status" -> {
                val online = json.optBoolean("clientOnline", false)
                isClientOnline.set(online)
                updateStatus(if (online) "接続済み（PC閲覧中）" else "PC切断・待機中（ルーム: $roomId）")
            }
            "tap" -> {
                val x = toPixelX(json, "nx", "x")
                val y = toPixelY(json, "ny", "y")
                if (x >= 0f && y >= 0f) service?.performTap(x, y)
            }
            "long_press" -> {
                val x = toPixelX(json, "nx", "x")
                val y = toPixelY(json, "ny", "y")
                val duration = json.optLong("duration", 650L)
                if (x >= 0f && y >= 0f) service?.performLongPress(x, y, duration)
            }
            "swipe" -> {
                val duration = json.optLong("duration", 300L)
                val pointsArray = json.optJSONArray("points")
                if (pointsArray != null && pointsArray.length() >= 2) {
                    val pixelPoints = ArrayList<Pair<Float, Float>>(pointsArray.length())
                    for (i in 0 until pointsArray.length()) {
                        val pt = pointsArray.optJSONObject(i) ?: continue
                        val px = pt.optDouble("nx", 0.5).toFloat().coerceIn(0f, 1f) * realWidth
                        val py = pt.optDouble("ny", 0.5).toFloat().coerceIn(0f, 1f) * realHeight
                        pixelPoints.add(px to py)
                    }
                    if (pixelPoints.size >= 2) {
                        service?.performSwipePath(pixelPoints, duration)
                    }
                } else {
                    val x1 = toPixelX(json, "nx1", "x1")
                    val y1 = toPixelY(json, "ny1", "y1")
                    val x2 = toPixelX(json, "nx2", "x2")
                    val y2 = toPixelY(json, "ny2", "y2")
                    if (x1 >= 0f && y1 >= 0f && x2 >= 0f && y2 >= 0f) {
                        service?.performSwipePath(listOf(x1 to y1, x2 to y2), duration)
                    }
                }
            }
            "nav" -> {
                val action = json.optString("action", "")
                if (action.isNotEmpty()) service?.performNavigation(action)
            }
            "key" -> {
                val key = json.optString("key", "")
                if (key.isNotEmpty()) service?.performKeyAction(key, realWidth, realHeight)
            }
            "text" -> {
                val input = json.optString("text", "")
                val submit = json.optBoolean("submit", false)
                if (input.isNotEmpty()) service?.inputText(input, submit)
            }
            "config" -> {
                if (json.has("fps")) {
                    targetFps = json.optInt("fps", targetFps).coerceIn(1, 30)
                }
                if (json.has("quality")) {
                    jpegQuality = json.optInt("quality", jpegQuality).coerceIn(20, 95)
                }
                if (json.has("scale")) {
                    val newScale = json.optDouble("scale", captureScale.toDouble()).toFloat().coerceIn(0.25f, 1.0f)
                    if (kotlin.math.abs(newScale - captureScale) >= 0.05f) {
                        captureScale = newScale
                        setupVirtualDisplay()
                    }
                }
            }
        }
    }

    private fun createNotificationChannel() {
        val channel = NotificationChannel(
            NOTIFICATION_CHANNEL_ID,
            "RemoteDroid 画面共有",
            NotificationManager.IMPORTANCE_LOW
        )
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(content: String): Notification {
        return NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setContentTitle("RemoteDroid Host 稼働中")
            .setContentText(content)
            .setSmallIcon(android.R.drawable.ic_menu_share)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        isRunning.set(false)
        isClientOnline.set(false)
        webSocket?.close(1000, "Service stopped")
        webSocket = null
        virtualDisplay?.release()
        imageReader?.close()
        mediaProjection?.unregisterCallback(projectionCallback)
        mediaProjection?.stop()
        captureThread.quitSafely()
        updateStatus("停止中")
        super.onDestroy()
    }
}
