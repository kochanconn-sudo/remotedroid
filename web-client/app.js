'use strict';

(() => {
  const serverUrlInput = document.getElementById('serverUrl');
  const roomIdInput = document.getElementById('roomId');
  const passcodeInput = document.getElementById('passcode');
  const btnConnect = document.getElementById('btnConnect');
  const btnDisconnect = document.getElementById('btnDisconnect');
  const errorBox = document.getElementById('errorBox');
  const connBadge = document.getElementById('connBadge');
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

  let pointerActive = false;
  let startScreenX = 0;
  let startScreenY = 0;
  let startClientX = 0;
  let startClientY = 0;
  let pointerDownTime = 0;
  let configDebounceTimer = null;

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

  function mapToDeviceCoords(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const normX = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    const normY = Math.min(Math.max((clientY - rect.top) / rect.height, 0), 1);
    return {
      x: Math.round(normX * realWidth),
      y: Math.round(normY * realHeight)
    };
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (!isAuthenticated || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    pointerActive = true;
    pointerDownTime = performance.now();
    startClientX = e.clientX;
    startClientY = e.clientY;
    const coords = mapToDeviceCoords(e.clientX, e.clientY);
    startScreenX = coords.x;
    startScreenY = coords.y;
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!pointerActive || !isAuthenticated) return;
    pointerActive = false;
    const elapsed = Math.round(performance.now() - pointerDownTime);
    const moveDist = Math.hypot(e.clientX - startClientX, e.clientY - startClientY);
    const endCoords = mapToDeviceCoords(e.clientX, e.clientY);

    if (moveDist < 12) {
      if (elapsed >= 450) {
        sendJson({
          type: 'long_press',
          x: startScreenX,
          y: startScreenY,
          duration: Math.min(elapsed, 2000)
        });
      } else {
        sendJson({
          type: 'tap',
          x: startScreenX,
          y: startScreenY
        });
      }
    } else {
      sendJson({
        type: 'swipe',
        x1: startScreenX,
        y1: startScreenY,
        x2: endCoords.x,
        y2: endCoords.y,
        duration: Math.min(Math.max(elapsed, 120), 1500)
      });
    }
  });

  canvas.addEventListener('pointercancel', () => {
    pointerActive = false;
  });

  navButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.getAttribute('data-nav');
      if (action) {
        sendJson({ type: 'nav', action });
      }
    });
  });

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
