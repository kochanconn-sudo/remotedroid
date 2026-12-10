'use strict';

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const AUTH_TIMEOUT_MS = 10000;
const HEARTBEAT_INTERVAL_MS = 25000;
const MAX_BUFFERED_BYTES = 512 * 1024;
const MAX_AUTH_FAILURES = 5;
const LOCKOUT_MS = 60000;

// roomId -> { tokenHash: Buffer, host: WebSocket | null, client: WebSocket | null, createdAt: number }
const rooms = new Map();
// ip -> { count: number, lockedUntil: number }
const authFailures = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest();
}

function safeEqualHash(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const entry = authFailures.get(ip);
  if (!entry) return false;
  if (Date.now() < entry.lockedUntil) return true;
  if (entry.lockedUntil > 0) {
    authFailures.delete(ip);
  }
  return false;
}

function recordAuthFailure(ip) {
  const entry = authFailures.get(ip) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= MAX_AUTH_FAILURES) {
    entry.lockedUntil = Date.now() + LOCKOUT_MS;
  }
  authFailures.set(ip, entry);
}

function clearAuthFailure(ip) {
  authFailures.delete(ip);
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'ok', activeRooms: rooms.size, timestamp: Date.now() }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 4 * 1024 * 1024
});

wss.on('connection', (ws, req) => {
  const ip = getClientIp(req);
  ws.isAlive = true;
  ws.authenticated = false;
  ws.role = null;
  ws.roomId = null;

  if (isRateLimited(ip)) {
    sendJson(ws, { type: 'auth_error', message: '認証失敗が多すぎます。1分後に再試行してください。' });
    ws.close(4029, 'Too Many Requests');
    return;
  }

  const authTimer = setTimeout(() => {
    if (!ws.authenticated) {
      sendJson(ws, { type: 'auth_error', message: '認証がタイムアウトしました。' });
      ws.close(4008, 'Auth Timeout');
    }
  }, AUTH_TIMEOUT_MS);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data, isBinary) => {
    if (!ws.authenticated) {
      if (isBinary) {
        ws.close(4003, 'Auth Required');
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        sendJson(ws, { type: 'auth_error', message: '不正なJSON形式です。' });
        ws.close(4000, 'Invalid JSON');
        return;
      }

      if (msg.type !== 'auth' || !msg.roomId || !msg.token || !['host', 'client'].includes(msg.role)) {
        sendJson(ws, { type: 'auth_error', message: '認証パラメータが不足しています。' });
        ws.close(4001, 'Invalid Auth Payload');
        return;
      }

      const roomId = String(msg.roomId).trim();
      const token = String(msg.token);
      if (roomId.length < 3 || roomId.length > 64 || token.length < 4 || token.length > 128) {
        sendJson(ws, { type: 'auth_error', message: 'ルームIDは3文字以上、パスコードは4文字以上必要です。' });
        ws.close(4001, 'Invalid Credentials Format');
        return;
      }

      const incomingHash = hashToken(token);
      let room = rooms.get(roomId);

      if (msg.role === 'host') {
        if (room && room.host && room.host.readyState === WebSocket.OPEN) {
          if (!safeEqualHash(room.tokenHash, incomingHash)) {
            recordAuthFailure(ip);
            sendJson(ws, { type: 'auth_error', message: 'このルームIDは別のパスコードで使用中です。' });
            ws.close(4003, 'Room Occupied');
            return;
          }
          room.host.close(4009, 'Replaced by new host');
        }

        if (!room) {
          room = { tokenHash: incomingHash, host: null, client: null, createdAt: Date.now() };
          rooms.set(roomId, room);
        } else {
          room.tokenHash = incomingHash;
        }

        room.host = ws;
        ws.authenticated = true;
        ws.role = 'host';
        ws.roomId = roomId;
        clearTimeout(authTimer);
        clearAuthFailure(ip);

        const clientOnline = Boolean(room.client && room.client.readyState === WebSocket.OPEN);
        sendJson(ws, { type: 'auth_ok', role: 'host', roomId, clientOnline });
        if (clientOnline) {
          sendJson(room.client, { type: 'peer_status', hostOnline: true });
        }
        return;
      }

      // msg.role === 'client'
      if (!room || !room.host || room.host.readyState !== WebSocket.OPEN) {
        sendJson(ws, { type: 'auth_error', message: 'ホスト（Android端末）がオンラインではありません。' });
        ws.close(4004, 'Host Offline');
        return;
      }

      if (!safeEqualHash(room.tokenHash, incomingHash)) {
        recordAuthFailure(ip);
        sendJson(ws, { type: 'auth_error', message: 'パスコードが正しくありません。' });
        ws.close(4001, 'Invalid Passcode');
        return;
      }

      if (room.client && room.client.readyState === WebSocket.OPEN) {
        room.client.close(4009, 'Replaced by new client');
      }

      room.client = ws;
      ws.authenticated = true;
      ws.role = 'client';
      ws.roomId = roomId;
      clearTimeout(authTimer);
      clearAuthFailure(ip);

      sendJson(ws, { type: 'auth_ok', role: 'client', roomId, hostOnline: true });
      sendJson(room.host, { type: 'peer_status', clientOnline: true });
      return;
    }

    // 認証済みメッセージの中継
    const room = rooms.get(ws.roomId);
    if (!room) return;

    if (isBinary) {
      if (ws.role === 'host' && room.client && room.client.readyState === WebSocket.OPEN) {
        if (room.client.bufferedAmount <= MAX_BUFFERED_BYTES) {
          room.client.send(data, { binary: true });
        }
      }
      return;
    }

    const text = data.toString('utf8');
    try {
      const parsed = JSON.parse(text);
      if (parsed.type === 'ping') {
        sendJson(ws, { type: 'pong', ts: Date.now() });
        return;
      }
    } catch {
      return;
    }

    if (ws.role === 'client' && room.host && room.host.readyState === WebSocket.OPEN) {
      room.host.send(text);
    } else if (ws.role === 'host' && room.client && room.client.readyState === WebSocket.OPEN) {
      room.client.send(text);
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (!ws.roomId) return;
    const room = rooms.get(ws.roomId);
    if (!room) return;

    if (ws.role === 'host' && room.host === ws) {
      room.host = null;
      if (room.client && room.client.readyState === WebSocket.OPEN) {
        sendJson(room.client, { type: 'peer_status', hostOnline: false });
      }
    } else if (ws.role === 'client' && room.client === ws) {
      room.client = null;
      if (room.host && room.host.readyState === WebSocket.OPEN) {
        sendJson(room.host, { type: 'peer_status', clientOnline: false });
      }
    }

    if (!room.host && !room.client) {
      rooms.delete(ws.roomId);
    }
  });

  ws.on('error', () => {
    ws.terminate();
  });
});

const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    ws.ping();
  });
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

server.listen(PORT, () => {
  console.log(`RemoteDroid Relay Server listening on port ${PORT}`);
});
