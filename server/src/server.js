const express = require('express');
const http = require('http');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const signalRoutes = require('./routes/signal');
const authRoutes = require('./routes/auth');
const store = require('./store');
const { sanitizeDevice } = require('./store');
const discovery = require('./discovery');

const app = express();
// Trust X-Forwarded-For only from the local dev proxy, so req.ip is the real client.
app.set('trust proxy', 'loopback');
const PORT = Number(process.env.PORT) || 3001;
const CLIENT_PORT = Number(process.env.CLIENT_PORT) || 5173;
const PING_INTERVAL_MS = 30000;

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'FileUp P2P Signaling Server',
    uptime: process.uptime(),
    activeDevices: store.listDevices().length,
    activeSessions: store.listSessions().length
  });
});

// Addresses other devices on the LAN can use to open the app / reach this server.
app.get('/api/info', (req, res) => {
  const ips = discovery.getLocalIPs();
  res.json({
    hostname: require('os').hostname(),
    signalingPort: PORT,
    clientPort: CLIENT_PORT,
    lanIps: ips,
    appUrls: ips.map((ip) => `http://${ip}:${CLIENT_PORT}`)
  });
});

app.use('/api/auth', authRoutes);
app.use('/signal', signalRoutes);

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

function broadcastPeerList() {
  const payload = JSON.stringify({ type: 'peer-list', peers: store.listDevices() });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(payload);
  }
}

wss.on('connection', (ws, req) => {
  let currentDeviceId = null;
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const remoteIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  ws.on('message', (message) => {
    let data;
    try {
      data = JSON.parse(message.toString());
    } catch {
      return;
    }
    if (!data || typeof data.type !== 'string') return;

    switch (data.type) {
      case 'register': {
        const device = sanitizeDevice(data.device, remoteIp);
        if (!device) {
          ws.send(JSON.stringify({ type: 'error', error: 'Invalid device registration' }));
          return;
        }
        // A socket keeps one identity; switching ids frees the old one.
        if (currentDeviceId && currentDeviceId !== device.id) store.removeDevice(currentDeviceId, ws);
        currentDeviceId = device.id;

        const { replaced } = store.registerDevice(device, ws);
        if (replaced && replaced.readyState === 1) {
          // Same device id opened elsewhere (e.g. a second tab): newest connection wins.
          replaced.send(JSON.stringify({ type: 'replaced' }));
          replaced.close(4000, 'Replaced by a newer connection');
        }

        ws.send(JSON.stringify({
          type: 'registered',
          device,
          peers: store.listDevices(currentDeviceId)
        }));
        broadcastPeerList();
        break;
      }

      case 'heartbeat': {
        if (currentDeviceId && store.getSocket(currentDeviceId) === ws) store.touchDevice(currentDeviceId);
        break;
      }

      case 'offer':
      case 'answer':
      case 'ice-candidate': {
        // Relay as-is to the target; `from` is always the registered sender, never client-supplied.
        if (!currentDeviceId || store.getSocket(currentDeviceId) !== ws) break;
        const { to, ...payload } = data;
        const targetSocket = typeof to === 'string' ? store.getSocket(to) : null;
        if (targetSocket && targetSocket.readyState === 1) {
          targetSocket.send(JSON.stringify({ ...payload, from: currentDeviceId }));
        }
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    // Only evict the device if this socket is still the one registered for it.
    if (currentDeviceId && store.removeDevice(currentDeviceId, ws)) {
      broadcastPeerList();
    }
  });

  ws.on('error', (err) => {
    console.error(`[WebSocket Error] ${err.message}`);
  });
});

// Drop sockets that stopped answering pings (sleeping laptops, dropped Wi-Fi).
const pingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, PING_INTERVAL_MS);
wss.on('close', () => clearInterval(pingTimer));

discovery.start(PORT);

server.listen(PORT, '0.0.0.0', () => {
  const localIPs = discovery.getLocalIPs();
  console.log(`\n======================================================`);
  console.log(`  FILEUP P2P Signaling Server Running!`);
  console.log(`  Local:            http://localhost:${PORT}`);
  localIPs.forEach((ip) => {
    console.log(`  LAN Network:      http://${ip}:${PORT}`);
  });
  console.log(`  WebSocket Server: ws://0.0.0.0:${PORT}`);
  console.log(`  UDP Beacon:       Port 41234 (Auto-discovery)`);
  console.log(`======================================================\n`);
});
