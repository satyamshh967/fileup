#!/usr/bin/env node
/**
 * Signaling smoke test. Needs the server running (npm run start:server).
 *
 * Connects two fake devices over WebSocket and checks registration, the peer
 * list, offer/answer/ICE relay, that a sender cannot spoof `from`, and that a
 * second connection with the same device id replaces the first.
 * Optionally pings the Python compression service if it is running.
 *
 *   node scripts/test-p2p.js [http://host:3001]
 */

const path = require('path');

const SERVER = (process.argv[2] || process.env.SIGNAL_URL || 'http://127.0.0.1:3001').replace(/\/$/, '');
const WS_URL = SERVER.replace(/^http/, 'ws');
const PYTHON_SERVICE = process.env.COMPRESSION_URL || 'http://127.0.0.1:5050';

// Node 22+ ships a WebSocket client; older versions use the server's `ws` package.
const WebSocketImpl = globalThis.WebSocket || require(path.join(__dirname, '..', 'server', 'node_modules', 'ws'));

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

/** A fake device: a socket plus a queue of the messages it has received. */
function connect(device) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(WS_URL);
    const inbox = [];
    const waiters = [];
    const timer = setTimeout(() => reject(new Error(`Could not connect to ${WS_URL}`)), 5000);

    const client = {
      ws,
      inbox,
      closed: null,
      send: (msg) => ws.send(JSON.stringify(msg)),
      /** Resolves with the next message matching `pred`, or null after `ms`. */
      next(pred, ms = 3000) {
        const idx = inbox.findIndex(pred);
        if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
        return new Promise((res) => {
          const w = { pred, res };
          waiters.push(w);
          setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) {
              waiters.splice(i, 1);
              res(null);
            }
          }, ms);
        });
      },
      close: () => ws.close()
    };

    ws.onopen = () => {
      clearTimeout(timer);
      client.send({ type: 'register', device });
      resolve(client);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`Could not connect to ${WS_URL}. Is the server running?`));
    };
    ws.onclose = (ev) => {
      client.closed = ev.code;
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      const w = waiters.find((x) => x.pred(msg));
      if (w) {
        waiters.splice(waiters.indexOf(w), 1);
        w.res(msg);
      } else {
        inbox.push(msg);
      }
    };
  });
}

async function main() {
  console.log(`Signaling smoke test against ${SERVER}\n`);
  const suffix = Date.now().toString(36);
  const devA = { id: `test_a_${suffix}`, name: 'Test Laptop', type: 'desktop', browser: 'Chrome', os: 'Windows' };
  const devB = { id: `test_b_${suffix}`, name: 'Test Phone', type: 'mobile', browser: 'Safari', os: 'iOS' };

  const health = await fetch(`${SERVER}/api/health`).then((r) => r.json());
  check('health endpoint', health.status === 'ok');

  const a = await connect(devA);
  const b = await connect(devB);
  try {
    const regA = await a.next((m) => m.type === 'registered');
    const regB = await b.next((m) => m.type === 'registered');
    check('both devices registered', !!regA && !!regB);
    check('registration echoes no email/user secrets', regA && !JSON.stringify(regA).includes('@'));

    const peers = await fetch(`${SERVER}/signal/peers?exclude=${devA.id}`).then((r) => r.json());
    check('peer list includes the other device', peers.peers.some((p) => p.id === devB.id));

    // Offer A -> B, with a forged `from`: the server must overwrite it.
    a.send({ type: 'offer', to: devB.id, from: 'someone_else', sdp: { type: 'offer', sdp: 'v=0' }, session: 's1' });
    const offer = await b.next((m) => m.type === 'offer');
    check('offer relayed', !!offer && offer.sdp && offer.sdp.sdp === 'v=0');
    check('forged sender replaced by real one', offer && offer.from === devA.id, offer && offer.from);

    b.send({ type: 'answer', to: devA.id, sdp: { type: 'answer', sdp: 'v=0' } });
    const answer = await a.next((m) => m.type === 'answer');
    check('answer relayed', !!answer && answer.from === devB.id);

    a.send({ type: 'ice-candidate', to: devB.id, candidate: { candidate: 'candidate:1 1 UDP 1 10.0.0.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    const ice = await b.next((m) => m.type === 'ice-candidate');
    check('ICE candidate relayed', !!ice && ice.from === devA.id);

    const legacy = await fetch(`${SERVER}/signal/offer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: devA.id, to: devB.id, sdp: {} })
    });
    check('unauthenticated REST relay is gone', legacy.status === 404, `HTTP ${legacy.status}`);

    // Same device id connects again (e.g. a second tab): the old socket is told and closed.
    const a2 = await connect(devA);
    const replaced = await a.next((m) => m.type === 'replaced');
    check('older connection for same id is replaced', !!replaced);
    await a2.next((m) => m.type === 'registered');
    b.send({ type: 'offer', to: devA.id, sdp: { type: 'offer', sdp: 'v=1' } });
    check('messages go to the newest connection', !!(await a2.next((m) => m.type === 'offer')));
    a2.close();
  } finally {
    a.close();
    b.close();
  }

  try {
    const py = await fetch(`${PYTHON_SERVICE}/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.json());
    console.log(`\n  (optional) Python compression service is up: ${JSON.stringify(py)}`);
  } catch {
    console.log(`\n  (optional) Python compression service not running at ${PYTHON_SERVICE}; skipped`);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll signaling checks passed');
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  console.error(`\nFAIL: ${err.message}`);
  process.exitCode = 1;
});
