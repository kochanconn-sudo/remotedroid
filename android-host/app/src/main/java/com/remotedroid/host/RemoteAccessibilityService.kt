package com.remotedroid.host

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Path
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

class RemoteAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile
        var instance: RemoteAccessibilityService? = null
            private set
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // オンデマンドで操作を注入するためイベント監視は不要
    }

    override fun onInterrupt() {
        // 中断時の処理なし
    }

    override fun onDestroy() {
        super.onDestroy()
        if (instance === this) {
            instance = null
        }
    }

    fun performTap(x: Float, y: Float) {
        val path = Path().apply { moveTo(x, y) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, 60L)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    fun performLongPress(x: Float, y: Float, durationMs: Long) {
        val safeDuration = durationMs.coerceIn(450L, 3000L)
        val path = Path().apply { moveTo(x, y) }
        val stroke = GestureDescription.StrokeDescription(path, 0L, safeDuration)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    fun performSwipePath(points: List<Pair<Float, Float>>, durationMs: Long) {
        if (points.size < 2) return
        // 短すぎてタップ誤認されないよう最低180msを確保
        val safeDuration = durationMs.coerceIn(180L, 2000L)
        val path = Path().apply {
            moveTo(points[0].first, points[0].second)
            for (i in 1 until points.size) {
                lineTo(points[i].first, points[i].second)
            }
        }
        val stroke = GestureDescription.StrokeDescription(path, 0L, safeDuration)
        dispatchGesture(GestureDescription.Builder().addStroke(stroke).build(), null, null)
    }

    fun performNavigation(action: String) {
        when (action) {
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "lock" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
                }
            }
        }
    }

    fun inputText(text: String, submit: Boolean) {
        mainHandler.post {
            val targetNode = resolveEditableTargetNode() ?: return@post
            val currentText = getRealNodeText(targetNode)
            val newText = currentText + text

            val args = Bundle().apply {
                putCharSequence(
                    AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                    newText
                )
            }
            var updated = targetNode.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)

            // WebView 等で ACTION_SET_TEXT が効かない場合のフォールバック
            if (!updated) {
                val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("RemoteDroid", text))
                updated = targetNode.performAction(AccessibilityNodeInfo.ACTION_PASTE)
            }

            // カーソルを末尾に移動
            if (updated) {
                val selArgs = Bundle().apply {
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, newText.length)
                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, newText.length)
                }
                targetNode.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selArgs)
            }

            if (submit) {
                submitImeAction(targetNode)
            }
        }
    }

    fun performKeyAction(key: String, screenWidth: Int, screenHeight: Int) {
        mainHandler.post {
            when (key) {
                "Escape" -> performGlobalAction(GLOBAL_ACTION_BACK)
                "Enter" -> {
                    val targetNode = resolveEditableTargetNode()
                    if (targetNode != null) {
                        submitImeAction(targetNode)
                    }
                }
                "Backspace" -> {
                    val targetNode = resolveEditableTargetNode() ?: return@post
                    val currentText = getRealNodeText(targetNode)
                    if (currentText.isNotEmpty()) {
                        val trimmed = currentText.dropLast(1)
                        val args = Bundle().apply {
                            putCharSequence(
                                AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                                trimmed
                            )
                        }
                        targetNode.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                    }
                }
                "ArrowUp" -> {
                    val cx = screenWidth * 0.5f
                    val cy = screenHeight * 0.5f
                    performSwipePath(listOf(cx to cy - screenHeight * 0.15f, cx to cy + screenHeight * 0.15f), 220L)
                }
                "ArrowDown" -> {
                    val cx = screenWidth * 0.5f
                    val cy = screenHeight * 0.5f
                    performSwipePath(listOf(cx to cy + screenHeight * 0.15f, cx to cy - screenHeight * 0.15f), 220L)
                }
                "ArrowLeft" -> {
                    val targetNode = resolveFocusedInputNode()
                    if (targetNode != null) {
                        moveCursor(targetNode, -1)
                    } else {
                        val cy = screenHeight * 0.5f
                        performSwipePath(listOf(screenWidth * 0.3f to cy, screenWidth * 0.7f to cy), 220L)
                    }
                }
                "ArrowRight" -> {
                    val targetNode = resolveFocusedInputNode()
                    if (targetNode != null) {
                        moveCursor(targetNode, 1)
                    } else {
                        val cy = screenHeight * 0.5f
                        performSwipePath(listOf(screenWidth * 0.7f to cy, screenWidth * 0.3f to cy), 220L)
                    }
                }
            }
        }
    }

    private fun resolveFocusedInputNode(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        return root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    }

    private fun resolveEditableTargetNode(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        if (focused != null && focused.isEditable) {
            return focused
        }
        val editable = findFirstEditableNode(root) ?: return null
        editable.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        editable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        return editable
    }

    private fun getRealNodeText(node: AccessibilityNodeInfo): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText) {
            return ""
        }
        return node.text?.toString() ?: ""
    }

    private fun submitImeAction(node: AccessibilityNodeInfo) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val acted = node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
            if (acted) return
        }
        // API 30未満やIME_ENTER非対応アプリ向けフォールバック: 改行文字を挿入
        val currentText = getRealNodeText(node)
        val args = Bundle().apply {
            putCharSequence(
                AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,
                currentText + "\n"
            )
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun moveCursor(node: AccessibilityNodeInfo, delta: Int) {
        val len = getRealNodeText(node).length
        val currentPos = if (node.textSelectionStart >= 0) node.textSelectionStart else len
        val nextPos = (currentPos + delta).coerceIn(0, len)
        val args = Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, nextPos)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, nextPos)
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, args)
    }

    private fun findFirstEditableNode(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.isEditable && node.isFocusable) return node
        for (i in 0 until node.childCount) {
            val found = findFirstEditableNode(node.getChild(i))
            if (found != null) return found
        }
        return null
    }
}
