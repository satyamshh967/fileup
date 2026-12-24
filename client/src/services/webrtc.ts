/**
 * WebRTC transfer engine.
 *
 * Connections
 *  - One RTCPeerConnection per peer with a pre-negotiated data channel (id 0), so both
 *    sides own the same channel and either side can (re)connect.
 *  - "Perfect negotiation": one side is polite (lower device id). Offer collisions are
 *    resolved instead of throwing, so two devices sending to each other at once is safe.
 *  - Every signaling message carries this page's `session` and the sending connection's
 *    `conn` id. When either changes on the other side (it reloaded, or replaced a stalled
 *    connection) our side is rebuilt to match, and messages for an old connection are dropped.
 *  - A connection that makes no progress for a few seconds is replaced (see connect()).
 *  - No STUN/TURN servers: on a LAN the browser's host candidates are enough, and nothing
 *    is sent to third parties.
 *
 * Transfers — see protocol.ts for the message flow. Data-channel messages are handled
 * strictly in order per peer, so COMPLETE is never processed before the chunks sent ahead
 * of it have been stored.
 */

import { Transfer, TransferManifest, TransferStatus } from '../types';
import { signalingService } from './signaling';
import { storageService } from './storage';
import { cryptoService } from './crypto';
import { CHUNK_SIZE, ControlMessage, decodeFrame, encodeFrame, parseControlMessage } from './protocol';

const BUFFER_HIGH = 1024 * 1024;
const BUFFER_LOW = 256 * 1024;
const CONNECT_TIMEOUT_MS = 20_000;
// A healthy LAN connection opens in well under a second. If ICE hasn't even started
// after this long, the connection is replaced (polite side waits twice as long).
const STALL_MS = 4_000;
const PROGRESS_INTERVAL_MS = 200;

const RTC_CONFIG: RTCConfiguration = { iceServers: [] };

export interface WebRTCCallbacks {
  onTransferUpdate: (transfer: Transfer) => void;
  /** Receiver: a verified file is ready. */
  onFileReceived?: (transfer: Transfer, file: File) => void;
}

export interface SendOptions {
  encrypt: boolean;
  compression?: TransferManifest['compression'];
}

interface PeerState {
  pc: RTCPeerConnection;
  channel: RTCDataChannel;
  /** Id of this RTCPeerConnection, sent with every signaling message. */
  conn: string;
  createdAt: number;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  remoteSession?: string;
  remoteConn?: string;
  openWaiters: Array<{ resolve: (c: RTCDataChannel) => void; reject: (e: Error) => void }>;
  inbox: Promise<void>;
}

interface Outgoing {
  transfer: Transfer;
  file: File;
  manifest: TransferManifest;
  key?: CryptoKey;
  checksum: Promise<string>;
  running: boolean;
  stop: null | 'paused' | 'cancelled';
  userPaused: boolean;
  acceptWaiter?: { resolve: (indices: number[]) => void; reject: (e: Error) => void };
}

interface Incoming {
  transfer: Transfer;
  manifest: TransferManifest;
  key?: CryptoKey;
  received: Set<number>;
  accepted: boolean;
  sessionStart: number;
  sessionBytes: number;
}

const ACTIVE: TransferStatus[] = ['pending', 'transferring', 'verifying'];
const FINISHED: TransferStatus[] = ['completed', 'failed', 'cancelled'];

function randomId(bytes = 6): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function percent(done: number, total: number): number {
  return total === 0 ? 100 : Math.min(100, Math.floor((done / total) * 100));
}

export function isSecureCryptoAvailable(): boolean {
  return typeof crypto !== 'undefined' && !!crypto.subtle;
}

export class WebRTCManager {
  private readonly session = randomId(8);
  private readonly peers = new Map<string, PeerState>();
  private readonly signalChains = new Map<string, Promise<void>>();
  private readonly connecting = new Map<string, Promise<RTCDataChannel>>();
  private readonly outgoing = new Map<string, Outgoing>();
  private readonly incoming = new Map<string, Incoming>();
  private readonly lastEmit = new Map<string, number>();
  private readonly unsubscribers: Array<() => void> = [];
  private localName = '';

