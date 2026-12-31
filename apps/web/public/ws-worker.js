const ports = new Set();
let socket = null;
let desiredConnected = false;
let currentSinceSeq = 0;
let reconnectTimer = null;
let attempt = 0;
let heartbeatTimer = null;
let pongTimer = null;
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;

function broadcast(payload) {
  for (const port of ports) {
    try {
      port.postMessage(payload);
    } catch {
      ports.delete(port);
    }
  }
}

function clearTimers() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pongTimer !== null) {
    clearTimeout(pongTimer);
    pongTimer = null;
  }
}

function sendPing(targetSocket) {
  if (!targetSocket || socket !== targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
    return;
  }
  try {
    targetSocket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
  } catch {
    try {
      targetSocket.close();
    } catch {
      // Ignore already-closed sockets
    }
    return;
  }
  if (pongTimer === null) {
    pongTimer = setTimeout(() => {
      pongTimer = null;
      if (socket !== targetSocket) return;
      try {
        targetSocket.close();
      } catch {
        // Ignore already-closed sockets
      }
    }, PONG_TIMEOUT_MS);
  }
}

function scheduleReconnect() {
  if (!desiredConnected || ports.size === 0) return;
  if (reconnectTimer !== null) return;
  const base = Math.min(30_000, 600 * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * 400);
  attempt = Math.min(attempt + 1, 6);
  broadcast({ type: 'ws_status', status: 'reconnecting' });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void openConnection();
  }, base + jitter);
}

async function openConnection() {
  if (!desiredConnected || ports.size === 0) return;
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  clearTimers();
  broadcast({ type: 'ws_status', status: 'connecting' });

  let ticketPayload;
  try {
    const res = await fetch('/api/ws-ticket', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (res.status === 401 || res.status === 403) {
      desiredConnected = false;
      broadcast({ type: 'auth_required' });
      broadcast({ type: 'ws_status', status: 'disconnected' });
      return;
    }
    if (!res.ok) {
      scheduleReconnect();
      return;
    }
    ticketPayload = await res.json();
  } catch {
    scheduleReconnect();
    return;
  }

  const proto = self.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl =
    proto +
    '//' +
    self.location.host +
    '/ws?since_seq=' +
    encodeURIComponent(String(currentSinceSeq)) +
    '&ticket=' +
    encodeURIComponent(String(ticketPayload.ticket || ''));

  try {
    socket = new WebSocket(wsUrl);
  } catch {
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    attempt = 0;
    broadcast({ type: 'ws_status', status: 'connected' });
    const liveSocket = socket;
    heartbeatTimer = setInterval(() => {
      sendPing(liveSocket);
    }, PING_INTERVAL_MS);
  };

  socket.onmessage = (event) => {
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
    try {
      const frame = JSON.parse(String(event.data));
      if (frame && frame.kind === 'event' && frame.event && typeof frame.event.seq === 'number') {
        if (frame.event.seq > currentSinceSeq) {
          currentSinceSeq = frame.event.seq;
        }
      }
      broadcast({ type: 'ws_frame', frame });
    } catch {
      // Ignore unparseable frames
    }
  };

  socket.onclose = (event) => {
    clearTimers();
    socket = null;
    if (event.code === 4410 || event.reason === 'cursor_expired') {
      broadcast({ type: 'cursor_expired' });
    }
    if (desiredConnected && ports.size > 0) {
      scheduleReconnect();
    } else {
      broadcast({ type: 'ws_status', status: 'disconnected' });
    }
  };

  socket.onerror = () => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close();
    }
  };
}

self.onconnect = (event) => {
  const port = event.ports[0];
  if (!port) return;
  ports.add(port);

  port.onmessage = (msg) => {
    const data = msg.data || {};
    if (data.type === 'connect') {
      if (typeof data.sinceSeq === 'number') {
        if (data.sinceSeq > currentSinceSeq) {
          currentSinceSeq = data.sinceSeq;
        } else if (data.sinceSeq < currentSinceSeq) {
          // A newly attached tab is behind the shared socket's cursor; ask it to replay the
          // missed event_log range so its SyncCursorTracker does not stall on the next live seq.
          port.postMessage({ type: 'gap_hint', sinceSeq: data.sinceSeq });
        }
      }
      desiredConnected = true;
      void openConnection();
      return;
    }
    if (data.type === 'set_since_seq' && typeof data.sinceSeq === 'number') {
      currentSinceSeq = Math.max(0, data.sinceSeq);
      return;
    }
    if (data.type === 'check_connection') {
      if (typeof data.sinceSeq === 'number' && data.sinceSeq > currentSinceSeq) {
        currentSinceSeq = data.sinceSeq;
      }
      desiredConnected = true;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        attempt = 0;
        clearTimers();
        void openConnection();
      } else {
        sendPing(socket);
      }
      return;
    }
    if (data.type === 'reconnect') {
      if (typeof data.sinceSeq === 'number' && data.sinceSeq > currentSinceSeq) {
        currentSinceSeq = data.sinceSeq;
      }
      desiredConnected = true;
      attempt = 0;
      clearTimers();
      if (socket) {
        const prev = socket;
        socket = null;
        try {
          prev.close();
        } catch {
          // Ignore close errors
        }
      }
      void openConnection();
      return;
    }
    if (data.type === 'disconnect') {
      desiredConnected = false;
      clearTimers();
      if (socket) {
        socket.close();
        socket = null;
      }
      broadcast({ type: 'ws_status', status: 'disconnected' });
      return;
    }
    if (data.type === 'detach') {
      ports.delete(port);
      if (ports.size === 0) {
        desiredConnected = false;
        clearTimers();
        if (socket) {
          socket.close();
          socket = null;
        }
      }
    }
  };

  port.start();
  port.postMessage({
    type: 'ws_status',
    status: socket && socket.readyState === WebSocket.OPEN ? 'connected' : 'disconnected',
  });
};
