/**
 * WebSocket signaling client.
 *
 * - Every handler is bound to the socket that created it, so events from an old,
 *   closing socket can never disturb the current connection (or its heartbeat).
 * - Reconnects with backoff, and immediately when the tab becomes visible again.
 * - `connection-status` is emitted only when the state actually changes.
 * - If the server reports that this device id connected elsewhere ("replaced"),
 *   this tab stops reconnecting instead of fighting the other tab.
 */

import { Device } from '../types';

type MessageHandler = (data: any) => void;

export interface ConnectionStatus {
  connected: boolean;
  url: string;
  replaced?: boolean;
}

const HOST_KEY = 'fileup_signal_host';
const DEFAULT_PORT = 3001;
const HEARTBEAT_MS = 15000;
const MAX_BACKOFF_MS = 10000;

class SignalingService {
  private ws: WebSocket | null = null;
  private handlers: Map<string, Set<MessageHandler>> = new Map();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private backoffMs = 1000;
  private localDevice: Device | null = null;
  private host: string;
  private port: number;
  private lastStatus: ConnectionStatus | null = null;
  private replaced = false;
  private stopped = false;

  constructor() {
    const saved = this.loadSavedHost();
    this.host = saved?.host ?? window.location.hostname;
    this.port = saved?.port ?? DEFAULT_PORT;

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !this.isConnected() && this.localDevice && !this.replaced && !this.stopped) {
        this.connectNow();
      }
    });
  }

  private loadSavedHost(): { host: string; port: number } | null {
    try {
      const raw = localStorage.getItem(HOST_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  get serverUrl(): string {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${this.host}:${this.port}`;
  }

  /** HTTP base of the signaling server (REST API). */
  get httpBase(): string {
    return `${window.location.protocol}//${this.host}:${this.port}`;
  }

  getServerHost(): { host: string; port: number } {
    return { host: this.host, port: this.port };
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Point at another signaling server (persisted). Pass null to go back to this page's host. */
  setServerHost(host: string | null, port: number = DEFAULT_PORT) {
    if (host) {
      this.host = host;
      this.port = port;
      localStorage.setItem(HOST_KEY, JSON.stringify({ host, port }));
    } else {
      this.host = window.location.hostname;
      this.port = DEFAULT_PORT;
      localStorage.removeItem(HOST_KEY);
    }
    this.replaced = false;
    this.backoffMs = 1000;
    this.closeSocket();
    if (this.localDevice) this.connectNow();
  }

  connect(device: Device) {
    this.localDevice = device;
    this.stopped = false;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.connectNow();
  }

  /** Re-register (e.g. after the device name changed). */
  updateDevice(device: Device) {
    this.localDevice = device;
    this.send({ type: 'register', device });
  }

  private connectNow() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.serverUrl);
    } catch (err) {
      console.warn('[Signaling] Could not open WebSocket:', err);
      this.setStatus(false);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.backoffMs = 1000;
      ws.send(JSON.stringify({ type: 'register', device: this.localDevice }));
      this.setStatus(true);
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => this.send({ type: 'heartbeat' }), HEARTBEAT_MS);
    };

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let data: any;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (data?.type === 'replaced') {
        this.replaced = true;
        this.setStatus(false, true);
        return;
      }
      if (typeof data?.type === 'string') this.emit(data.type, data);
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.setStatus(false, this.replaced);
      if (!this.replaced && !this.stopped) this.scheduleReconnect();
    };

    // onerror is always followed by onclose; nothing to do here.
    ws.onerror = () => {};
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || !this.localDevice) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && !this.replaced) this.connectNow();
    }, delay);
  }

  private closeSocket() {
    const ws = this.ws;
    this.ws = null; // detach first so its close event is ignored
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.close();
  }

  /** Take this tab back from another tab that replaced it. */
  reclaim() {
    this.replaced = false;
    this.backoffMs = 1000;
    if (this.localDevice) this.connectNow();
  }

  private setStatus(connected: boolean, replaced = false) {
    const status: ConnectionStatus = { connected, url: this.serverUrl, replaced };
    if (
      this.lastStatus &&
      this.lastStatus.connected === status.connected &&
      this.lastStatus.url === status.url &&
      !!this.lastStatus.replaced === replaced
    ) {
      return;
    }
    this.lastStatus = status;
    this.emit('connection-status', status);
  }

  getStatus(): ConnectionStatus | null {
    return this.lastStatus;
  }

  /** Returns false when not connected; signaling messages are not queued (they go stale fast). */
  send(data: any): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
      return true;
    }
    if (data?.type !== 'heartbeat') console.warn(`[Signaling] Not connected; dropped "${data?.type}" message`);
    return false;
  }

  async fetchPeers(excludeId?: string): Promise<Device[]> {
    try {
      const query = excludeId ? `?exclude=${encodeURIComponent(excludeId)}` : '';
      const res = await fetch(`${this.httpBase}/signal/peers${query}`);
      if (res.ok) {
        const data = await res.json();
        return data.peers || [];
      }
    } catch {
      // server unreachable
    }
    return [];
  }

  async fetchServerInfo(): Promise<{ lanIps: string[]; appUrls: string[]; clientPort: number } | null> {
    try {
      const res = await fetch(`${this.httpBase}/api/info`);
      if (res.ok) return await res.json();
    } catch {
      // server unreachable
    }
    return null;
  }

  on(event: string, handler: MessageHandler) {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set());
    }
    this.handlers.get(event)!.add(handler);
    return () => this.off(event, handler);
  }

  off(event: string, handler: MessageHandler) {
    this.handlers.get(event)?.delete(handler);
  }

  private emit(event: string, data: any) {
    this.handlers.get(event)?.forEach((handler) => handler(data));
  }

  disconnect() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeSocket();
    this.lastStatus = null;
  }
}

export const signalingService = new SignalingService();