  constructor(private readonly localDeviceId: string, private readonly callbacks: WebRTCCallbacks) {
    this.unsubscribers.push(
      signalingService.on('offer', (d) => this.enqueueSignal(d.from, () => this.onDescription(d))),
      signalingService.on('answer', (d) => this.enqueueSignal(d.from, () => this.onDescription(d))),
      signalingService.on('ice-candidate', (d) => this.enqueueSignal(d.from, () => this.onCandidate(d)))
    );
  }

  setLocalName(name: string) {
    this.localName = name;
  }

  destroy() {
    this.unsubscribers.splice(0).forEach((u) => u());
    for (const peerId of Array.from(this.peers.keys())) this.closePeer(peerId, 'App closed');
  }

  /* ------------------------------------------------------------------ */
  /* Connection management                                               */
  /* ------------------------------------------------------------------ */

  private enqueueSignal(peerId: string, task: () => Promise<void>) {
    if (!peerId) return;
    const prev = this.signalChains.get(peerId) ?? Promise.resolve();
    const next = prev.then(task).catch((err) => console.warn(`[WebRTC] Signaling error with ${peerId}:`, err));
    this.signalChains.set(peerId, next);
  }

  /**
   * The connection state for a peer, created if needed. `remote` is the sender of the
   * signaling message being handled: if it comes from a different page or connection than
   * the one ours is paired with, ours is rebuilt to pair with the new one.
   */
  private getPeer(peerId: string, remote?: { session?: string; conn?: string }): PeerState {
    let peer = this.peers.get(peerId);
    if (peer && remote?.session && peer.remoteSession && peer.remoteSession !== remote.session) {
      peer = this.resetPeer(peerId, 'Device reconnected');
    } else if (peer && remote?.conn && peer.remoteConn && peer.remoteConn !== remote.conn) {
      peer = this.resetPeer(peerId, 'Reconnecting');
    }
    if (peer && (peer.pc.connectionState === 'failed' || peer.pc.connectionState === 'closed')) {
      peer = this.resetPeer(peerId, 'Connection failed');
    }
    if (peer) {
      if (remote?.session) peer.remoteSession = remote.session;
      if (remote?.conn) peer.remoteConn = remote.conn;
      return peer;
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const channel = pc.createDataChannel('fileup', { negotiated: true, id: 0, ordered: true });
    channel.binaryType = 'arraybuffer';

    const state: PeerState = {
      pc,
      channel,
      conn: randomId(6),
      createdAt: Date.now(),
      polite: this.localDeviceId < peerId,
      makingOffer: false,
      ignoreOffer: false,
      remoteSession: remote?.session,
      remoteConn: remote?.conn,
      openWaiters: [],
      inbox: Promise.resolve()
    };
    this.peers.set(peerId, state);
    const signal = (msg: Record<string, unknown>) =>
      signalingService.send({ ...msg, to: peerId, session: this.session, conn: state.conn });

    pc.onicecandidate = ({ candidate }) => {
      if (candidate && this.peers.get(peerId) === state) signal({ type: 'ice-candidate', candidate });
    };

    pc.onnegotiationneeded = async () => {
      try {
        state.makingOffer = true;
        await pc.setLocalDescription();
        if (this.peers.get(peerId) === state) signal({ type: 'offer', sdp: pc.localDescription });
      } catch (err) {
        console.warn('[WebRTC] Failed to create offer:', err);
      } finally {
        state.makingOffer = false;
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && this.peers.get(peerId) === state) {
        this.closePeer(peerId, 'Connection failed');
      }
    };

    channel.onopen = () => {
      state.openWaiters.splice(0).forEach((w) => w.resolve(channel));
    };

    channel.onclose = () => {
      if (this.peers.get(peerId) === state) this.closePeer(peerId, 'Connection lost');
    };

    channel.onmessage = (event) => {
      state.inbox = state.inbox
        .then(() => this.onChannelMessage(peerId, event.data))
        .catch((err) => console.error('[WebRTC] Message handling failed:', err));
    };

    return state;
  }

  private async onDescription(data: any) {
    const peerId: string = data.from;
    const desc: RTCSessionDescriptionInit = data.sdp;
    if (!desc?.type) return;

    if (desc.type === 'answer') {
      // Only an answer to our current connection's offer is meaningful.
      const current = this.peers.get(peerId);
      if (!current || (data.answerTo && data.answerTo !== current.conn)) return;
    }

    let peer = this.getPeer(peerId, { session: data.session, conn: data.conn });
    const offerCollision = desc.type === 'offer' && (peer.makingOffer || peer.pc.signalingState !== 'stable');
    peer.ignoreOffer = !peer.polite && offerCollision;
    if (peer.ignoreOffer) return;

    try {
      await peer.pc.setRemoteDescription(desc);
    } catch (err) {
      if (desc.type !== 'offer') throw err;
      // The old connection can't take this offer (e.g. the peer restarted): start fresh.
      this.resetPeer(peerId, 'Reconnecting');
      peer = this.getPeer(peerId, { session: data.session, conn: data.conn });
      await peer.pc.setRemoteDescription(desc);
    }

    if (desc.type === 'offer') {
      await peer.pc.setLocalDescription();
      signalingService.send({
        type: 'answer',
        to: peerId,
        sdp: peer.pc.localDescription,
        session: this.session,
        conn: peer.conn,
        answerTo: data.conn
      });
    }
  }

  private async onCandidate(data: any) {
    const peer = this.peers.get(data.from);
    if (!peer || !data.candidate) return;
    if (data.session && peer.remoteSession && data.session !== peer.remoteSession) return;
    // Candidates belong to one remote connection; drop those from any other (or from one we
    // haven't seen a description from yet, which can only be an old one).
    if (data.conn && data.conn !== peer.remoteConn) return;
    try {
      await peer.pc.addIceCandidate(data.candidate);
    } catch (err) {
      if (!peer.ignoreOffer) console.warn('[WebRTC] Could not add ICE candidate:', err);
    }
  }

  private connect(peerId: string): Promise<RTCDataChannel> {
    const peer = this.getPeer(peerId);
    if (peer.channel.readyState === 'open') return Promise.resolve(peer.channel);

    const pending = this.connecting.get(peerId);
    if (pending) return pending;

    const promise = new Promise<RTCDataChannel>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.closePeer(peerId, 'Could not reach the device (timed out)');
      }, CONNECT_TIMEOUT_MS);

