// In-memory store for connected devices and active signaling sessions

const MAX_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 80;

const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : undefined);

/**
 * Keep only what other peers need to see. Account emails and ids are never
 * broadcast; the IP comes from the socket, not from the client.
 */
function sanitizeDevice(device, ip) {
  if (!device || typeof device.id !== 'string' || !device.id || device.id.length > MAX_ID_LENGTH) {
    return null;
  }
  const user = device.user && typeof device.user === 'object'
    ? { name: clip(device.user.name, MAX_NAME_LENGTH), avatarColor: clip(device.user.avatarColor, 16) }
    : null;
  return {
    id: device.id,
    name: clip(device.name, MAX_NAME_LENGTH) || `Device-${device.id.slice(0, 5)}`,
    type: ['desktop', 'mobile', 'tablet'].includes(device.type) ? device.type : 'desktop',
    browser: clip(device.browser, 32) || 'Unknown',
    os: clip(device.os, 32) || 'Unknown',
    user,
    ip
  };
}

class Store {
  constructor() {
    this.devices = new Map(); // deviceId -> Device
    this.sessions = new Map(); // sessionId -> Session
    this.sockets = new Map(); // deviceId -> WebSocket
    this.deviceExpiryMs = 60000; // 60 seconds heartbeat timeout
  }

  /**
   * Registers (or re-registers) a device. Returns the socket it replaced, if a
   * different one was registered for the same id (e.g. the same browser in a new tab).
   */
  registerDevice(device, socket = null) {
    const existing = this.devices.get(device.id) || {};
    const updated = {
      ...existing,
      ...device,
      lastSeen: Date.now(),
      status: 'online'
    };
    this.devices.set(device.id, updated);
    let replaced = null;
    if (socket) {
      const previous = this.sockets.get(device.id);
      if (previous && previous !== socket) replaced = previous;
      this.sockets.set(device.id, socket);
    }
    return { device: updated, replaced };
  }

  touchDevice(deviceId) {
    const device = this.devices.get(deviceId);
    if (device) {
      device.lastSeen = Date.now();
      device.status = 'online';
    }
  }

  getDevice(deviceId) {
    return this.devices.get(deviceId);
  }

  getSocket(deviceId) {
    return this.sockets.get(deviceId);
  }

  /**
   * Removes a device. When `socket` is given, only removes it if that socket is
   * still the registered one, so a late close from an old connection can't evict
   * the device's new connection.
   */
  removeDevice(deviceId, socket = null) {
    if (socket && this.sockets.get(deviceId) !== socket) return false;
    this.devices.delete(deviceId);
    this.sockets.delete(deviceId);
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.initiatorId === deviceId || session.receiverId === deviceId) {
        this.sessions.delete(sessionId);
      }
    }
    return true;
  }

  /** Online devices only; entries that missed heartbeats for too long are dropped. */
  listDevices(excludeDeviceId = null) {
    const now = Date.now();
    const result = [];
    for (const [id, dev] of this.devices.entries()) {
      if (now - dev.lastSeen > this.deviceExpiryMs) {
        this.removeDevice(id);
        continue;
      }
      if (id !== excludeDeviceId) result.push(dev);
    }
    return result;
  }

  createSession(initiatorId, receiverId) {
    const sessionId = `sess_${initiatorId}_${receiverId}_${Date.now()}`;
    const session = {
      id: sessionId,
      initiatorId,
      receiverId,
      state: 'initiating',
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  getSession(sessionId) {
    return this.sessions.get(sessionId);
  }

  updateSessionState(sessionId, state) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.state = state;
      session.updatedAt = Date.now();
    }
    return session;
  }

  listSessions() {
    return Array.from(this.sessions.values());
  }
}

module.exports = new Store();
module.exports.sanitizeDevice = sanitizeDevice;
