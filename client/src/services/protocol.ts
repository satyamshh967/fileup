/**
 * Wire protocol for the WebRTC data channel.
 *
 * Control messages are JSON strings. File data travels as binary frames:
 *   [idLen: u8][transferId: utf8 × idLen][chunkIndex: u32 BE][payload…]
 *
 * Flow (sender ⇄ receiver):
 *   MANIFEST →            receiver shows an accept prompt (or auto-accepts a known transfer)
 *            ← ACCEPT     { receivedIndices } so the sender skips chunks it already has
 *            ← REJECT
 *   chunks   →
 *   COMPLETE →            { checksum } once every chunk has been sent
 *            ← RECEIVED   { ok, error? } after the receiver assembled and verified the file
 *   PAUSE / RESUME / CANCEL may be sent by either side at any time.
 */

import { TransferManifest } from '../types';

/**
 * 60 KiB of file data per frame: leaves room for the frame header and AES-GCM overhead
 * (IV + tag) under the 64 KiB message limit some browsers advertise.
 */
export const CHUNK_SIZE = 60 * 1024;

export type ControlMessage =
  | { type: 'MANIFEST'; manifest: TransferManifest }
  | { type: 'ACCEPT'; transferId: string; receivedIndices: number[] }
  | { type: 'REJECT'; transferId: string; reason?: string }
  | { type: 'PAUSE'; transferId: string }
  | { type: 'RESUME'; transferId: string }
  | { type: 'CANCEL'; transferId: string; reason?: string }
  | { type: 'COMPLETE'; transferId: string; checksum: string }
  | { type: 'RECEIVED'; transferId: string; ok: boolean; error?: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeFrame(transferId: string, chunkIndex: number, payload: ArrayBuffer): ArrayBuffer {
  const idBytes = encoder.encode(transferId);
  if (idBytes.length > 255) throw new Error('Transfer id too long for frame header');
  const frame = new Uint8Array(1 + idBytes.length + 4 + payload.byteLength);
  frame[0] = idBytes.length;
  frame.set(idBytes, 1);
  new DataView(frame.buffer).setUint32(1 + idBytes.length, chunkIndex);
  frame.set(new Uint8Array(payload), 1 + idBytes.length + 4);
  return frame.buffer;
}

export function decodeFrame(buffer: ArrayBuffer): { transferId: string; chunkIndex: number; payload: ArrayBuffer } {
  if (buffer.byteLength < 5) throw new Error('Frame too short');
  const view = new DataView(buffer);
  const idLen = view.getUint8(0);
  if (buffer.byteLength < 1 + idLen + 4) throw new Error('Frame header truncated');
  const transferId = decoder.decode(new Uint8Array(buffer, 1, idLen));
  const chunkIndex = view.getUint32(1 + idLen);
  const payload = buffer.slice(1 + idLen + 4);
  return { transferId, chunkIndex, payload };
}

export function parseControlMessage(raw: string): ControlMessage | null {
  try {
    const msg = JSON.parse(raw);
    if (msg && typeof msg.type === 'string' && (typeof msg.transferId === 'string' || msg.type === 'MANIFEST')) {
      return msg as ControlMessage;
    }
  } catch {
    // fall through
  }
  return null;
}
