'use strict';

(() => {
  const serverUrlInput = document.getElementById('serverUrl');
  const roomIdInput = document.getElementById('roomId');
  const passcodeInput = document.getElementById('passcode');
  const btnConnect = document.getElementById('btnConnect');
  const btnDisconnect = document.getElementById('btnDisconnect');
  const errorBox = document.getElementById('errorBox');
  const connBadge = document.getElementById('connBadge');
  const kbdBadge = document.getElementById('kbdBadge');
  const metaInfo = document.getElementById('metaInfo');
  const overlayMessage = document.getElementById('overlayMessage');

  const fpsSlider = document.getElementById('fpsSlider');
  const qualitySlider = document.getElementById('qualitySlider');
  const scaleSlider = document.getElementById('scaleSlider');
  const fpsVal = document.getElementById('fpsVal');
  const qualityVal = document.getElementById('qualityVal');
  const scaleVal = document.getElementById('scaleVal');

  const textInput = document.getElementById('textInput');
  const submitEnter = document.getElementById('submitEnter');
  const btnSendText = document.getElementById('btnSendText');
  const navButtons = Array.from(document.querySelectorAll('.nav-btn'));

  const canvas = document.getElementById('screenCanvas');
  const ctx = canvas.getContext('2d');
  const imeProxy = document.getElementById('imeProxy');

  serverUrlInput.value = localStorage.getItem('rd_server_url') || 'wss://your-app.onrender.com/ws';
  roomIdInput.value = localStorage.getItem('rd_room_id') || '';

  let ws = null;
  let pingTimer = null;
  let isAuthenticated = false;
  let realWidth = 1080;
  let realHeight = 1920;

  let frameCount = 0;
  let lastFpsCheck = performance.now();
  let isDecoding = false;

  // ポインター・軌跡状態
  let pointerActive = false;
  let activePointerId = null;
  let startClientX = 0;
  let startClientY = 0;
  let pointerDownTime = 0;
  let swipePoints = []; // [{ nx, ny }]
  let configDebounceTimer = null;

  // ホイールスクロール合算・間引き
  let wheelAccumY = 0;
  let wheelTimer = null;

  // 直接キーボード入力状態
  let isStageFocused = false;
  let isImeComposing = false;
  let justComposed = false;

  const SPECIAL_KEYS = new Set([
    'Enter',
    'Backspace',
    'Escape',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Tab',
    'Delete'
  ]);

  function setControlsEnabled(enabled) {
    btnConnect.disabled = enabled;
    btnDisconnect.disabled = !enabled;
    btnSendText.disabled = !enabled;
    navButtons.forEach((btn) => {
      btn.disabled = !enabled;
    });
  }

  function setStatus(online, text) {
    connBadge.textContent = text;
    connBadge.className = `badge ${online ? 'online' : 'offline'}`;
  }

  function updateKeyboardFocusUi(focused) {
    isStageFocused = focused;
    canvas.classList.toggle('focused', focused);
    kbdBadge.textContent = focused ? '直接入力: ON' : '直接入力: OFF（画面クリックで有効）';
    kbdBadge.className = `badge ${focused ? 'kbd-on' : 'kbd-off'}`;
  }

  function showOverlay(msg) {
    overlayMessage.textContent = msg;
    overlayMessage.classList.remove('hidden');
  }

  function hideOverlay() {
    overlayMessage.classList.add('hidden');
  }

  function sendJson(payload) {
    if (ws && ws.readyState === WebSocket.OPEN && isAuthenticated) {
      ws.send(JSON.stringify(payload));
    }
  }

  function sendConfig() {
    sendJson({
      type: 'config',
      fps: Number(fpsSlider.value),
      quality: Number(qualitySlider.value),
      scale: Number(scaleSlider.value) / 100
    });
  }

  function connect() {
    errorBox.textContent = '';
    const url = serverUrlInput.value.trim();
    const roomId = roomIdInput.value.trim();
    const passcode = passcodeInput.value;

    if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
      errorBox.textContent = 'URLは wss:// または ws:// で入力してください。';
      return;
    }
    if (roomId.length < 3 || passcode.length < 4) {
      errorBox.textContent = 'ルームID（3文字以上）とパスコード（4文字以上）を入力してください。';
      return;
    }

    localStorage.setItem('rd_server_url', url);
    localStorage.setItem('rd_room_id', roomId);

    setStatus(false, '接続中...');
    showOverlay('リレーサーバーへ接続しています...');

    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'auth',
        role: 'client',
        roomId,
        token: passcode
      }));
    };

    ws.onmessage = async (event) => {
      if (event.data instanceof ArrayBuffer) {
        await handleBinaryFrame(event.data);
        return;
      }

      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'auth_ok') {
        isAuthenticated = true;
        setStatus(true, '接続済み');
        setControlsEnabled(true);
        hideOverlay();
        sendConfig();

        clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          sendJson({ type: 'ping' });
        }, 20000);
      } else if (msg.type === 'auth_error') {
        errorBox.textContent = msg.message || '認証に失敗しました。';
        showOverlay(errorBox.textContent);
        disconnect();
      } else if (msg.type === 'peer_status') {
        if (!msg.hostOnline) {
          setStatus(false, 'ホスト待機中');
          showOverlay('Androidホストがオフラインになりました。再接続を待機しています...');
        } else {
          setStatus(true, '接続済み');
          hideOverlay();
          sendConfig();
        }
      }
    };

    ws.onerror = () => {
      errorBox.textContent = 'WebSocket通信エラーが発生しました。URLやサーバー状態を確認してください。';
    };

    ws.onclose = () => {
      cleanupConnection();
    };
  }

  function disconnect() {
    if (ws) {
      ws.close(1000, 'User disconnected');
    }
    cleanupConnection();
  }

  function cleanupConnection() {
    clearInterval(pingTimer);
    pingTimer = null;
    isAuthenticated = false;
    ws = null;
    setStatus(false, '未接続');
    setControlsEnabled(false);
    metaInfo.textContent = '解像度: -- | FPS: --';
    if (!errorBox.textContent) {
      showOverlay('切断されました。再接続するには「接続」を押してください。');
    }
  }

  async function handleBinaryFrame(buffer) {
    if (buffer.byteLength <= 8 || isDecoding) return;
    isDecoding = true;

    try {
      const view = new DataView(buffer);
      realWidth = view.getUint16(0, false);
      realHeight = view.getUint16(2, false);

      const jpegBlob = new Blob([new Uint8Array(buffer, 8)], { type: 'image/jpeg' });
      const bitmap = await createImageBitmap(jpegBlob);

      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      hideOverlay();

      frameCount += 1;
      const now = performance.now();
      if (now - lastFpsCheck >= 1000) {
        const currentFps = Math.round((frameCount * 1000) / (now - lastFpsCheck));
        metaInfo.textContent = `解像度: ${realWidth}×${realHeight} | FPS: ${currentFps}`;
        frameCount = 0;
        lastFpsCheck = now;
      }
    } catch {
      // 破損フレームは無視して次フレームを描画
    } finally {
      isDecoding = false;
    }
  }

  /**
   * object-fit: contain による黒帯（余白）を除外し、
   * 実際の映像領域内の正規化座標 (0.0 〜 1.0) を算出する
   */
  function getNormalizedCoords(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || canvas.width <= 0 || canvas.height <= 0) {
      return { nx: 0.5, ny: 0.5, inside: false };
    }

    const canvasAspect = canvas.width / canvas.height;
    const rectAspect = rect.width / rect.height;

    let renderWidth;
    let renderHeight;
    let offsetX;
    let offsetY;

    if (rectAspect > canvasAspect) {
      // 左右に黒帯がある場合
      renderHeight = rect.height;
      renderWidth = renderHeight * canvasAspect;
      offsetX = (rect.width - renderWidth) / 2;
      offsetY = 0;
    } else {
      // 上下に黒帯がある場合
      renderWidth = rect.width;
      renderHeight = renderWidth / canvasAspect;
      offsetX = 0;
      offsetY = (rect.height - renderHeight) / 2;
    }

    const localX = clientX - rect.left - offsetX;
    const localY = clientY - rect.top - offsetY;
    const inside = localX >= 0 && localX <= renderWidth && localY >= 0 && localY <= renderHeight;

    const nx = Math.min(Math.max(localX / renderWidth, 0), 1);
    const ny = Math.min(Math.max(localY / renderHeight, 0), 1);

    return {
      nx: Number(nx.toFixed(5)),
      ny: Number(ny.toFixed(5)),
      inside
    };
  }

  // 右クリックメニュー・ブラウザジェスチャー無効化
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();

    // タブレットでのタッチ操作時は仮想キーボードが勝手に開かないようcanvasにフォーカスし、
    // マウスクリック時は即座にIME入力できるようimeProxyにフォーカスする
    if (e.pointerType === 'mouse') {
      imeProxy.focus({ preventScroll: true });
    } else {
      canvas.focus({ preventScroll: true });
    }
    updateKeyboardFocusUi(true);

    if (!isAuthenticated || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (pointerActive) return;

    const coords = getNormalizedCoords(e.clientX, e.clientY);
    if (!coords.inside) return;

    canvas.setPointerCapture(e.pointerId);
    pointerActive = true;
    activePointerId = e.pointerId;
    pointerDownTime = performance.now();
    startClientX = e.clientX;
    startClientY = e.clientY;
    swipePoints = [{ nx: coords.nx, ny: coords.ny }];
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointerActive || e.pointerId !== activePointerId) return;
    e.preventDefault();

    const coords = getNormalizedCoords(e.clientX, e.clientY);
    const last = swipePoints[swipePoints.length - 1];
    const dist = Math.hypot(coords.nx - last.nx, coords.ny - last.ny);

    // 細かすぎる揺れを間引きつつ指の軌跡を記録（最大32点）
    if (dist >= 0.015 && swipePoints.length < 32) {
      swipePoints.push({ nx: coords.nx, ny: coords.ny });
    }
  });

  function finishPointer(e, canceled) {
    if (!pointerActive || e.pointerId !== activePointerId) return;
    e.preventDefault();
    pointerActive = false;
    activePointerId = null;

    if (canceled || !isAuthenticated) {
      swipePoints = [];
      return;
    }

    const elapsed = Math.round(performance.now() - pointerDownTime);
    const moveDistPx = Math.hypot(e.clientX - startClientX, e.clientY - startClientY);
    const endCoords = getNormalizedCoords(e.clientX, e.clientY);
    const startPt = swipePoints[0];

    if (moveDistPx < 10) {
      if (elapsed >= 450) {
        sendJson({
          type: 'long_press',
          nx: startPt.nx,
          ny: startPt.ny,
          duration: Math.min(elapsed, 2000)
        });
      } else {
        sendJson({
          type: 'tap',
          nx: startPt.nx,
          ny: startPt.ny
        });
      }
    } else {
      const last = swipePoints[swipePoints.length - 1];
      if (last.nx !== endCoords.nx || last.ny !== endCoords.ny) {
        swipePoints.push({ nx: endCoords.nx, ny: endCoords.ny });
      }
      sendJson({
        type: 'swipe',
        points: swipePoints,
        duration: Math.min(Math.max(elapsed, 180), 1500)
      });
    }

    swipePoints = [];
  }

  canvas.addEventListener('pointerup', (e) => finishPointer(e, false));
  canvas.addEventListener('pointercancel', (e) => finishPointer(e, true));

  // マウスホイール上下スクロール → 画面中央での上下スワイプ変換
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!isAuthenticated) return;

    wheelAccumY += e.deltaY;
    if (wheelTimer) return;

    wheelTimer = setTimeout(() => {
      const delta = wheelAccumY;
      wheelAccumY = 0;
      wheelTimer = null;

      if (Math.abs(delta) < 4) return;
      // 下にホイール(delta > 0) = 画面を下へスクロール = 指を下から上へスワイプ
      const step = Math.min(Math.max(Math.abs(delta) / 600, 0.14), 0.35);
      const y1 = delta > 0 ? 0.5 + step / 2 : 0.5 - step / 2;
      const y2 = delta > 0 ? 0.5 - step / 2 : 0.5 + step / 2;

      sendJson({
        type: 'swipe',
        points: [
          { nx: 0.5, ny: Number(y1.toFixed(4)) },
          { nx: 0.5, ny: Number(y2.toFixed(4)) }
        ],
        duration: 240
      });
    }, 65);
  }, { passive: false });

  // フォーカス管理（サイドバーの入力欄をクリックした場合は直接入力を解除）
  document.addEventListener('pointerdown', (e) => {
    if (e.target !== canvas && e.target !== imeProxy) {
      updateKeyboardFocusUi(false);
    }
  });

  // キャンバス自身がフォーカスされている状態での物理キーボード入力をプロキシへ橋渡し
  canvas.addEventListener('keydown', (e) => {
    if (!isAuthenticated || !isStageFocused) return;
    if (SPECIAL_KEYS.has(e.key)) {
      e.preventDefault();
      sendJson({ type: 'key', key: e.key });
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      imeProxy.focus({ preventScroll: true });
    }
  });

  // IMEプロキシによる物理キーボード直接入力（日本語IME確定・特殊キー対応）
  imeProxy.addEventListener('compositionstart', () => {
    isImeComposing = true;
    justComposed = false;
  });

  imeProxy.addEventListener('compositionend', (e) => {
    isImeComposing = false;
    justComposed = true;
    const text = e.data || imeProxy.value;
    imeProxy.value = '';
    if (text && isAuthenticated) {
      sendJson({ type: 'text', text, submit: false });
    }
    setTimeout(() => {
      justComposed = false;
    }, 0);
  });

  imeProxy.addEventListener('input', (e) => {
    if (isImeComposing || e.isComposing) return;
    if (justComposed) {
      imeProxy.value = '';
      justComposed = false;
      return;
    }
    const text = imeProxy.value;
    imeProxy.value = '';
    if (text && isAuthenticated) {
      sendJson({ type: 'text', text, submit: false });
    }
  });

  imeProxy.addEventListener('keydown', (e) => {
    if (!isAuthenticated || !isStageFocused) return;
    if (isImeComposing || e.isComposing || e.keyCode === 229) return;

    if (SPECIAL_KEYS.has(e.key)) {
      e.preventDefault();
      imeProxy.value = '';
      sendJson({ type: 'key', key: e.key });
    }
  });

  // システムナビゲーションボタン
  navButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.getAttribute('data-nav');
      if (action) {
        sendJson({ type: 'nav', action });
      }
    });
  });

  // サイドバーの長文テキスト送信フォーム
  function sendText() {
    const text = textInput.value;
    if (!text) return;
    sendJson({
      type: 'text',
      text,
      submit: submitEnter.checked
    });
    textInput.value = '';
  }

  btnSendText.addEventListener('click', sendText);
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      sendText();
    }
  });

  function onSliderInput() {
    fpsVal.textContent = fpsSlider.value;
    qualityVal.textContent = qualitySlider.value;
    scaleVal.textContent = scaleSlider.value;
    clearTimeout(configDebounceTimer);
    configDebounceTimer = setTimeout(sendConfig, 200);
  }

  fpsSlider.addEventListener('input', onSliderInput);
  qualitySlider.addEventListener('input', onSliderInput);
  scaleSlider.addEventListener('input', onSliderInput);

  btnConnect.addEventListener('click', connect);
  btnDisconnect.addEventListener('click', disconnect);
})();
