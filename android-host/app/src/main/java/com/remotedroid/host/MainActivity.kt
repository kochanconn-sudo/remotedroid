package com.remotedroid.host

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.security.SecureRandom

class MainActivity : AppCompatActivity() {

    private lateinit var editServerUrl: EditText
    private lateinit var editRoomId: EditText
    private lateinit var editPasscode: EditText
    private lateinit var txtAccessibilityStatus: TextView
    private lateinit var txtServiceStatus: TextView

    private val prefs by lazy { getSharedPreferences("remotedroid_prefs", Context.MODE_PRIVATE) }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* 拒否されてもサービス自体は動作継続 */ }

    private val screenCaptureLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK && result.data != null) {
            val serviceIntent = Intent(this, ScreenCaptureService::class.java).apply {
                putExtra(ScreenCaptureService.EXTRA_RESULT_CODE, result.resultCode)
                putExtra(ScreenCaptureService.EXTRA_RESULT_DATA, result.data)
                putExtra(ScreenCaptureService.EXTRA_SERVER_URL, editServerUrl.text.toString().trim())
                putExtra(ScreenCaptureService.EXTRA_ROOM_ID, editRoomId.text.toString().trim())
                putExtra(ScreenCaptureService.EXTRA_PASSCODE, editPasscode.text.toString())
            }
            ContextCompat.startForegroundService(this, serviceIntent)
        } else {
            Toast.makeText(this, "画面キャプチャの許可が必要です", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        editServerUrl = findViewById(R.id.editServerUrl)
        editRoomId = findViewById(R.id.editRoomId)
        editPasscode = findViewById(R.id.editPasscode)
        txtAccessibilityStatus = findViewById(R.id.txtAccessibilityStatus)
        txtServiceStatus = findViewById(R.id.txtServiceStatus)

        editServerUrl.setText(prefs.getString("server_url", "wss://your-relay.onrender.com/ws"))
        editRoomId.setText(prefs.getString("room_id", "android-${generateCode(4)}"))
        editPasscode.setText(prefs.getString("passcode", generateCode(8)))

        findViewById<Button>(R.id.btnGenerateCode).setOnClickListener {
            editPasscode.setText(generateCode(8))
        }

        findViewById<Button>(R.id.btnOpenAccessibility).setOnClickListener {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }

        findViewById<Button>(R.id.btnStart).setOnClickListener {
            startSharing()
        }

        findViewById<Button>(R.id.btnStop).setOnClickListener {
            stopService(Intent(this, ScreenCaptureService::class.java))
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        val enabled = RemoteAccessibilityService.instance != null
        txtAccessibilityStatus.text = if (enabled) {
            "ユーザー補助サービス: 有効（操作可能）"
        } else {
            "ユーザー補助サービス: 無効（設定から有効化してください）"
        }
        txtServiceStatus.text = "状態: ${ScreenCaptureService.currentStatus}"
        ScreenCaptureService.statusListener = { status ->
            runOnUiThread {
                txtServiceStatus.text = "状態: $status"
            }
        }
    }

    override fun onPause() {
        super.onPause()
        ScreenCaptureService.statusListener = null
    }

    private fun startSharing() {
        val url = editServerUrl.text.toString().trim()
        val roomId = editRoomId.text.toString().trim()
        val passcode = editPasscode.text.toString()

        if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
            Toast.makeText(this, "URLは wss:// または ws:// で始めてください", Toast.LENGTH_SHORT).show()
            return
        }
        if (roomId.length < 3 || passcode.length < 4) {
            Toast.makeText(this, "ルームIDは3文字以上、パスコードは4文字以上にしてください", Toast.LENGTH_SHORT).show()
            return
        }

        prefs.edit()
            .putString("server_url", url)
            .putString("room_id", roomId)
            .putString("passcode", passcode)
            .apply()

        val projectionManager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        screenCaptureLauncher.launch(projectionManager.createScreenCaptureIntent())
    }

    private fun generateCode(length: Int): String {
        val chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        val random = SecureRandom()
        return (1..length).map { chars[random.nextInt(chars.length)] }.joinToString("")
    }
}
