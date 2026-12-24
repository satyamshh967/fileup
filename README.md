# FILEUP: Offline-First Peer-to-Peer File Sharing

Send files directly between devices on the same Wi-Fi, LAN or phone hotspot. No cloud storage, no relay servers and no internet connection needed. Open the app in a browser on each device, pick a device and send.

File data goes straight from one browser to the other over a WebRTC data channel. A small Node.js server on the network only introduces the devices to each other. It never sees file contents.

---

## TL;DR

- **What it is:** A web app for sending files directly between devices on the same network, with no cloud storage or internet needed.
- **What I built:** Device discovery and QR pairing, a WebRTC transfer engine with 60 KB chunks and backpressure, pause/resume that survives page reloads, and optional AES-256-GCM encryption.
- **Stack:** Node.js, WebRTC, TypeScript, React
- **Where to look first:** the Quick start below, then `client/src/services/webrtc.ts`.

---

## Features

**Finding devices**
- Every browser that opens the app connects to the signaling server and appears in **Nearby Devices** on all the others.
- **Pairing by QR code or link.** It carries the device id and the host's LAN address (not `localhost`), so a phone can scan and connect in one step.
- The server also broadcasts a UDP beacon (port 41234) and lists other servers it hears at `/signal/discovery`.

**Transfers**
- Direct WebRTC data channel in 60 KB chunks, with backpressure so large files don't flood memory.
- **The receiver accepts or declines** each incoming file.
- **Pause, resume and cancel** on both sides. Received chunks are written to IndexedDB as they arrive. A transfer interrupted by a dropped connection or a page reload resumes from the missing chunks instead of starting over.
- **Verified delivery.** The sender computes a SHA-256 checksum, the receiver checks the reassembled file against it, and the sender is told the result.
- Two devices can send to each other at the same moment, and several devices can be selected at once.

**Optional**
- **End-to-end encryption:** AES-256-GCM. The key is derived from a passphrase both people know (PBKDF2, 250,000 iterations, new salt per transfer). The receiver is asked for the passphrase, and a wrong one is refused before any data is sent.
- **Compression:** gzip in the browser before sending. It is skipped for formats that are already compressed (images, video, archives) and when it would save less than 5%. The receiver gets the original file back.

**Library**
- Received files are kept in the browser (IndexedDB) and survive reloads. They appear in **My Drive**, **Shared with me** and **Recent**, with image previews and checksums.

**Accounts (optional)**
- **Offline Guest** mode needs no account.
- Accounts are stored on your own server: PBKDF2-SHA256 with 600,000 iterations, rate-limited sign-in, and sessions that expire after 30 days.
- An account used on a device before can still sign in there when the server is down. The device keeps only a salted hash, never the password.

---

## Quick start

Requires **Node.js 18 or newer**.

```bash
npm run setup     # first time: installs server and client dependencies
npm run dev       # starts the signaling server (3001) and the web app (5173)
```

On Windows you can also double-click `scripts\start-all.bat`.

Then:
- **This computer:** open http://localhost:5173
- **Other devices on the same network:** open the `Network` address printed by the client (for example `http://192.168.1.15:5173`), or scan the pairing QR code from the app's header.

Press Ctrl+C to stop everything.

### Good to know
- **Encryption and the camera QR scanner need a secure page** (HTTPS or `localhost`); this is a browser rule. Other devices that open the app over plain `http://<LAN-IP>` can send and receive normally, but can't encrypt or scan.
- No STUN/TURN servers are used, so both devices must be able to reach each other directly (same network).
- Both browsers must stay open while a transfer runs. If one closes, the transfer resumes from where it stopped once both are back.
- Received files count against the browser's storage quota. The sidebar shows how much is used.

---

## Scripts

| Command | What it does |
|---|---|
| `npm run setup` | Install server and client dependencies |
| `npm run dev` | Server and client together (`-- --compression` also starts the Python service) |
| `npm run start:server` / `start:client` | Run one part on its own |
| `npm run build` | Production build of the client into `client/dist` |
| `npm run typecheck` | TypeScript check of the client |
| `npm test` | Signaling smoke test (server must be running) |
| `npm run test:auth` | Account API test (creates a throwaway account; the output says how to remove it) |
| `npm run test:compression` | Tests for the optional Python service |
| `node scripts/reset-password.js <user>` | Change a password, or `--delete <user>`, `--list` (stop the server first) |

Account data lives in `server/data/` (`users.json`, `sessions.json`). It is git-ignored and must never be committed.

---

## Architecture

```
 Browser A                                                   Browser B
+---------------------------+   WebRTC data channel    +---------------------------+
| React app                 | <======================> | React app                 |
|  - transfer engine        |   file chunks, direct    |  - transfer engine        |
|  - IndexedDB chunk store  |   (never via a server)   |  - IndexedDB chunk store  |
|  - SHA-256, AES-GCM, gzip |                          |  - SHA-256, AES-GCM, gzip |
+-------------+-------------+                          +-------------+-------------+
              |  WebSocket: register, peer list,                     |
              |  offer / answer / ICE candidates                     |
              v                                                      v
        +---------------------------------------------------------------+
        | Node.js signaling server (port 3001)                          |
        |  - device registry, relays signaling between devices          |
        |  - accounts API (/api/auth)                                   |
        |  - UDP beacon on port 41234                                   |
        +---------------------------------------------------------------+
```

The server relays signaling only between registered WebSocket connections and stamps each message with the real sender, so a device can't pretend to be another one.

### Transfer protocol

Control messages are JSON on the data channel; file data is binary frames of `[id length][transfer id][chunk index][payload]` (see `client/src/services/protocol.ts`).

```
sender                                   receiver
  MANIFEST (name, size, chunks, crypto) ->
                                         <- ACCEPT (chunks already held) | REJECT
  chunks ...                             ->
  PAUSE / RESUME / CANCEL               <->
  COMPLETE (SHA-256)                     ->
                                         <- RECEIVED (ok | error)
```

### Server API

| Endpoint | Description |
|---|---|
| `GET /api/health` | Status, uptime, number of online devices |
| `GET /api/info` | Hostname, ports and LAN addresses (used to build pairing links) |
| `POST /api/auth/register`, `/login`, `/logout`, `GET /api/auth/me` | Accounts |
| `GET /signal/peers` | Devices currently online |
| `GET /signal/discovery` | Other servers heard via the UDP beacon |
| WebSocket `/` | `register`, `heartbeat`, `offer`, `answer`, `ice-candidate` → server sends `registered`, `peer-list`, `replaced` |

### Project layout

```
client/                React + Vite + TypeScript + Tailwind web app
  src/services/        webrtc (transfer engine), protocol, signaling, storage (IndexedDB),
                       crypto, compression, auth
  src/components/      UI
server/                Express + ws signaling server, accounts, UDP discovery
scripts/               dev launcher, tests, account maintenance
python-compression/    Optional standalone compression/checksum service (port 5050);
                       the web app compresses in the browser and does not need it
```

---

## Resume highlights
- **WebRTC peer-to-peer transfer engine:** direct browser-to-browser data channels with binary framing, backpressure, offer-collision handling and automatic recovery of stalled connections.
- **Offline-first design:** chunks persisted to IndexedDB for pause/resume across reloads, end-to-end SHA-256 verification, optional AES-256-GCM encryption and in-browser compression; works on a LAN with no internet.

## License

MIT. See [LICENSE](LICENSE).