      // Recovery for a stalled attempt. After an offer collision the side that rolled back
      // sometimes never gathers ICE candidates (seen in Chromium), and that connection stays
      // wedged even through an ICE restart. So a connection with no ICE progress is replaced
      // outright; the other side sees the new `conn` and rebuilds too. The impolite side
      // (which never rolls back) acts first, the polite side later, so they don't collide.
      const stallAfter = peer.polite ? STALL_MS * 2 : STALL_MS;
      const watchdog = setInterval(() => {
        const current = this.peers.get(peerId);
        if (!current || current.channel.readyState === 'open') return;
        const ice = current.pc.iceConnectionState;
        if (Date.now() - current.createdAt >= stallAfter && (ice === 'new' || ice === 'failed')) {
          console.info(`[WebRTC] Connection to ${peerId} stalled (ICE ${ice}); replacing it`);
          this.resetPeer(peerId, 'Reconnecting');
        }
      }, 1000);

      const done = () => {
        clearTimeout(timer);
        clearInterval(watchdog);
      };
      peer.openWaiters.push({
        resolve: (c) => {
          done();
          resolve(c);
        },
        reject: (e) => {
          done();
          reject(e);
        }
      });
    }).finally(() => this.connecting.delete(peerId));

    this.connecting.set(peerId, promise);
    return promise;
  }

  /**
   * Replaces a peer's connection with a fresh one. Anyone waiting for the connection to
   * open keeps waiting on the new one instead of failing.
   */
  private resetPeer(peerId: string, reason: string): PeerState {
    const waiters = this.peers.get(peerId)?.openWaiters.splice(0) ?? [];
    this.closePeer(peerId, reason);
    const fresh = this.getPeer(peerId);
    fresh.openWaiters.push(...waiters);
    return fresh;
  }

  private closePeer(peerId: string, reason: string) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.peers.delete(peerId);
    peer.openWaiters.splice(0).forEach((w) => w.reject(new Error(reason)));
    try {
      peer.channel.close();
      peer.pc.close();
    } catch {
      // already closed
    }

    for (const out of this.outgoing.values()) {
      if (out.transfer.peerId !== peerId) continue;
      out.acceptWaiter?.reject(new Error(reason));
      // A running sender notices the closed channel itself; one idle in 'verifying' does not.
      if (!out.running && out.transfer.status === 'verifying') {
        this.markInterrupted(out.transfer, `${reason}. Press Resume to retry.`);
      }
    }
    for (const inc of this.incoming.values()) {
      if (inc.transfer.peerId === peerId && inc.transfer.status === 'transferring') {
        this.markInterrupted(inc.transfer, `${reason}. Waiting for the sender to resume.`);
      }
    }
  }

  private sendControl(peerId: string, msg: ControlMessage): boolean {
    const channel = this.peers.get(peerId)?.channel;
    if (!channel || channel.readyState !== 'open') return false;
    channel.send(JSON.stringify(msg));
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Sending                                                             */
  /* ------------------------------------------------------------------ */

  async sendFile(file: File, peerIds: string[], options: SendOptions): Promise<string[]> {
    let encryption: TransferManifest['encryption'];
    let key: CryptoKey | undefined;
    if (options.encrypt) {
      const passphrase = cryptoService.getPassphrase();
      if (!passphrase) throw new Error('Set an encryption passphrase first');
      if (!isSecureCryptoAvailable()) throw new Error('Encryption needs the app opened over HTTPS or localhost');
      const salt = cryptoService.randomSalt();
      key = await cryptoService.deriveKey(passphrase, salt);
      encryption = { salt, verifier: await cryptoService.createVerifier(key) };
    }

    const checksum = cryptoService.sha256Blob(file);
    checksum.catch(() => {}); // surfaced when awaited

    const ids: string[] = [];
    for (const peerId of peerIds) {
      const id = `tx_${randomId(8)}`;
      const manifest: TransferManifest = {
        version: 2,
        transferId: id,
        fileName: file.name,
        fileSize: file.size,
        fileType: file.type || 'application/octet-stream',
        totalChunks: Math.ceil(file.size / CHUNK_SIZE),
        chunkSize: CHUNK_SIZE,
        isEncrypted: !!key,
        encryption,
        compression: options.compression,
        senderName: this.localName || undefined
      };
      const transfer: Transfer = {
        id,
        fileName: options.compression?.originalName ?? file.name,
        fileSize: file.size,
        fileType: manifest.fileType,
        totalChunks: manifest.totalChunks,
        transferredChunks: 0,
        status: 'pending',
        direction: 'upload',
        peerId,
        speed: 0,
        eta: 0,
        isEncrypted: !!key,
        progressPercent: 0,
        startTime: Date.now(),
        wasCompressed: !!options.compression
      };
      this.outgoing.set(id, {
        transfer,
        file,
        manifest,
        key,
        checksum,
        running: false,
        stop: null,
        userPaused: false
      });
      this.emit(transfer, true);
      ids.push(id);
      void this.runSender(id);
    }
    return ids;
  }

  private async runSender(id: string) {
    const out = this.outgoing.get(id);
    if (!out || out.running || out.transfer.status === 'cancelled' || out.transfer.status === 'completed') return;
    out.running = true;
    out.stop = null;
    out.userPaused = false;
    const t = out.transfer;
    t.error = undefined;

    try {
      this.setStatus(t, 'pending');
      const channel = await this.connect(t.peerId);
      if (out.stop) return this.haltSender(out);

      const accepted = new Promise<number[]>((resolve, reject) => {
        out.acceptWaiter = { resolve, reject };
      });
      channel.send(JSON.stringify({ type: 'MANIFEST', manifest: out.manifest } satisfies ControlMessage));
      const alreadyReceived = new Set(await accepted);
      out.acceptWaiter = undefined;
      if (out.stop) return this.haltSender(out);

      t.transferredChunks = alreadyReceived.size;
      t.startTime = Date.now();
      this.setStatus(t, 'transferring');

      const sessionStart = performance.now();
      let sessionBytes = 0;

      for (let i = 0; i < t.totalChunks; i++) {
        if (alreadyReceived.has(i)) continue;
        if (out.stop) return this.haltSender(out);
        if (channel.readyState !== 'open') throw new Error('Connection lost');
        if (channel.bufferedAmount > BUFFER_HIGH) await this.waitForDrain(channel);
        if (out.stop) return this.haltSender(out);

        const start = i * CHUNK_SIZE;
        let data = await out.file.slice(start, start + CHUNK_SIZE).arrayBuffer();
        sessionBytes += data.byteLength;
        if (out.key) data = await cryptoService.encryptChunk(out.key, data);
        channel.send(encodeFrame(t.id, i, data));

        t.transferredChunks++;
        this.updateRate(t, sessionBytes, sessionStart);
        this.emit(t);
      }

      const checksum = await out.checksum;
      if (out.stop) return this.haltSender(out);
      t.checksum = checksum;
      this.setStatus(t, 'verifying');
      channel.send(JSON.stringify({ type: 'COMPLETE', transferId: t.id, checksum } satisfies ControlMessage));
      // The receiver's RECEIVED message completes the transfer.
    } catch (err: any) {
      out.acceptWaiter = undefined;
      if (out.stop) this.haltSender(out);
      else this.markInterrupted(t, `${err?.message || 'Transfer interrupted'}. Press Resume to retry.`);
    } finally {
      out.running = false;
    }
  }

  private waitForDrain(channel: RTCDataChannel): Promise<void> {
    return new Promise((resolve, reject) => {
      channel.bufferedAmountLowThreshold = BUFFER_LOW;
      const cleanup = () => {
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
      };
      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Connection lost'));
      };
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
    });
  }

  private haltSender(out: Outgoing) {
    out.transfer.speed = 0;
    out.transfer.eta = 0;
    this.setStatus(out.transfer, out.stop === 'cancelled' ? 'cancelled' : 'paused');
  }

  /* ------------------------------------------------------------------ */
  /* Receiving                                                           */
  /* ------------------------------------------------------------------ */

  private async onChannelMessage(peerId: string, data: unknown) {
    if (typeof data === 'string') {
      const msg = parseControlMessage(data);
      if (msg) await this.onControl(peerId, msg);
    } else if (data instanceof ArrayBuffer) {
      await this.onChunk(peerId, data);
    }
  }

  private async onControl(peerId: string, msg: ControlMessage) {
    if (msg.type === 'MANIFEST') return this.onManifest(peerId, msg.manifest);

    const out = this.outgoing.get(msg.transferId);
    const inc = this.incoming.get(msg.transferId);
    const mine = out && out.transfer.peerId === peerId ? out : undefined;
    const theirs = inc && inc.transfer.peerId === peerId ? inc : undefined;

    switch (msg.type) {
      case 'ACCEPT':
        if (!mine) return void this.sendControl(peerId, { type: 'CANCEL', transferId: msg.transferId, reason: 'The sender no longer has this file' });
        if (mine.acceptWaiter) mine.acceptWaiter.resolve(msg.receivedIndices ?? []);
        else if (!mine.running && mine.transfer.status === 'paused' && !mine.userPaused) void this.runSender(mine.transfer.id);
        return;

      case 'REJECT':
        if (!mine) return;
        mine.stop = 'cancelled';
        mine.transfer.error = msg.reason || 'Declined by the receiver';
        if (mine.acceptWaiter) mine.acceptWaiter.reject(new Error(mine.transfer.error));
        else if (!mine.running) this.haltSender(mine);
        return;

      case 'PAUSE':
        if (mine && ACTIVE.includes(mine.transfer.status)) {
          mine.stop = 'paused';
          mine.userPaused = true;
          mine.transfer.error = 'Paused by the receiver';
          if (!mine.running) this.haltSender(mine);
        } else if (theirs && theirs.transfer.status === 'transferring') {
          theirs.transfer.error = 'Paused by the sender';
          theirs.transfer.speed = 0;
          this.setStatus(theirs.transfer, 'paused');
        }
        return;

      case 'RESUME':
        if (!mine) return void this.sendControl(peerId, { type: 'CANCEL', transferId: msg.transferId, reason: 'The sender no longer has this file' });
        if (mine.transfer.status === 'paused') void this.runSender(mine.transfer.id);
        return;

      case 'CANCEL':
        if (mine && !FINISHED.includes(mine.transfer.status)) {
          mine.stop = 'cancelled';
          mine.transfer.error = msg.reason || 'Cancelled by the receiver';
          if (mine.acceptWaiter) mine.acceptWaiter.reject(new Error(mine.transfer.error));
          else if (!mine.running) this.haltSender(mine);
        } else if (theirs && !FINISHED.includes(theirs.transfer.status)) {
          theirs.transfer.error = msg.reason || 'Cancelled by the sender';
          this.setStatus(theirs.transfer, 'cancelled');
          await storageService.clearTransferChunks(theirs.transfer.id);
        }
        return;

      case 'COMPLETE':
        if (theirs) await this.finalizeIncoming(theirs, msg.checksum);
        return;

      case 'RECEIVED':
        if (!mine) return;
        if (msg.ok) {
          mine.transfer.endTime = Date.now();
          this.setStatus(mine.transfer, 'completed');
        } else if (msg.error?.startsWith('Missing')) {
          this.markInterrupted(mine.transfer, `${msg.error}. Press Resume to resend them.`);
        } else {
          mine.transfer.error = msg.error || 'The receiver could not verify the file';
          this.setStatus(mine.transfer, 'failed');
        }
        return;
    }
  }

  private async onManifest(peerId: string, m: TransferManifest) {
    if (!m || m.version !== 2) {
      this.sendControl(peerId, { type: 'REJECT', transferId: m?.transferId ?? '', reason: 'The other device runs an incompatible version' });
      return;
    }

    const existing = this.incoming.get(m.transferId);
    if (existing) {
      if (existing.transfer.peerId !== peerId) return;
      const t = existing.transfer;
      if (t.status === 'cancelled' || t.status === 'failed') {
        this.sendControl(peerId, { type: 'REJECT', transferId: t.id, reason: t.error || 'Transfer was cancelled' });
      } else if (t.status === 'completed') {
        this.sendControl(peerId, { type: 'ACCEPT', transferId: t.id, receivedIndices: Array.from({ length: t.totalChunks }, (_, i) => i) });
      } else if (existing.accepted) {
        t.error = undefined;
        existing.sessionStart = performance.now();
        existing.sessionBytes = 0;
        this.setStatus(t, 'transferring');
        this.sendControl(peerId, { type: 'ACCEPT', transferId: t.id, receivedIndices: Array.from(existing.received) });
      }
      // else: still waiting for the user to decide
      return;
    }

    const transfer: Transfer = {
      id: m.transferId,
      fileName: m.compression?.originalName ?? m.fileName,
      fileSize: m.fileSize,
      fileType: m.compression?.originalType ?? m.fileType,
      totalChunks: m.totalChunks,
      transferredChunks: 0,
      status: 'incoming',
      direction: 'download',
      peerId,
      peerName: m.senderName,
      speed: 0,
      eta: 0,
      isEncrypted: m.isEncrypted,
      progressPercent: 0,
      startTime: Date.now(),
      wasCompressed: !!m.compression
    };
    const inc: Incoming = {
      transfer,
      manifest: m,
      received: new Set(await storageService.getReceivedChunkIndices(m.transferId).catch(() => [])),
      accepted: false,
      sessionStart: performance.now(),
      sessionBytes: 0
    };
    transfer.transferredChunks = inc.received.size;
    transfer.progressPercent = percent(inc.received.size, m.totalChunks);
    this.incoming.set(m.transferId, inc);

    if (m.isEncrypted) {
      transfer.needsPassphrase = !(await this.tryKey(inc, cryptoService.getPassphrase()));
    }
    this.emit(transfer, true);
  }

  private async tryKey(inc: Incoming, passphrase: string | null): Promise<boolean> {
    const enc = inc.manifest.encryption;
    if (!passphrase || !enc || !isSecureCryptoAvailable()) return false;
    const key = await cryptoService.deriveKey(passphrase, enc.salt);
    if (!(await cryptoService.checkVerifier(key, enc.verifier))) return false;
    inc.key = key;
    return true;
  }

  /** Receiver accepts an incoming transfer. Throws on a wrong passphrase. */
  async acceptTransfer(id: string, passphrase?: string) {
    const inc = this.incoming.get(id);
    if (!inc || inc.transfer.status !== 'incoming') return;
    if (inc.manifest.isEncrypted && !inc.key) {
      if (!isSecureCryptoAvailable()) throw new Error('Encrypted files can only be received over HTTPS or localhost');
      if (!(await this.tryKey(inc, passphrase ?? cryptoService.getPassphrase()))) throw new Error('Wrong passphrase');
    }
    inc.accepted = true;
    inc.transfer.needsPassphrase = false;
    inc.sessionStart = performance.now();
    inc.sessionBytes = 0;
    inc.transfer.startTime = Date.now();
    this.setStatus(inc.transfer, 'transferring');
    try {
      await this.connect(inc.transfer.peerId);
      this.sendControl(inc.transfer.peerId, { type: 'ACCEPT', transferId: id, receivedIndices: Array.from(inc.received) });
    } catch (err: any) {
      this.markInterrupted(inc.transfer, `${err.message}. Waiting for the sender to resume.`);
    }
  }

  declineTransfer(id: string) {
    const inc = this.incoming.get(id);
    if (!inc || inc.transfer.status !== 'incoming') return;
    inc.transfer.error = 'Declined';
    this.setStatus(inc.transfer, 'cancelled');
    this.sendControl(inc.transfer.peerId, { type: 'REJECT', transferId: id, reason: 'Declined by the receiver' });
  }

  private async onChunk(peerId: string, buffer: ArrayBuffer) {
    let frame: ReturnType<typeof decodeFrame>;
    try {
      frame = decodeFrame(buffer);
    } catch {
      return;
    }
    const inc = this.incoming.get(frame.transferId);
    if (!inc || inc.transfer.peerId !== peerId || !inc.accepted) return;
    const t = inc.transfer;
    if (FINISHED.includes(t.status) || t.status === 'verifying') return;
    if (frame.chunkIndex >= t.totalChunks || inc.received.has(frame.chunkIndex)) return;

    let data = frame.payload;
    if (inc.key) {
      try {
        data = await cryptoService.decryptChunk(inc.key, data);
      } catch {
        t.error = 'Could not decrypt the data (corrupted or tampered)';
        this.setStatus(t, 'failed');
        this.sendControl(peerId, { type: 'CANCEL', transferId: t.id, reason: 'The receiver could not decrypt the data' });
        await storageService.clearTransferChunks(t.id);
        return;
      }
    } else if (inc.manifest.isEncrypted) {
      return; // never store ciphertext as if it were the file
    }

    await storageService.saveChunk(t.id, frame.chunkIndex, data);
    inc.received.add(frame.chunkIndex);
    inc.sessionBytes += data.byteLength;
    t.transferredChunks = inc.received.size;
    this.updateRate(t, inc.sessionBytes, inc.sessionStart);
    this.emit(t);
  }

  private async finalizeIncoming(inc: Incoming, expectedChecksum: string) {
    const t = inc.transfer;
    if (t.status === 'completed') {
      this.sendControl(t.peerId, { type: 'RECEIVED', transferId: t.id, ok: true });
      return;
    }
    if (FINISHED.includes(t.status)) return;

    const missing = t.totalChunks - inc.received.size;
    if (missing > 0) {
      this.sendControl(t.peerId, { type: 'RECEIVED', transferId: t.id, ok: false, error: `Missing ${missing} chunk(s)` });
      return;
    }

    t.speed = 0;
    t.eta = 0;
    this.setStatus(t, 'verifying');
    try {
      const hasher = await cryptoService.newHasher();
      const blob = await storageService.assembleFile(t.id, t.totalChunks, inc.manifest.fileType, (c) => hasher.update(c));
      const digest = hasher.digest('hex');
      if (digest !== expectedChecksum) {
        throw new Error('Checksum mismatch: the file arrived corrupted and was discarded');
      }

      let file: File;
      const comp = inc.manifest.compression;
      if (comp) {
        const restored = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
        file = new File([restored], comp.originalName, { type: comp.originalType || 'application/octet-stream' });
      } else {
        file = new File([blob], inc.manifest.fileName, { type: inc.manifest.fileType });
      }

      t.fileName = file.name;
      t.fileSize = file.size;
      t.checksum = digest;
      t.blobUrl = URL.createObjectURL(file);
      t.endTime = Date.now();
      this.setStatus(t, 'completed');
      this.sendControl(t.peerId, { type: 'RECEIVED', transferId: t.id, ok: true });
      await storageService.clearTransferChunks(t.id);
      this.callbacks.onFileReceived?.({ ...t }, file);
    } catch (err: any) {
      t.error = err?.message || 'Could not assemble the file';
      this.setStatus(t, 'failed');
      this.sendControl(t.peerId, { type: 'RECEIVED', transferId: t.id, ok: false, error: t.error });
      await storageService.clearTransferChunks(t.id);
    }
  }

  /* ------------------------------------------------------------------ */
  /* User controls                                                       */
  /* ------------------------------------------------------------------ */

  pauseTransfer(id: string) {
    const out = this.outgoing.get(id);
    if (out) {
      if (!['pending', 'transferring'].includes(out.transfer.status)) return;
      out.stop = 'paused';
      out.userPaused = true;
      out.transfer.error = undefined;
      out.transfer.speed = 0;
      this.setStatus(out.transfer, 'paused');
      this.sendControl(out.transfer.peerId, { type: 'PAUSE', transferId: id });
      return;
    }
    const inc = this.incoming.get(id);
    if (inc && inc.transfer.status === 'transferring') {
      inc.transfer.error = undefined;
      inc.transfer.speed = 0;
      this.setStatus(inc.transfer, 'paused');
      this.sendControl(inc.transfer.peerId, { type: 'PAUSE', transferId: id });
    }
  }

  async resumeTransfer(id: string) {
    const out = this.outgoing.get(id);
    if (out) {
      if (out.transfer.status !== 'paused') return;
      if (out.running) {
        // Loop hasn't noticed the pause yet: let it keep going.
        out.stop = null;
        out.userPaused = false;
        this.setStatus(out.transfer, 'transferring');
        return;
      }
      void this.runSender(id);
      return;
    }
    const inc = this.incoming.get(id);
    if (inc && inc.transfer.status === 'paused') {
      inc.transfer.error = undefined;
      inc.sessionStart = performance.now();
      inc.sessionBytes = 0;
      this.setStatus(inc.transfer, 'transferring');
      try {
        await this.connect(inc.transfer.peerId);
        this.sendControl(inc.transfer.peerId, { type: 'RESUME', transferId: id });
      } catch (err: any) {
        this.markInterrupted(inc.transfer, `${err.message}. Try again when the sender is online.`);
      }
    }
  }

  cancelTransfer(id: string) {
    const out = this.outgoing.get(id);
    if (out) {
      if (FINISHED.includes(out.transfer.status)) return;
      out.stop = 'cancelled';
      out.transfer.error = 'Cancelled';
      if (out.acceptWaiter) out.acceptWaiter.reject(new Error('Cancelled'));
      else if (!out.running) this.haltSender(out);
      this.sendControl(out.transfer.peerId, { type: 'CANCEL', transferId: id });
      return;
    }
    const inc = this.incoming.get(id);
    if (inc && !FINISHED.includes(inc.transfer.status)) {
      if (inc.transfer.status === 'incoming') return this.declineTransfer(id);
      inc.transfer.error = 'Cancelled';
      this.setStatus(inc.transfer, 'cancelled');
      this.sendControl(inc.transfer.peerId, { type: 'CANCEL', transferId: id });
      void storageService.clearTransferChunks(id);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Progress reporting                                                  */
  /* ------------------------------------------------------------------ */

  private updateRate(t: Transfer, sessionBytes: number, sessionStart: number) {
    t.progressPercent = percent(t.transferredChunks, t.totalChunks);
    const elapsed = (performance.now() - sessionStart) / 1000;
    if (elapsed > 0.25) {
      t.speed = Math.round(sessionBytes / elapsed);
      const remaining = Math.max(0, t.fileSize - t.transferredChunks * CHUNK_SIZE);
      t.eta = t.speed > 0 ? Math.round(remaining / t.speed) : 0;
    }
  }

  private markInterrupted(t: Transfer, error: string) {
    t.error = error;
    t.speed = 0;
    t.eta = 0;
    this.setStatus(t, 'paused');
  }

  private setStatus(t: Transfer, status: TransferStatus) {
    t.status = status;
    if (status === 'completed') t.progressPercent = 100;
    else t.progressPercent = percent(t.transferredChunks, t.totalChunks);
    if (status !== 'transferring') {
      t.speed = 0;
      t.eta = 0;
    }
    this.emit(t, true);
  }

  /** Progress updates are throttled; status changes (force) always go through. */
  private emit(t: Transfer, force = false) {
    const now = performance.now();
    if (!force && now - (this.lastEmit.get(t.id) ?? 0) < PROGRESS_INTERVAL_MS) return;
    this.lastEmit.set(t.id, now);
    this.callbacks.onTransferUpdate({ ...t });
  }
}
